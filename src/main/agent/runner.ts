import type {
  AgentError,
  AgentEvent,
  ArtifactKind,
  Attachment,
  SubagentRun,
  SubagentType,
  AssistantMessage,
  Block,
  Message,
  SendResult,
  SessionView,
  ToolMessage,
  ToolUseBlock
} from '@shared/types'
import { existsSync } from 'node:fs'
import type { ConfigStore } from '../config'
import type { Logger } from '../logger'
import { lookupModel } from '../../shared/model-catalog'
import { buildSystemPrompt } from './prompt'
import { newId, type SessionStore } from './session'
import { toolSpecs, executeTool, type ToolResult } from './tools'
import { createProvider, streamWithRetry, type RetryNotice, type StreamResult } from './providers'
import { AgentFailure, describeFailure, failureHint } from './errors'
import { sanitizeToolPairing } from './sanitize'
import { isLocalHost } from '../../shared/providers'
import { resolveBearer } from '../oauth'
import { consumeNudge, noteRunEnd } from './memory-store'
import { pluginHost } from '../plugins'
import { ensureProjectDir } from '../projects'
import { askTool } from './tools/ask'
import {
  describeProjectResources,
  getProjectApproval,
  projectResourcesAllowed,
  hasProjectResources,
  setProjectApproval,
  takeProjectTrustUpgradeNotice,
  PROJECT_TRUST_UPGRADE_NOTICE,
  PROJECT_TRUST_UPGRADE_NOTICE_CLI
} from '../project-approval'
import { mcpHost } from '../mcp'
import { validAttachmentsFor } from '../attachments'
import { assess, callKey, resultDigest, type Outcome } from './stuck-guard'
import { assessBudget, type BudgetState } from './budget-guard'
import {
  extractFileOperations,
  fileOperationsSection,
  findAutoCompactionCut,
  serializeConversation
} from './compaction'

/** 子过程落盘时工具输出的回放截断（回放够用，防单行 JSON 数 MB） */
const SUB_TOOL_CLIP = 8_000

/**
 * 可预览产物的分类，与面板预览能力保持一致（markdown / HTML / 图片）。
 * 内核只报「这个文件可以预览」这一语义，是否展开面板由界面按用户偏好决定。
 */
function artifactKindOf(path: string): ArtifactKind | null {
  if (/\.(md|markdown)$/i.test(path)) return 'md'
  if (/\.(html?|xhtml)$/i.test(path)) return 'html'
  if (/\.(png|jpe?g|gif|webp|bmp|ico)$/i.test(path)) return 'image'
  return null
}

/**
 * 把守卫给出的提示追加到 tool 结果末尾，而不是单独发一条消息——
 * 这样它就在模型下一步必然读到的位置，又不破坏 tool_use / tool_result 的配对结构。
 */
function withHint(content: string, hint?: string): string {
  return hint ? `${content}\n\n---\n${hint}` : content
}

/** 给用户的提示：说明发生了什么、已经做了什么、用户能怎么接管 */
function stuckNoticeText(kind: string | undefined, count: number): string {
  const what =
    kind === 'failing'
      ? `连续 ${count} 次工具调用都失败`
      : kind === 'alternating'
        ? `最近 ${count} 步在两个动作之间反复交替`
        : `同一调用连续 ${count} 次拿到完全相同的输出`
  return `检测到 ${what}，已提示模型换思路。若它继续原地打转，可以按 Esc 中止后自己接手。`
}

/** 上下文压缩的总结提示词：产出结构化摘要，供新分支继续工作 */
const COMPACT_SYSTEM = [
  '你是会话压缩器。把这段开发者对话压缩成一份**给下一个接手的 agent 看的工作摘要**，用中文，不超过 1200 字，按以下结构输出：',
  '1. 任务目标：用户想完成什么（含原始关键要求）',
  '2. 已完成：做了哪些改动（文件路径 + 一句话说明）',
  '3. 关键决策与约定：用户明确同意 / 否决过什么，后续必须遵守的偏好',
  '4. 未完成与下一步：还剩什么，进行到哪一步',
  '5. 重要状态：环境、路径、正在运行的东西、已知的坑',
  '只输出摘要正文，不要客套。文件路径、命令、报错关键句原样保留。'
].join('\n')

export interface QueuedMessage {
  id: string
  text: string
  attachments?: Attachment[]
  createdAt: number
  /** 入队时所属的 run；只有产生它的 run 结束时才会自动接续（防止陈旧队列被无关 run 静默执行） */
  runId?: string
}

interface ActiveRun {
  id: string
  sessionId: string
  abort: AbortController
  /** 当前任务内的 steering：下一步开始前注入 */
  queue: string[]
  startedAt: number
  /**
   * 本次 run 内的工具结果窗口（空转检测用）。
   * 有新的用户消息注入时清空——与 OpenHands「按最后一条 user 消息切窗口」一致。
   */
  outcomes?: Outcome[]
  /** 上下文预算提醒的投递状态（对齐 Codex 的 reminder_index：每个阈值只提醒一次） */
  budget?: BudgetState
}

/**
 * 代理运行时：负责"一次持续对话"的生命周期。
 * - 串行工具执行，保证文件操作的可预测性
 * - 运行中收到的消息进入队列，在下一步开始前注入（steering）
 * - 任何中断都会为已发出的 tool_use 补一个结果，避免会话结构损坏
 */
export class AgentRunner {
  private active = new Map<string, ActiveRun>()
  /** follow-up：当前任务正常结束后再提交；中止/出错时保留，等待手动继续 */
  private followUps = new Map<string, QueuedMessage[]>()
  /** clientId → 首次发送结果：幂等重放（每个会话最多记 50 条，FIFO 淘汰） */
  private sendReceipts = new Map<string, Map<string, SendResult>>()
  /** 正在压缩的会话（用于给出比"任务运行中"更准确的提示） */
  private compacting = new Set<string>()

  constructor(
    private sessions: SessionStore,
    private config: ConfigStore,
    private log: Logger,
    private emit: (e: AgentEvent) => void
  ) {}

  runningIds(): string[] {
    return [...this.active.keys()]
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  send(
    sessionId: string,
    raw: string,
    rawAttachments?: unknown,
    mode: 'steer' | 'followUp' = 'steer',
    opts?: { expectedRunId?: string; clientId?: string }
  ): SendResult {
    const text = raw.trim()
    if (!text && !(rawAttachments as unknown[] | undefined)?.length) throw new Error('消息不能为空')
    if (!this.sessions.exists(sessionId)) throw new Error('会话不存在或已被删除')

    // clientId 幂等：同一逻辑消息的重复投递（IPC 重发/重连）返回首次结果，绝不二次落盘
    if (opts?.clientId) {
      const seen = this.sendReceipts.get(sessionId)?.get(opts.clientId)
      if (seen) return seen
    }
    const remember = (result: SendResult): SendResult => {
      if (opts?.clientId) {
        let byClient = this.sendReceipts.get(sessionId)
        if (!byClient) {
          byClient = new Map()
          this.sendReceipts.set(sessionId, byClient)
        }
        if (byClient.size >= 50) byClient.delete(byClient.keys().next().value as string)
        byClient.set(opts.clientId, result)
      }
      return result
    }

    const running = this.active.get(sessionId)
    if (
      running &&
      opts?.expectedRunId &&
      opts.expectedRunId !== running.id
    ) {
      // 乐观并发失败：客户端以为的活跃 run 已不是当前 run。不落盘、不入队——
      // 静默排进新 run 会把消息注入到调用方没见过的上下文里。
      // followUp 同样是"入队"：陈旧客户端不能把消息塞给它没见过的 run。
      return remember({ type: 'declined', reason: 'expected-run-mismatch', queued: false })
    }
    if (running && mode === 'followUp') {
      const item = this.enqueueFollowUp(sessionId, text, rawAttachments)
      return remember({
        type: 'followUpQueued',
        queuedId: item.id,
        pending: this.followUpCount(sessionId),
        queued: true
      })
    }
    if (running) {
      // 排队中的消息同样可能带附件：把暂存校验放在入队前，出错时直接拒绝而不是烂在队列里
      const attachments = validAttachmentsFor(sessionId, rawAttachments)
      running.queue.push(JSON.stringify({ text, attachments }))
      this.emit({
        type: 'steering_queued',
        sessionId,
        text: text || `（${attachments?.length ?? 0} 个附件）`,
        pending: running.queue.length,
        mode: 'steer'
      })
      this.log.info('run.steering', { sessionId, pending: running.queue.length, attachments: attachments?.length ?? 0 })
      return remember({ type: 'steered', runId: running.id, pending: running.queue.length, queued: true })
    }

    const attachments = validAttachmentsFor(sessionId, rawAttachments)
    const message: Message = { role: 'user', id: newId('u'), ts: Date.now(), text, attachments }
    this.sessions.append(sessionId, message)
    this.emit({ type: 'message_added', sessionId, message })

    const run: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue: [], startedAt: Date.now() }
    this.active.set(sessionId, run)
    void this.loop(run)
    return remember({ type: 'started', runId: run.id, message, queued: false })
  }

