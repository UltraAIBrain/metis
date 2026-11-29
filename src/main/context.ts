import { safeStorage } from 'electron'
import type { AgentEvent } from '@shared/types'
import { ConfigStore, fallbackSecretBox, type SecretBox } from './config'
import { SessionStore } from './agent/session'
import { AgentRunner } from './agent/runner'
import { ProjectStore } from './projects'
import { logger } from './logger'
import { mcpHost } from './mcp'
import { cancelElicitsForSession, elicit, fieldsFromSchema } from './mcp-elicit'
import { askTool } from './agent/tools/ask'
import { paths } from './paths'

/** 用系统密钥链加密 API Key；不可用时退化为本地混淆并如实标记。 */
function createSecretBox(): SecretBox {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return {
        available: true,
        encrypt: (plain) => `enc:${safeStorage.encryptString(plain).toString('base64')}`,
        decrypt: (cipher) => {
          // 兼容早期或降级模式下写入的 plain: 值，否则这些 key 会永久读不出来
          if (cipher.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(cipher.slice(4), 'base64'))
          if (cipher.startsWith('plain:')) return Buffer.from(cipher.slice(6), 'base64').toString('utf8')
          return ''
        }
      }
    }
  } catch (err) {
    logger.warn('safeStorage.unavailable', err)
  }
  return fallbackSecretBox
}

export class AppContext {
  readonly config: ConfigStore
  readonly sessions: SessionStore
  readonly projects: ProjectStore
  readonly runner: AgentRunner
  private emitter: (event: AgentEvent) => void = () => {}

  constructor() {
    this.config = new ConfigStore(createSecretBox(), paths.config())
    this.sessions = new SessionStore(paths.sessions())
    this.projects = new ProjectStore(paths.projectsFile())
    this.runner = new AgentRunner(this.sessions, this.config, logger, (event) => {
      // run 结束时统一切掉该会话未决的 MCP 表单（对齐 ask 的 abort 语义，
      // 与渲染层 run_end 清 elicitQueue 同步），server 侧收到 cancel 而不是干等超时
      if (event.type === 'run_end') {
        cancelElicitsForSession(event.sessionId, 'MCP elicitation 已随本轮任务结束取消')
      }
      this.emit(event)
    })
    // 用户级 MCP 启动时加载；项目级 MCP 在会话目录确定且信任后再加载。
    void mcpHost.reload(undefined, false)
    mcpHost.setSamplingHandler(async (server, params, ownerSessionId) => {
      // 归属会话优先取连接注册表的 owner；多会话并行时不再猜 runningIds[0]
      const sessionId = ownerSessionId ?? this.runner.runningIds()[0] ?? this.config.load().lastSessionId ?? ''
      const policy = this.config.load().mcpSampling ?? 'ask'
      if (policy === 'never') throw new Error('MCP sampling 已在设置中禁用')
      if (policy === 'ask') {
        // 兜底会话可能已被删除（meta() 会抛错）：回落进程目录，别让 sampling 授权卡死
        let cwd = ''
        if (sessionId) {
          try {
            cwd = this.sessions.meta(sessionId).cwd
          } catch {
            // 会话不存在时 cwd 保持空串，下方 workspace 的 || process.cwd() 兜底
          }
        }
        // 完整列出全部消息（不截断条数），单条文本截 500 字符，授权前看到完整上下文
        const messages = Array.isArray(params.messages) ? params.messages : []
        const preview = messages
          .map((item, index) => {
            const entry = item as { role?: string; content?: unknown }
            const text =
              typeof entry.content === 'string'
                ? entry.content
                : Array.isArray(entry.content)
                  ? entry.content
                      .map((part) => {
                        const block = part as { type?: string; text?: string }
                        return block.type === 'text' ? block.text ?? '' : ''
                      })
                      .join('')
                  : ''
            const clipped = text.length > 500 ? `${text.slice(0, 500)}…（已截断）` : text
            return `${index + 1}. ${entry.role ?? 'user'}：${clipped || '（无文本内容）'}`
          })
          .join('\n')
        const answer = await askTool.run(
          {
            question: `MCP server「${server}」请求调用当前模型采样（共 ${messages.length} 条消息）：\n${preview || '（无文本预览）'}\n\n允许这次采样吗？`,
            options: ['允许', '拒绝']
          },
          {
            workspace: cwd || process.cwd(),
            shell: this.config.load().shell,
            signal: new AbortController().signal,
            log: (event, data) => logger.info(event, data),
            sessionId,
            callId: `mcp-sampling-${Date.now()}`
          }
        )
        const picked = answer.structured as { choice?: number } | undefined
        if (picked?.choice !== 0) throw new Error('用户拒绝了 MCP sampling 请求')
      }
      return this.runner.sampleFromMcp(server, params, sessionId)
    })
    mcpHost.setElicitationHandler(async (server, params, ownerSessionId) => {
      const sessionId = ownerSessionId ?? this.runner.runningIds()[0] ?? this.config.load().lastSessionId ?? ''
      const message =
        typeof params.message === 'string' ? params.message.slice(0, 500) : 'MCP server 请求补充输入'
      const fields = fieldsFromSchema(params.requestedSchema)
      // 一次性表单：全部字段一次推给渲染层 / CLI，用户填完统一回填（取代逐字段弹问）
      const answer = await elicit({ sessionId, server, message, fields })
      return answer.action === 'accept' ? { action: 'accept', content: answer.content ?? {} } : { action: 'decline' }
    })
  }

  /** 把磁盘上的旧会话按 cwd 归入项目，并回写缺失的 projectId。 */
  syncProjects(): { sessions: ReturnType<SessionStore['list']>; projects: ReturnType<ProjectStore['list']> } {
    const sessions = this.sessions.list()
    const result = this.projects.sync(sessions)
    if (!result.assignments.length) return { sessions, projects: result.projects }
    for (const assignment of result.assignments) {
      try {
        this.sessions.setProject(assignment.sessionId, assignment.projectId)
      } catch (err) {
        logger.warn('projects.assign_failed', { ...assignment, message: (err as Error).message })
      }
    }
    return { sessions: this.sessions.list(), projects: result.projects }
  }

  bind(fn: (event: AgentEvent) => void): void {
    this.emitter = fn
  }

  emit(event: AgentEvent): void {
    try {
      this.emitter(event)
    } catch (err) {
      logger.warn('event.emit_failed', err)
    }
  }
}

let instance: AppContext | null = null

export function context(): AppContext {
  if (!instance) instance = new AppContext()
  return instance
}