  /** 加入 follow-up 队列；运行中不会打断当前任务，空闲时也不会自动开跑。 */
  enqueueFollowUp(sessionId: string, raw: string, rawAttachments?: unknown): QueuedMessage {
    const text = raw.trim()
    if (!text && !(rawAttachments as unknown[] | undefined)?.length) throw new Error('消息不能为空')
    if (!this.sessions.exists(sessionId)) throw new Error('会话不存在或已被删除')
    const attachments = validAttachmentsFor(sessionId, rawAttachments)
    const item: QueuedMessage = {
      id: newId('q'),
      text,
      attachments,
      createdAt: Date.now(),
      runId: this.active.get(sessionId)?.id
    }
    const queue = this.followUps.get(sessionId) ?? []
    queue.push(item)
    this.followUps.set(sessionId, queue)
    this.emit({
      type: 'steering_queued',
      sessionId,
      text: text || `（${attachments?.length ?? 0} 个附件）`,
      pending: queue.length,
      mode: 'followUp'
    })
    this.log.info('run.follow_up_queued', { sessionId, pending: queue.length })
    return item
  }

  followUpItems(sessionId: string): QueuedMessage[] {
    return [...(this.followUps.get(sessionId) ?? [])]
  }

  followUpCount(sessionId: string): number {
    return this.followUps.get(sessionId)?.length ?? 0
  }

  clearFollowUps(sessionId: string): number {
    const count = this.followUps.get(sessionId)?.length ?? 0
    this.followUps.delete(sessionId)
    return count
  }

  /** 取回并清空 follow-up 队列；用于界面把排队消息退回编辑器。 */
  takeFollowUps(sessionId: string): QueuedMessage[] {
    const items = this.followUps.get(sessionId) ?? []
    this.followUps.delete(sessionId)
    return items
  }

  /** 空闲时手动提交下一条 follow-up；运行中返回 false。 */
  startNextFollowUp(sessionId: string): boolean {
    if (this.active.has(sessionId)) return false
    const queue = this.followUps.get(sessionId)
    const next = queue?.shift()
    if (!next) return false
    if (!queue?.length) this.followUps.delete(sessionId)
    if (next.text.trim() || next.attachments?.length) {
      this.emit({ type: 'follow_up_started', sessionId, text: next.text, queuedId: next.id, manual: true })
      const message: Message = {
        role: 'user',
        id: newId('u'),
        ts: Date.now(),
        text: next.text,
        attachments: next.attachments
      }
      this.sessions.append(sessionId, message)
      this.emit({ type: 'message_added', sessionId, message })
    }
    const run: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue: [], startedAt: Date.now() }
    this.active.set(sessionId, run)
    void this.loop(run)
    return true
  }

  abort(sessionId: string): void {
    const run = this.active.get(sessionId)
    if (!run) return
    this.log.info('run.abort_requested', { sessionId })
    run.abort.abort()
  }

  /**
   * 共用的摘要生成：把消息序列化为纯文本，按模型窗口控制输入预算。
   * 手动压缩和自动压缩都走这里，避免两套提示词/截断规则漂移。
   */
  private async summarizeHistory(
    sessionId: string,
    messages: Message[],
    signal: AbortSignal,
    mode: 'manual' | 'auto' | 'branch'
  ): Promise<{ text: string; contextWindow: number; clipped: boolean; omitted: boolean }> {
    const cfg = this.config.load()
    const meta = this.sessions.meta(sessionId)
    const pinned = meta.profileId ? this.config.profileById(meta.profileId) : undefined
    const profile = pinned ?? this.config.activeProfile()
    const model = meta.model?.trim() || cfg.model
    if (!model) throw new AgentFailure('config', '当前会话还没有选择模型，无法压缩。')

    const bearer = await resolveBearer(this.config, profile)
    if (!bearer && !isLocalHost(profile.baseUrl)) {
      throw new AgentFailure('config', `「${profile.label}」还没有配置凭据，无法压缩。`)
    }
    const provider = createProvider(profile.protocol, profile.baseUrl, bearer, (event, data) =>
      this.log.info(event, data)
    )

    const contextWindow =
      profile.models?.find((item) => item.id === model)?.contextWindow ??
      lookupModel(model)?.contextWindow ??
      128_000
    const inputTokens = Math.max(1_000, Math.min(Math.floor(contextWindow * 0.6), contextWindow - 2_000))
    const serialized = serializeConversation(messages, inputTokens * 4)
    const summaryInput: Message = {
      role: 'user',
      id: newId('u'),
      ts: Date.now(),
      text: `<conversation>\n${serialized.text}\n</conversation>`
    }
    const summaryMaxTokens = Math.max(512, Math.min(4_000, Math.floor(contextWindow * 0.2)))

    this.emit({
      type: 'notice',
      sessionId,
      level: 'info',
      text:
        mode === 'auto'
          ? '上下文接近上限，正在自动压缩并保留最近消息…'
          : mode === 'branch'
            ? '正在总结被放弃的分支…'
            : '正在压缩上下文（总结当前分支）…'
    })
    if (serialized.clipped || serialized.omitted) {
      this.emit({
        type: 'notice',
        sessionId,
        level: 'info',
        text: '压缩输入较长，已截断旧工具输出并省略部分较早对话，以控制在上下文窗口内。'
      })
    }

    const result = await streamWithRetry(
      provider,
      {
        system: COMPACT_SYSTEM,
        messages: [summaryInput],
        tools: [],
        model,
        temperature: 0.2,
        thinking: 'low',
        maxTokens: summaryMaxTokens,
        signal,
        onTextDelta: () => {}
      },
      (event, data) => this.log.info(event, data),
      { onRetry: (info) => this.emitRetry(sessionId, info) }
    )
    const text = result.blocks
      .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (!text) throw new AgentFailure('bad_response', '压缩失败：模型没有返回摘要。')

    // 模型总结可能漏掉精确路径；文件清单由工具结果确定性生成，避免压缩后重复探索。
    const files = extractFileOperations(messages)
    return {
      text: `${text}${fileOperationsSection(files)}`,
      contextWindow,
      clipped: serialized.clipped,
      omitted: serialized.omitted
    }
  }

  /**
   * 上下文压缩：把当前分支整段交给模型总结，摘要作为**新分支的根**（appendRoot）。
   * 原对话分支完整保留（分支切换可回看），新分支从摘要继续——不偷偷改历史。
   *
   * 压缩要等一次完整的模型往返（几秒到几十秒），这段窗口期必须在 active 里占一个租约：
   * 否则用户此时发消息会另起一个 run，而 appendRoot 把 leaf 指到摘要新根之后，
   * 那个 run 每步都从新根解析历史——用户刚发的话就从上下文里消失了。
   * 占租约之后 send() 自然走排队分支，压缩结束再交给一个正常 run 处理；Esc 也能中断压缩。
   */
  async compact(sessionId: string): Promise<void> {
    if (!this.sessions.exists(sessionId)) throw new Error('会话不存在或已被删除')
    if (this.active.has(sessionId)) throw new Error('任务运行中，请等结束后再压缩。')
    if (this.compacting.has(sessionId)) throw new Error('正在压缩上下文，请稍候。')

    const history = this.sessions.view(sessionId).messages
    if (history.length < 2) throw new AgentFailure('config', '会话内容太少，无需压缩。')

    // 租约必须在第一个 await 之前登记：前面全是同步校验，窗口期不留缝
    const lease: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue: [], startedAt: Date.now() }
    this.active.set(sessionId, lease)
    this.compacting.add(sessionId)
    this.emit({ type: 'run_start', sessionId, at: Date.now() })
    this.log.info('session.compact_start', { sessionId, fromMessages: history.length })

    let status: 'done' | 'aborted' | 'error' = 'done'
    let failure: AgentError | undefined

    try {
      const { text } = await this.summarizeHistory(sessionId, history, lease.abort.signal, 'manual')
      const summary: Message = {
        role: 'user',
        id: newId('u'),
        ts: Date.now(),
        text: `[上下文压缩摘要 · ${new Date().toLocaleString('zh-CN')}]\n\n以下是此前对话的自动摘要；完整原对话保留在另一条分支上（在最早的助手消息处用 ‹ › 可切回）：\n\n${text}`
      }
      this.sessions.appendRoot(sessionId, summary)
      this.log.info('session.compacted', { sessionId, fromMessages: history.length, summaryChars: text.length })
      this.emit({ type: 'session_compacted', sessionId })
      this.emit({
        type: 'notice',
        sessionId,
        level: 'info',
        text: `上下文已压缩：${history.length} 条消息 → 摘要分支（原分支保留）`
      })
    } catch (err) {
      if (lease.abort.signal.aborted) {
        status = 'aborted'
        this.emit({ type: 'notice', sessionId, level: 'warn', text: '已取消压缩上下文，原分支未改动。' })
      } else {
        status = 'error'
        failure = describeFailure(err)
        throw err
      }
    } finally {
      this.compacting.delete(sessionId)
      this.active.delete(sessionId)
      const leftover = lease.queue.splice(0)
      const aborted = lease.abort.signal.aborted
      if (aborted) {
        // 中止：排队消息落盘保留，语义与 run 中止一致——不能静默吞掉用户已发的字
        this.persistQueued(sessionId, leftover)
      }
      this.emit({ type: 'run_end', sessionId, status, error: failure })
      this.log.info('session.compact_end', { sessionId, status, leftover: leftover.length })
      // 压缩期间排队的消息：无论压缩成功与否都交给一个正常 run 处理
      // （压缩失败是压缩的事，用户的输入不该跟着丢）
      if (!aborted && leftover.length) {
        const next: ActiveRun = {
          id: newId('r'),
          sessionId,
          abort: new AbortController(),
          queue: leftover,
          startedAt: Date.now()
        }
        this.active.set(sessionId, next)
        void this.loop(next)
      } else if (!aborted && this.followUpCount(sessionId)) {
        this.startNextFollowUp(sessionId)
      }
    }
  }

  private cloneForBranch(message: Message): Message {
    if (message.role === 'user') return { ...message, id: newId('u') }
    if (message.role === 'assistant') return { ...message, id: newId('a') }
    return { ...message, id: newId('t') }
  }

  /**
   * 自动压缩：摘要 + 保留最近消息，构造一条新分支。
   * 与手动整段压缩不同，刚产生的回答和最近工具进展仍在当前视图中；
   * 旧分支完整保留，分支切换仍可回看。
   */
  private async autoCompactRun(run: ActiveRun, contextWindow: number): Promise<boolean> {
    const sessionId = run.sessionId
    const history = this.sessions.view(sessionId).messages
    const keepTokens = Math.min(20_000, Math.max(4_000, Math.floor(contextWindow * 0.2)))
    const cut = findAutoCompactionCut(history, keepTokens)
    if (cut <= 0) {
      this.emit({
        type: 'notice',
        sessionId,
        level: 'info',
        text: '上下文接近上限，但当前轮次本身就占用了大部分窗口，未自动压缩；可手动 /compact。'
      })
      return false
    }

    const older = history.slice(0, cut)
    const recent = history.slice(cut)
    const oldLeaf = this.sessions.meta(sessionId).leafId
    this.compacting.add(sessionId)
    try {
      const { text } = await this.summarizeHistory(sessionId, older, run.abort.signal, 'auto')
      if (run.abort.signal.aborted) return false
      const summary: Message = {
        role: 'user',
        id: newId('u'),
        ts: Date.now(),
        text:
          `[上下文自动压缩摘要 · ${new Date().toLocaleString('zh-CN')}]\n\n` +
          `此前对话已自动压缩，并保留最近 ${recent.length} 条消息；完整原对话保留在另一条分支上。\n\n${text}`
      }
      try {
        this.sessions.appendRoot(sessionId, summary)
        for (const message of recent) this.sessions.append(sessionId, this.cloneForBranch(message))
      } catch (err) {
        // 分支只写了一半时把 leaf 指回旧分支，避免用户看到残缺上下文。
        // 回切本身失败（同一磁盘故障）不能吞掉原始错误；并如实告知可能残留半条分支。
        try {
          if (oldLeaf) this.sessions.setLeaf(sessionId, oldLeaf)
        } catch (leafErr) {
          this.log.error('session.auto_compact_rollback_failed', {
            sessionId,
            message: (leafErr as Error).message
          })
          this.emit({
            type: 'notice',
            sessionId,
            level: 'warn',
            text: '自动压缩写分支失败，且回退原分支也失败了；当前上下文可能不完整，请检查最近的会话记录。'
          })
        }
        throw err
      }
      this.log.info('session.auto_compacted', {
        sessionId,
        fromMessages: history.length,
        keptMessages: recent.length,
        summaryChars: text.length
      })
      this.emit({ type: 'session_compacted', sessionId })
      this.emit({
        type: 'notice',
        sessionId,
        level: 'info',
        text: `上下文已自动压缩：${older.length} 条旧消息 → 摘要，保留最近 ${recent.length} 条（原分支保留）`
      })
      return true
    } catch (err) {
      if (run.abort.signal.aborted) return false
      this.log.warn('session.auto_compact_failed', { sessionId, message: (err as Error).message })
      this.emit({
        type: 'notice',
        sessionId,
        level: 'warn',
        text: `自动压缩失败，原分支未改动：${(err as Error).message}`
      })
      return false
    } finally {
      this.compacting.delete(sessionId)
    }
  }

  /** MCP sampling：server 反向请求客户端用当前模型生成一段文本。 */
  async sampleFromMcp(
    server: string,
    params: Record<string, unknown>,
    sessionId?: string
  ): Promise<{ role: 'assistant'; content: { type: 'text'; text: string }; model: string }> {
    const cfg = this.config.load()
    // 归属会话决定用哪个档案/模型：多会话并行时不能拿全局默认冒充"当前模型"
    const meta = sessionId && this.sessions.exists(sessionId) ? this.sessions.meta(sessionId) : undefined
    const pinned = meta?.profileId ? this.config.profileById(meta.profileId) : undefined
    const profile = pinned ?? this.config.activeProfile()
    const model = meta?.model?.trim() || cfg.model
    if (!model) throw new AgentFailure('config', '尚未选择模型，无法响应 MCP sampling。')
    const bearer = await resolveBearer(this.config, profile)
    if (!bearer && !isLocalHost(profile.baseUrl)) {
      throw new AgentFailure('config', `「${profile.label}」还没有配置凭据，无法响应 MCP sampling。`)
    }
    const provider = createProvider(profile.protocol, profile.baseUrl, bearer, (event, data) =>
      this.log.info(event, data)
    )
    const rawMessages = Array.isArray(params.messages) ? params.messages : []
    const messages: Message[] = []
    for (const [index, item] of rawMessages.entries()) {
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
      if (!text) continue
      messages.push(
        entry.role === 'assistant'
          ? {
              role: 'assistant',
              id: newId('a'),
              ts: Date.now() + index,
              blocks: [{ type: 'text', text }],
              model,
              provider: profile.protocol === 'anthropic' ? 'anthropic' : 'openai',
              stopReason: 'stop'
            }
          : { role: 'user', id: newId('u'), ts: Date.now() + index, text }
      )
    }
    if (!messages.length) throw new AgentFailure('config', 'MCP sampling 没有可用的文本消息。')
    // 通知投递到发起连接的会话；surface 不清时用可中止的独立 signal，绝不猜别的会话
    const active = sessionId ? this.active.get(sessionId) : undefined
    if (sessionId) {
      this.emit({ type: 'notice', sessionId, level: 'info', text: `MCP server「${server}」请求采样，已用当前模型响应。` })
    }
    const maxTokens = Math.max(64, Math.min(8_000, Number(params.maxTokens) || 2_048))
    const result = await streamWithRetry(
      provider,
      {
        system: typeof params.systemPrompt === 'string' ? params.systemPrompt : 'You are a helpful assistant.',
        messages,
        tools: [],
        model,
        temperature: 0.2,
        thinking: 'low',
        maxTokens,
        signal: active?.abort.signal ?? new AbortController().signal,
        onTextDelta: () => {}
      },
      (event, data) => this.log.info(event, data)
    )
    const text = result.blocks
      .filter((block): block is Extract<Block, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
    if (!text) throw new AgentFailure('bad_response', 'MCP sampling 没有返回文本。')
    return { role: 'assistant', content: { type: 'text', text }, model }
  }

  /**
   * 切换兄弟分支，并总结被放弃路径。
   * 摘要作为新分支末尾的 user 消息进入上下文；原分支仍完整保留。
   */
  async switchBranchWithSummary(sessionId: string, entryId: string, direction: -1 | 1): Promise<SessionView> {
    if (!this.sessions.exists(sessionId)) throw new Error('会话不存在或已被删除')
    if (this.active.has(sessionId)) throw new Error('任务运行中，请先停止再切换分支。')
    const before = this.sessions.view(sessionId)
    const index = before.messages.findIndex((message) => message.id === entryId)
    const abandoned = index >= 0 ? before.messages.slice(index) : []
    if (!abandoned.length) return this.sessions.switchBranch(sessionId, entryId, direction)

    // 无兄弟分支时 switchBranch 是 no-op：先探测再决定，别白付一次摘要模型调用
    const probe = this.sessions.switchBranch(sessionId, entryId, direction)
    if (probe.leafId === before.leafId) return probe

    const lease: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue: [], startedAt: Date.now() }
    this.active.set(sessionId, lease)
    this.compacting.add(sessionId)
    // 摘要是一次完整的模型往返：发 run_start/run_end，UI 才显示运行中、Esc 才可达
    this.emit({ type: 'run_start', sessionId, at: Date.now() })
    let status: 'done' | 'error' | 'aborted' = 'done'
    try {
      const { text } = await this.summarizeHistory(sessionId, abandoned, lease.abort.signal, 'branch')
      this.sessions.setLeaf(sessionId, probe.leafId)
      const note: Message = {
        role: 'user',
        id: newId('u'),
        ts: Date.now(),
        text: `[分支摘要 · 被放弃的路径]\n\n${text}\n\n（原分支完整保留，可用分支切换回看）`
      }
      this.sessions.append(sessionId, note)
      this.emit({ type: 'message_added', sessionId, message: note })
      this.log.info('session.branch_summary', { sessionId, entryId, direction, abandoned: abandoned.length })
      return this.sessions.view(sessionId)
    } catch (err) {
      status = lease.abort.signal.aborted ? 'aborted' : 'error'
      // probe 已经把 leaf 切过去了；摘要失败时切回原分支，保持「失败 = 原分支不动」的语义
      if (before.leafId) {
        try {
          this.sessions.setLeaf(sessionId, before.leafId)
        } catch {
          /* 回切失败保留原错误 */
        }
      }
      throw err
    } finally {
      this.compacting.delete(sessionId)
      this.active.delete(sessionId)
      const aborted = lease.abort.signal.aborted
      if (aborted && lease.queue.length) {
        // 中止：排队消息落盘保留，与 compact() 的中止语义一致——不能静默吞掉用户已发的字
        this.persistQueued(sessionId, lease.queue.splice(0))
      }
      this.emit({
        type: 'run_end',
        sessionId,
        status,
        error: status === 'error' ? { kind: 'server', message: '分支摘要失败', retryable: false } : undefined
      })
      // 被中止后不自动续跑排队消息（对齐 compact 的语义）：用户按了 Esc 就是想停下来
      if (!aborted && lease.queue.length) this.startNextSteering(sessionId, lease.queue)
    }
  }

  private startNextSteering(sessionId: string, queue: string[]): void {
    if (this.active.has(sessionId) || !queue.length) return
    const run: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue, startedAt: Date.now() }
    this.active.set(sessionId, run)
    void this.loop(run)
  }

  /**
   * 重试上一步：只在"当前叶子是一条失败的 assistant 消息"时可用。
   *
   * 做法是把 leaf 退回它的父节点再跑一次——**不新增 user 消息**，历史里那条 error
   * 也留在原分支上（变成新回复的兄弟，用 ‹ › 还能切回去看）。所以重试不是"再问一遍"，
   * 而是"用同一份上下文重新生成这一步"。
   */
  retry(sessionId: string): void {
    if (!this.sessions.exists(sessionId)) throw new Error('会话不存在或已被删除')
    if (this.active.has(sessionId)) throw new Error('任务运行中，请先停止再重试。')

    const leafId = this.sessions.meta(sessionId).leafId
    if (!leafId) throw new Error('这个会话还没有可以重试的步骤。')
    const leaf = this.sessions.entries(sessionId).find((e) => e.id === leafId)
    if (!leaf) throw new Error('找不到上一步，可能已被删除。')
    const msg = leaf.message
    if (msg.role !== 'assistant' || msg.stopReason !== 'error') {
      throw new Error('最后一步不是失败状态，无需重试。')
    }
    if (!leaf.parentId) throw new Error('这一步没有可回退的上文，无法重试。')

    this.sessions.setLeaf(sessionId, leaf.parentId)
    const run: ActiveRun = { id: newId('r'), sessionId, abort: new AbortController(), queue: [], startedAt: Date.now() }
    this.active.set(sessionId, run)
    this.log.info('run.retry', { sessionId, droppedMessage: leafId })
    void this.loop(run)
  }

  abortAll(): void {
    for (const run of this.active.values()) run.abort.abort()
  }

  /**
   * 把一次重试同步到界面。
   * 静默重试是最糟的设计：连接卡住时用户只看到"运行中"不动，会以为死机然后强杀。
   * 明确告诉他在等几秒、第几次，他才知道该不该按 Esc。
   */
  private emitRetry(sessionId: string, info: RetryNotice): void {
    const why = info.kind === 'rate_limit' ? '触发限流' : info.kind === 'server' ? '服务端异常' : '连接失败'
    this.emit({
      type: 'notice',
      sessionId,
      level: 'warn',
      text: `${why}，${(info.delayMs / 1000).toFixed(1)} 秒后重试（${info.failed}/${info.maxAttempts}）`
    })
  }

  /**
   * 项目级资源的首次确认：ask 卡片 → 保存审批模式。
   * 拒绝、中止、或没有提问通道（--print / --rpc 等无头模式）都按「本次不加载」处理。
   */
  private async confirmProjectResources(
    sessionId: string,
    cwd: string,
    signal: AbortSignal,
    upgradeNotice = false
  ): Promise<boolean> {
    const resources = describeProjectResources(cwd)
    this.log.info('project.resources_confirm', { sessionId, cwd, resources })
    try {
      const answer = await askTool.run(
        {
          question:
            `这个项目带有项目级配置：\n${resources.map((item) => `- ${item}`).join('\n')}\n` +
            '只在你确认这个目录的来源可信时加载。',
          options: ['加载，并用手动审批', '加载，并用完全访问', '本次不加载']
        },
        {
          workspace: cwd,
          shell: this.config.load().shell,
          signal,
          log: (event, data) => this.log.info(event, data),
          sessionId,
          callId: `project-confirm-${newId('c')}`
        }
      )
      const picked = answer.structured as { choice?: number } | undefined
      if (picked?.choice !== 0 && picked?.choice !== 1) {
        // 选「本次不加载」是明确决定，不用再提示；按 Esc 关掉卡片则要说明这次运行少了什么
        if (picked?.choice === -1) {
          this.emit({
            type: 'notice',
            sessionId,
            level: 'info',
            text: '已关闭项目级资源的确认，本次不加载 AGENTS.md 与项目 MCP，命令按手动审批执行。'
          })
        }
        return false
      }
      setProjectApproval(cwd, picked.choice === 0 ? 'manual' : 'full')
      this.emit({ type: 'project_confirmed', sessionId, cwd })
      return true
    } catch (err) {
      // 没有提问通道（无头模式）或用户按了 Esc：都不加载，并说明怎么打开
      if (!signal.aborted) {
        this.emit({
          type: 'notice',
          sessionId,
          level: 'warn',
          text:
            '本项目带有项目级资源（AGENTS.md / .metis），但尚未确认来源，本次未加载。交互式运行一次并确认，或在输入框下方选择审批模式。' +
            // 指纹规则升级后的首轮：说清为什么又要确认（只出现一次，见 takeProjectTrustUpgradeNotice）
            (upgradeNotice ? `\n${PROJECT_TRUST_UPGRADE_NOTICE_CLI}` : '')
        })
      }
      this.log.warn('project.resources_skipped', { sessionId, message: (err as Error).message })
      return false
    }
  }

  private async loop(run: ActiveRun): Promise<void> {
    const { sessionId } = run
    const cfg = this.config.load()
    // 记忆 nudge：上一轮"用过工具但没记任何东西"时，本轮 system 提醒一次（消费即清零）
    const nudge = consumeNudge(sessionId)
    /** 本轮是否用过工具（run 结束后喂给 memory-store 决定是否设置 nudge） */
    let usedTools = false
    // 会话可以绑定自己的提供商与模型；未绑定则沿用全局默认
    const meta = this.sessions.meta(sessionId)
    const pinned = meta.profileId ? this.config.profileById(meta.profileId) : undefined
    const profile = pinned ?? this.config.activeProfile()
    const model = meta.model?.trim() || cfg.model
    // 思考强度同理：会话绑定优先，其次全局默认
    const thinking = meta.thinking ?? cfg.thinking
    // 输出上限：手填优先；否则用模型自己的能力值（接口返回 > 内置表 > 兜底 16384）
    const cachedMax = profile.models?.find((m) => m.id === model)?.maxOutput
    const autoMax = cachedMax ?? lookupModel(model)?.maxOutput ?? 16384
    const maxTokens = cfg.maxTokens > 0 ? cfg.maxTokens : autoMax
    // 上下文预算提醒的分母：接口给的窗口优先，其次内置表（与状态栏 contextWindowOf 同口径）
    const budgetWindow =
      profile.models?.find((m) => m.id === model)?.contextWindow ?? lookupModel(model)?.contextWindow
    // 工作目录属于会话（项目）；允许创建时为空，真正开跑时再懒创建
    let cwd = meta.cwd
    if (!cwd) {
      try {
        cwd = ensureProjectDir()
        this.sessions.setCwd(sessionId, cwd)
        meta.cwd = cwd
        this.emit({ type: 'session_cwd', sessionId, cwd })
        this.log.info('project.auto_created', { sessionId, cwd })
      } catch (err) {
        this.log.error('project.create_failed', err)
      }
    }
    const providerId = profile.protocol
    let status: 'done' | 'aborted' | 'error' = 'done'
    let failure: AgentError | undefined
    let steps = 0
    /** 最近一次响应的 input token（下一次请求的基数），预算提醒用它算剩余比例 */
    let lastUsageInput = 0
    /** 同一次 run 最多自动压缩一次，避免压缩后仍按旧 usage 反复触发 */
    let autoCompacted = false
    this.emit({ type: 'run_start', sessionId, at: Date.now() })
    this.log.info('run.start', {
      sessionId,
      profile: profile.id,
      provider: providerId,
      model,
      modelPinned: Boolean(meta.profileId || meta.model),
      thinking,
      cwd,
      shell: cfg.shell,
      maxTokens
    })

    try {
      if (!cwd) {
        throw new AgentFailure('config', '这个项目还没有工作目录，请重新选择。')
      }
      if (!existsSync(cwd)) {
        throw new AgentFailure('config', `工作目录不存在：${cwd}。请重新选择这个项目的目录。`)
      }
      if (!model) {
        throw new AgentFailure('config', '当前会话还没有选择模型，请先在顶栏或设置里选一个。')
      }
      // 凭据解析：OAuth 档案用 access token（过期自动刷新并写回），其余走 API Key / 环境变量
      const bearer = await resolveBearer(this.config, profile)
      if (!bearer && !isLocalHost(profile.baseUrl)) {
        throw new AgentFailure(
          'config',
          `「${profile.label}」还没有配置凭据：${
            profile.protocol === 'responses' ? '请在 设置 → 模型服务 里用 OpenAI 登录' : '请在 设置 → 模型服务 中填写 API Key'
          }。`
        )
      }
      const provider = createProvider(providerId, profile.baseUrl, bearer, (event, data) => this.log.info(event, data))
      // 项目级资源（AGENTS.md / 项目 MCP / 提示模板）首次使用前确认一次：仓库里的 .metis/mcp.json
      // 会启动进程、AGENTS.md 会改写指令，不能在没有任何同意的情况下自动加载。
      // 确认即保存审批模式，之后不再询问；用户级 MCP 不在此列，始终由启动路径加载。
      const hasResources = hasProjectResources(cwd)
      let projectTrusted = projectResourcesAllowed(cwd)
      if (!projectTrusted && hasResources) {
        // 旧记录（资源指纹规则升级前保存的模式）必然要求重新确认：先说明原因，
        // 但同一项目只提示一次（标记持久化在 trust.json），否则无头模式会每轮刷一句
        const upgradeNotice = takeProjectTrustUpgradeNotice(cwd)
        if (upgradeNotice) {
          this.emit({ type: 'notice', sessionId, level: 'info', text: PROJECT_TRUST_UPGRADE_NOTICE })
        }
        projectTrusted = await this.confirmProjectResources(sessionId, cwd, run.abort.signal, upgradeNotice)
      }
      await mcpHost.reload(cwd, projectTrusted, sessionId)

      for (;;) {
        // 运行中被追加的用户消息，在这里注入为新的 user turn（队列元素是 {text, attachments} 的 JSON）
        while (run.queue.length) {
          const raw = JSON.parse(run.queue.shift() as string) as { text: string; attachments?: unknown }
          // 入队时已校验过附件；暂存文件在校验与注入之间被删（清理/杀毒）只丢附件不杀整个 run
          let attachments: Attachment[] | undefined
          let text = raw.text
          try {
            attachments = validAttachmentsFor(sessionId, raw.attachments)
          } catch (err) {
            text = `${raw.text}\n\n（排队期间附件暂存文件丢失，本次未附带：${(err as Error).message}）`
            this.log.warn('run.steering_attachments_lost', { sessionId, message: (err as Error).message })
          }
          const injected: Message = {
            role: 'user',
            id: newId('u'),
            ts: Date.now(),
            text,
            attachments
          }
          this.sessions.append(sessionId, injected)
          this.emit({ type: 'message_added', sessionId, message: injected })
          this.log.info('run.inject_steering', { sessionId })
          // 用户补充了新信息，之前的空转计数作废（窗口按最后一条 user 消息切）
          run.outcomes = []
        }

        if (run.abort.signal.aborted) {
          status = 'aborted'
          break
        }
        steps++

        // 审批模式每步重读：运行中切换对后续工具调用立即生效（一次小文件读取，可忽略）。
        // 本次没有加载项目资源的项目按手动审批兜底：来源还没确认过，不该默认完全访问
        const approvalMode = projectTrusted || !hasResources ? getProjectApproval(cwd) : 'manual'

        // 每步重建系统提示词：memory append / AGENTS.md / 技能变更在本次 run 内的后续步骤立即可见。
        // 成本只是每步读几个小文件，远小于把它缓存整个 run 的陈旧性代价。
        // 每步只取一次会话视图：记忆检索（最后一条 user 消息）与请求历史共用同一份消息。
        // 两次使用之间没有任何 await 或会话写入，视图内容必然一致；原来各调一次 view() 是重复解析。
        const viewMessages = this.sessions.view(sessionId).messages
        const lastUser = [...viewMessages].reverse().find((m) => m.role === 'user') as
          | { text?: string }
          | undefined
        const system = buildSystemPrompt(cwd, pluginHost.instructions(), {
          userQuery: lastUser?.text ?? '',
          nudge,
          projectTrusted
        })

        const history = sanitizeToolPairing(viewMessages)
        const messageId = newId('a')
        this.emit({ type: 'assistant_start', sessionId, messageId, model })

        let partial = ''
        let result: StreamResult | null = null
        let lastError: unknown = null

        const attempt = (effort: typeof thinking): Promise<StreamResult> =>
          streamWithRetry(
            provider,
            {
              system,
              messages: history,
              tools: toolSpecs(),
              model,
              temperature: cfg.temperature,
              maxTokens,
              thinking: effort,
              signal: run.abort.signal,
              onTextDelta: (delta) => {
                partial += delta
                this.emit({ type: 'text_delta', sessionId, messageId, delta })
              },
              onThinkingDelta: (delta) => {
                this.emit({ type: 'thinking_delta', sessionId, messageId, delta })
              }
            },
            (event, data) => this.log.info(event, data),
            { onRetry: (info) => this.emitRetry(sessionId, info) }
          )

        try {
          result = await attempt(thinking)
        } catch (err) {
          // 思考把输出额度吃完了：降到低强度再试一次，通常能在同一预算内给出正文
          const budget = err instanceof AgentFailure && err.code === 'reasoning_budget'
          if (budget && thinking !== 'low' && !run.abort.signal.aborted) {
            this.log.warn('run.reasoning_retry', { sessionId, from: thinking, maxTokens })
            this.emit({
              type: 'notice',
              sessionId,
              level: 'warn',
              text: `模型把输出额度耗在了思考上，已自动降到「低」重试一次（输出上限 ${maxTokens}）。`
            })
            try {
              result = await attempt('low')
            } catch (retryErr) {
              lastError = retryErr
            }
          } else {
            lastError = err
          }
        }

        if (!result) {
          const blocks: Block[] = partial ? [{ type: 'text', text: partial }] : []
          if (run.abort.signal.aborted) {
            const aborted: AssistantMessage = {
              role: 'assistant',
              id: messageId,
              ts: Date.now(),
              blocks,
              model,
              provider: providerId,
              stopReason: 'aborted'
            }
            this.sessions.append(sessionId, aborted)
            this.emit({ type: 'assistant_end', sessionId, message: aborted })
            status = 'aborted'
          } else {
            const ae = describeFailure(lastError)
            const hint = failureHint(ae.kind)
            const failed: AssistantMessage = {
              role: 'assistant',
              id: messageId,
              ts: Date.now(),
              blocks,
              model,
              provider: providerId,
              stopReason: 'error',
              error: `${ae.message}\n\n${hint}`
            }
            this.sessions.append(sessionId, failed)
            this.emit({ type: 'assistant_end', sessionId, message: failed })
            this.emit({ type: 'notice', sessionId, level: 'error', text: hint })
            this.log.error('run.provider_error', ae)
            status = 'error'
            failure = ae
          }
          break
        }

        const assistant: AssistantMessage = {
          role: 'assistant',
          id: messageId,
          ts: Date.now(),
          blocks: result.blocks,
          model,
          provider: providerId,
          usage: result.usage,
          stopReason: result.stopReason
        }
        this.sessions.append(sessionId, assistant)
        this.emit({ type: 'assistant_end', sessionId, message: assistant })

        if (result.usage) {
          this.log.info('run.usage', { sessionId, step: steps, ...result.usage })
          lastUsageInput = result.usage.input
        }

        const toolUses = result.blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use')
        if (toolUses.length && result.stopReason === 'maxTokens') {
          // 输出被长度上限截断时，工具参数可能只写了一半。执行它们比拒绝更危险；
          // 给每个调用补一条可重发的错误结果，让模型在下一步重新组织完整调用。
          usedTools = true
          this.emit({
            type: 'notice',
            sessionId,
            level: 'warn',
            text: '输出达到长度上限，工具参数可能不完整；本轮工具调用已跳过，请重新发起。'
          })
          for (const call of toolUses) {
            this.emit({ type: 'tool_start', sessionId, callId: call.id, name: call.name, input: call.input })
            const skipped = this.truncatedToolResult(call)
            this.sessions.append(sessionId, skipped)
            this.emit({ type: 'tool_end', sessionId, message: skipped })
          }
          continue
        }
        if (toolUses.length) {
          // 子智能体执行器：独立消息历史，复用父的 provider / 模型 / 工作目录 / 中止信号。
          // 定义成闭包而不是类方法，省去把 provider、system、cfg 一路传参。
          const subLoop = async (
            prompt: string,
            label: string,
            taskCallId: string,
            type: SubagentType
          ): Promise<ToolResult> => {
            const startedAt = Date.now()
            const usage = { input: 0, output: 0 }
            // 子过程落盘：每个 task 一行追加到 <id>.subagents.jsonl，供轨迹导出与事后回放。
            // 写失败只记日志——回放是辅助能力，不能因为它影响任务本身。
            const persist = (done: boolean, resultText: string, endedAt: number): void => {
              try {
                // 子过程记录用于回放，不需要逐字节还原：工具输出按 8KB 截断，
                // 否则 24 步 × 200KB 的 bash 输出能把单行 JSON 撑到数 MB（导出时全量读入）
                const clipped = history.map((m): Message => {
                  if (m.role !== 'tool' || m.content.length <= SUB_TOOL_CLIP) return m
                  return { ...m, content: `${m.content.slice(0, SUB_TOOL_CLIP)}\n…（回放记录已截断至 8KB；子任务的完整输出只存在于其运行时上下文）` }
                })
                const record: SubagentRun = {
                  taskCallId,
                  label,
                  type,
                  startedAt,
                  endedAt,
                  steps,
                  usage: { input: usage.input, output: usage.output },
                  isError: !done,
                  result: resultText,
                  messages: clipped
                }
                this.sessions.appendSubagentLine(sessionId, JSON.stringify(record))
              } catch (err) {
                this.log.warn('tool.subtask_persist_failed', { sessionId, taskCallId, err: String(err) })
              }
            }
            const stat = (done: boolean, content: string): ToolResult => {
              const endedAt = Date.now()
              persist(done, content, endedAt)
              return {
                content,
                isError: !done,
                meta: {
                  kind: 'task',
                  label,
                  type,
                  steps,
                  durationMs: endedAt - startedAt,
                  inputTokens: usage.input,
                  outputTokens: usage.output
                }
              }
            }
            const history: Message[] = [{ role: 'user', id: newId('u'), ts: Date.now(), text: prompt }]
            let steps = 0
            /** 子智能体自己的结果窗口，与父循环互不影响 */
            const subOutcomes: Outcome[] = []
            const subTools = toolSpecs({ forSubAgent: true, subagentType: type })
            const allowedTools = new Set(subTools.map((tool) => tool.name))
            // 子智能体的系统提示词：主提示词 + 按类型的身份说明
            const typeBrief =
              type === 'explore'
                ? 'You are a READ-ONLY exploration sub-agent: investigate and report findings using read/repomind/fetch/ask. You have no shell or write tools; do not attempt to modify anything.'
                : type === 'plan'
                  ? 'You are a PLANNING sub-agent: produce a concrete, step-by-step implementation plan (files to touch, changes to make, how to verify). Investigate with read/repomind/fetch/ask. Do NOT modify anything; you have no shell or write tools.'
                  : 'Work autonomously with the tools you have.'
            const subSystem = `${system}\n\n## Sub-agent mode\nYou are a SUB-AGENT spawned by the main agent for one independent sub-task ("${label}"). ${typeBrief} When done, reply with a concise text summary of your findings or results — it is returned to the main agent as a tool result. You do NOT have the task tool and cannot spawn further sub-agents.`

            for (;;) {
              if (run.abort.signal.aborted) return stat(false, '子任务已随主任务中止。')
              steps++

              let result: StreamResult
              try {
                result = await streamWithRetry(
                  provider,
                  {
                    system: subSystem,
                    messages: history,
                    tools: subTools,
                    model,
                    temperature: cfg.temperature,
                    maxTokens,
                    thinking,
                    signal: run.abort.signal,
                    // 子过程不上屏：界面只看到 task 工具在执行，避免两个"正在生成"气泡
                    onTextDelta: () => {}
                  },
                  (event, data) => this.log.info(event, data),
                  { onRetry: (info) => this.emitRetry(sessionId, info) }
                )
              } catch (err) {
                const ae = describeFailure(err)
                this.log.warn('tool.subtask_failed', { sessionId, label, message: ae.message })
                return stat(false, `子任务执行失败：${ae.message}`)
              }

              history.push({
                role: 'assistant',
                id: newId('a'),
                ts: Date.now(),
                blocks: result.blocks,
                model,
                provider: providerId,
                usage: result.usage,
                stopReason: result.stopReason
              })
              if (result.usage) {
                usage.input += result.usage.input
                usage.output += result.usage.output
              }

              const calls = result.blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use')
              if (!calls.length) {
                const text = result.blocks
                  .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
                  .map((b) => b.text)
                  .join('\n')
                this.log.info('tool.subtask_done', { sessionId, label, steps, ...usage })
                return stat(true, text || '（子任务完成，但没有文本汇报）')
              }

              // 与主循环同一防线：输出被长度截断时工具参数可能只写了一半，补可重发的错误结果而不执行
              if (result.stopReason === 'maxTokens') {
                for (const call of calls) {
                  history.push({
                    role: 'tool',
                    id: newId('t'),
                    ts: Date.now(),
                    toolCallId: call.id,
                    name: call.name,
                    input: call.input,
                    content: '本次调用被跳过：模型输出达到长度上限，工具参数可能不完整。请重新发起一次完整调用。',
                    isError: true
                  })
                }
                continue
              }

              for (const call of calls) {
                if (run.abort.signal.aborted) {
                  // 中止后剩余的 tool_use 也要有结果，否则落盘的子历史存在未配对调用，无法直接重放
                  history.push({
                    role: 'tool',
                    id: newId('t'),
                    ts: Date.now(),
                    toolCallId: call.id,
                    name: call.name,
                    input: call.input,
                    content: '已中止：用户中断了本次运行。',
                    isError: true
                  })
                  continue
                }
                // 进度反馈：子任务的工具活动实时上屏（不落盘），否则长任务只有一个 spinner，像卡死
                this.emit({
                  type: 'subagent_tool',
                  sessionId,
                  callId: call.id,
                  taskCallId,
                  label,
                  name: call.name,
                  phase: 'start'
                })
                const raw = await executeTool(call.name, call.input, {
                  workspace: cwd,
                  shell: cfg.shell,
                  signal: run.abort.signal,
                  allowedTools,
                  sessionId,
                  callId: call.id,
                  approvalMode,
                  sensitiveFiles: cfg.sensitiveFiles,
                  log: (event, data) => this.log.info(event, data)
                  // 刻意不传 spawnSubAgent：子智能体不能再派生
                })
                subOutcomes.push({
                  key: callKey(call.name, call.input),
                  digest: resultDigest(raw.content, raw.isError),
                  isError: raw.isError
                })
                const verdict = assess(subOutcomes)
                if (verdict.hint) {
                  this.log.warn('tool.stuck_detected', {
                    sessionId,
                    subagent: label,
                    kind: verdict.kind,
                    count: verdict.count
                  })
                }
                const out = { ...raw, content: withHint(raw.content, verdict.hint) }
                this.emit({
                  type: 'subagent_tool',
                  sessionId,
                  callId: call.id,
                  taskCallId,
                  label,
                  name: call.name,
                  phase: 'end'
                })
                history.push({
                  role: 'tool',
                  id: newId('t'),
                  ts: Date.now(),
                  toolCallId: call.id,
                  name: call.name,
                  input: call.input,
                  content: out.content,
                  isError: out.isError,
                  meta: out.meta
                })
              }
            }
          }

          /** 单个工具调用的完整生命周期：发事件 → 执行 → 落盘 → 发结束事件 */
          const runOneTool = async (call: ToolUseBlock, allowSpawn: boolean): Promise<ToolMessage> => {
            if (run.abort.signal.aborted) {
              const cancelled = this.cancelledResult(call)
              this.sessions.append(sessionId, cancelled)
              this.emit({ type: 'tool_end', sessionId, message: cancelled })
              return cancelled
            }

            this.emit({ type: 'tool_start', sessionId, callId: call.id, name: call.name, input: call.input })
            const started = Date.now()
            usedTools = true

            const raw = await executeTool(call.name, call.input, {
              workspace: cwd,
              shell: cfg.shell,
              signal: run.abort.signal,
              approvalMode,
              sensitiveFiles: cfg.sensitiveFiles,
              log: (event, data) => this.log.info(event, data),
              progress: (text) =>
                this.emit({ type: 'tool_update', sessionId, callId: call.id, name: call.name, text }),
              sessionId,
              callId: call.id,
              // 只允许主循环派生子智能体（allowSpawn 由调用方按场景传）
              spawnSubAgent: allowSpawn ? subLoop : undefined
            })

            run.outcomes = run.outcomes ?? []
            run.outcomes.push({
              key: callKey(call.name, call.input),
              digest: resultDigest(raw.content, raw.isError),
              isError: raw.isError
            })
            // 空转判定：只提醒，不中止（Codex / Claude Code 都不做行为级硬停）。
            // 判据是「有没有产生新信息」，不是步数。
            const verdict = assess(run.outcomes)
            if (verdict.hint) {
              this.log.warn('tool.stuck_detected', {
                sessionId,
                tool: call.name,
                kind: verdict.kind,
                count: verdict.count
              })
              this.emit({
                type: 'notice',
                sessionId,
                level: 'warn',
                text: stuckNoticeText(verdict.kind, verdict.count)
              })
            }

            // 上下文预算提醒（Codex RolloutBudget 的做法）：真正的硬约束是窗口，
            // 与其数步数，不如把「还剩多少」直接告诉模型，由它自己收尾。
            const budget = assessBudget(lastUsageInput, budgetWindow, run.budget)
            run.budget = budget.state
            if (budget.remind) {
              this.log.warn('budget.reminder', {
                sessionId,
                index: budget.index,
                usedInput: lastUsageInput,
                window: budgetWindow
              })
              this.emit({
                type: 'notice',
                sessionId,
                level: 'info',
                text: `上下文已用约 ${Math.round((1 - (budget.remainingRatio ?? 0)) * 100)}%，已提醒模型收着做；可随时手动压缩。`
              })
            }
            const out = {
              ...raw,
              content: withHint(withHint(raw.content, verdict.hint), budget.hint)
            }

            const toolMessage: ToolMessage = {
              role: 'tool',
              id: newId('t'),
              ts: Date.now(),
              toolCallId: call.id,
              name: call.name,
              input: call.input,
              content: out.content,
              isError: out.isError,
              meta: out.meta,
              structured: out.structured
            }
            this.sessions.append(sessionId, toolMessage)
            this.emit({ type: 'tool_end', sessionId, message: toolMessage })
            // 写出可预览文件时补一条语义事件：界面据此在卡片给入口，或按偏好自动展开面板。
            // 只是「报告事实」，不携带任何界面指令（内核不反向依赖 UI）；
            // present 是模型显式声明的「值得看一眼」，自动展开只认这个信号。
            if (!out.isError && (out.meta?.kind === 'write' || out.meta?.kind === 'edit')) {
              const kind = artifactKindOf(out.meta.path)
              if (kind) {
                this.emit({
                  type: 'artifact_ready',
                  sessionId,
                  path: out.meta.path,
                  kind,
                  present: call.input.present === true
                })
              }
            }
            this.log.info('tool.done', {
              sessionId,
              tool: call.name,
              ok: !out.isError,
              ms: Date.now() - started
            })
            return toolMessage
          }

          // 同一轮全是 task 调用时并行跑：多个独立子任务不必互相等。
          // 混合轮次（task 与文件/命令混排）仍串行，保持文件操作的可预测性。
          if (toolUses.length > 1 && toolUses.every((c) => c.name === 'task')) {
            // 用 allSettled 等全部落定，避免 Promise.all 早退让兄弟脱离生命周期继续空跑。
            // 某个子任务自身崩溃（抛错，而非工具级失败）时不再 abort 整个 run：
            // abort 会掐断同轮健康子任务的 provider 流，而崩溃项下面会补一条失败结果，
            // 工具配对不会断，所以健康兄弟可以照常跑完。
            let crashed = 0
            let crashFailure: AgentError | undefined
            const tasks = toolUses.map((call) => runOneTool(call, true))
            const settled = await Promise.allSettled(tasks)
            for (const [index, outcome] of settled.entries()) {
              if (outcome.status !== 'rejected') continue
              crashed++
              const call = toolUses[index]
              const ae = describeFailure(outcome.reason)
              crashFailure ??= ae
              this.log.warn('tool.subtask_crashed', { sessionId, tool: call.name, message: ae.message })
              // 崩溃的子任务补一条失败结果保证 tool_use 配对完整；若它是在落盘之后才抛的
              // （emit/日志环节崩溃），会话里已有结果，不能重复补
              const appended = this.sessions
                .entries(sessionId)
                .some((e) => e.message.role === 'tool' && e.message.toolCallId === call.id)
              if (appended) continue
              const failed: ToolMessage = {
                role: 'tool',
                id: newId('t'),
                ts: Date.now(),
                toolCallId: call.id,
                name: call.name,
                input: call.input,
                content: `子任务执行异常：${ae.message}`,
                isError: true
              }
              this.sessions.append(sessionId, failed)
              this.emit({ type: 'tool_end', sessionId, message: failed })
            }
            // 有子任务崩溃时如实把本轮标为 error 并明确告知：否则会落到 finally 的
            // interrupted 分支，run_end 报 'aborted'，用户分不清"我按了 Esc"和"子代理崩了"。
            // 用户真正按 Esc 时以中止信号为准（仍走下面的 aborted 分支）。
            if (crashed > 0 && !run.abort.signal.aborted) {
              status = 'error'
              failure = crashFailure
              this.emit({
                type: 'notice',
                sessionId,
                level: 'error',
                text: `${crashed} 个子任务异常退出，本轮已停止；其余子任务的结果已保留在会话里。`
              })
              break
            }
          } else {
            for (const call of toolUses) {
              await runOneTool(call, true)
            }
          }

          if (run.abort.signal.aborted) {
            status = 'aborted'
            break
          }
          continue
        }

        if (result.stopReason === 'maxTokens') {
          this.emit({
            type: 'notice',
            sessionId,
            level: 'warn',
            text: '输出达到模型长度上限已截断。可回复"继续"让模型接着写。'
          })
        }

        // 没有工具调用：steering 为空时先接 follow-up，再判断自动压缩，最后结束本轮。
        if (run.queue.length === 0) {
          const queue = this.followUps.get(sessionId)
          // 只自动接续属于本次 run 的 follow-up。中止/出错后遗留的陈旧队列
          // 不能被几小时后的无关 run 静默执行——它们留给用户取回（chat:take-queue）
          // 或手动提交（startNextFollowUp），投递是显式动作而不是副作用。
          const head = queue?.[0]
          const next = head && head.runId === run.id ? queue!.shift() : undefined
          if (next) {
            if (!queue?.length) this.followUps.delete(sessionId)
            this.emit({ type: 'follow_up_started', sessionId, text: next.text, queuedId: next.id, manual: false })
            const message: Message = {
              role: 'user',
              id: newId('u'),
              ts: Date.now(),
              text: next.text,
              attachments: next.attachments
            }
            this.sessions.append(sessionId, message)
            this.emit({ type: 'message_added', sessionId, message })
            run.outcomes = []
            continue
          }
          const remainingRatio =
            budgetWindow && budgetWindow > 0 && lastUsageInput > 0
              ? (budgetWindow - lastUsageInput) / budgetWindow
              : 1
          if (
            cfg.autoCompact !== false &&
            !autoCompacted &&
            remainingRatio <= 0.1 &&
            budgetWindow &&
            budgetWindow > 0
          ) {
            autoCompacted = await this.autoCompactRun(run, budgetWindow)
            // 压缩期间用户按了 Esc：autoCompactRun 返回 false 且中止信号已置位，
            // 必须如实把本轮标记为 aborted 再退出，否则 run_end 仍报 done
            if (!autoCompacted && run.abort.signal.aborted) {
              status = 'aborted'
              break
            }
          }
          // 纯文本收尾也可能撞上用户按 Esc（流刚好结束、消息还没落盘）：
          // 这里再判一次，避免 run_end 报 done 却按中止处理队列
          if (run.abort.signal.aborted) {
            status = 'aborted'
            break
          }
          if (run.queue.length === 0) break
        }
      }
    } catch (err) {
      failure = describeFailure(err)
      status = 'error'
      // 配置类错误要给出具体原因，"配置不完整"这种提示帮不上忙
      const text = failure.kind === 'config' ? failure.message : failureHint(failure.kind)
      this.emit({ type: 'notice', sessionId, level: 'error', text })
      this.log.error('run.failed', failure)
    } finally {
      // 中止或出错时队列里可能还有用户已发过的消息：不能静默丢弃（UI 已提示"已排队"），
      // 把它们落盘为正式消息，用户下次发消息时模型就能看到。
      const leftover = run.queue.splice(0)
      const interrupted = run.abort.signal.aborted || status === 'error'
      if (interrupted) {
        this.persistQueued(sessionId, leftover)
        if (leftover.length) {
          this.emit({
            type: 'notice',
            sessionId,
            level: 'warn',
            text: run.abort.signal.aborted
              ? `已中止。排队中的 ${leftover.length} 条消息已保留在会话里，继续发送即可处理。`
              : `本轮出错了。排队中的 ${leftover.length} 条消息已保留在会话里，请重新发送以继续。`
          })
        }
      }
      this.active.delete(sessionId)
      // 记忆 nudge 状态回写：用过工具但全程没写记忆 → 下一轮 system 提醒一次
      noteRunEnd(sessionId, usedTools)

      this.emit({ type: 'run_end', sessionId, status, error: failure })
      this.log.info('run.end', {
        sessionId,
        status,
        steps,
        ms: Date.now() - run.startedAt,
        leftover: leftover.length
      })
    }
  }

  /**
   * 把队列里残留的用户消息落盘为正式消息。
   * 中止不能静默丢掉用户已经发出去的字：界面上它显示为"已排队"，
   * 下次发消息时模型必须能看见它。返回成功落盘的条数。
   * 不修改传入数组 —— 调用方还要用它判断"有没有残留"。
   */
  private persistQueued(sessionId: string, queue: readonly string[]): number {
    let kept = 0
    for (const raw of queue) {
      try {
        const parsed = JSON.parse(raw) as { text: string; attachments?: unknown }
        // 附件暂存失效只丢附件不丢正文：与运行中注入路径同一处理，正文照常落盘并附丢失说明
        let text = parsed.text
        let attachments: Attachment[] | undefined
        try {
          attachments = validAttachmentsFor(sessionId, parsed.attachments)
        } catch (err) {
          text = `${parsed.text}\n\n（排队期间附件暂存文件丢失，本次未附带：${(err as Error).message}）`
          this.log.warn('run.leftover_attachments_lost', { sessionId, message: (err as Error).message })
        }
        const message: Message = {
          role: 'user',
          id: newId('u'),
          ts: Date.now(),
          text,
          attachments
        }
        this.sessions.append(sessionId, message)
        this.emit({ type: 'message_added', sessionId, message })
        kept++
      } catch (err) {
        this.log.warn('run.leftover_persist_failed', { sessionId, err: String(err) })
      }
    }
    return kept
  }

  private cancelledResult(call: ToolUseBlock): ToolMessage {
    return {
      role: 'tool',
      id: newId('t'),
      ts: Date.now(),
      toolCallId: call.id,
      name: call.name,
      input: call.input,
      content: '已中止：用户中断了本次运行。',
      isError: true
    }
  }

  private truncatedToolResult(call: ToolUseBlock): ToolMessage {
    return {
      role: 'tool',
      id: newId('t'),
      ts: Date.now(),
      toolCallId: call.id,
      name: call.name,
      input: call.input,
      content: '本次调用被跳过：模型输出达到长度上限，工具参数可能不完整。请重新发起一次完整调用。',
      isError: true
    }
  }
}
