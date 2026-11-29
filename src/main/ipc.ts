import { BrowserWindow, app, dialog, ipcMain, shell, type IpcMainInvokeEvent, type MessageBoxOptions, type OpenDialogOptions } from 'electron'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { buildTrajectory } from './trajectory'
import { trajectoryToMarkdown } from './trajectory-md'
import type {
  Bootstrap,
  ConfigPatch,
  ModelListRequest,
  ModelListResult,
  McpServerStatus,
  PluginInfo,
  ProjectInfo,
  Protocol,
  SendResult,
  SessionSummary,
  SessionView,
  SkillDetail,
  SkillInfo,
  ThinkingEffort,
  Trajectory
} from '@shared/types'
import { IPC } from '@shared/ipc'
import { context } from './context'
import { bindPreviewCwdResolver, previewUrlFor } from './preview-server'
import { skillsDelete, skillsList, skillsRead, skillsWrite } from './skills-manager'
import { logger } from './logger'
import { getDataDir, paths } from './paths'
import { canReuseCredentials, listModels } from './models'
import { resolveBearer, startLogin, type LoginHandle } from './oauth'
import { pluginHost } from './plugins'
import { getProjectApproval, hasProjectApproval, projectResourcesAllowed, hasProjectResources, setProjectApproval } from './project-approval'
import { mcpHost } from './mcp'
import { describeFailure } from './agent/errors'
import { assertSessionId } from './agent/session'
import { answerAsk, bindAskCloseDelivery, bindAskDelivery } from './agent/tools/ask'
import { answerMcpElicit, bindElicitCloseDelivery, bindElicitDelivery } from './mcp-elicit'
import { createSchedule, listSchedules, removeSchedule, removeSchedulesBySession, updateSchedule, type ScheduleTask } from './scheduler'
import { searchSessions, type SessionSearchHit } from './session-search'
import {
  attachmentLimit,
  discardStagedAttachments,
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  pickMime,
  removeSessionAttachments,
  stageAttachment
} from './attachments'
import { changes as workspaceChanges, diffOf, listDir, openFile, openWorkspace, readTextFile, searchFiles } from './workspace'
import { termHost } from './term'
import type { PickedFile, TermShellKind } from '@shared/types'

function validatePatch(raw: unknown): ConfigPatch {
  if (!raw || typeof raw !== 'object') throw new Error('无效的配置参数')
  return raw as ConfigPatch
}

/** thinking 白名单：sessionNew / sessionThinking 共用，非法值一律忽略（与 config.load 同一集合） */
const THINKING_LEVELS: ThinkingEffort[] = ['low', 'high', 'max']

function validThinking(value: unknown): ThinkingEffort | undefined {
  return THINKING_LEVELS.includes(value as ThinkingEffort) ? (value as ThinkingEffort) : undefined
}

/**
 * 用户在「启用完全访问」原生确认框里点取消时的固定 message：
 * IPC 只透传 message，渲染层靠这句识别「取消」而不是「失败」（见 store.setProjectApproval）。
 */
const APPROVAL_CANCEL_MESSAGE = '已取消启用完全访问模式'

/** 弹系统目录选择框；取消返回 null，调用方据此决定"什么都不做"。 */
async function pickDirectory(win: BrowserWindow | null, defaultPath?: string): Promise<string | null> {
  const opts: OpenDialogOptions = {
    title: '选择项目目录',
    buttonLabel: '用作项目目录',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath
  }
  const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (result.canceled) return null
  return result.filePaths[0] ?? null
}

/**
 * 所有渲染进程能力都在这里收口：参数校验 → 调用领域逻辑 → 返回纯数据。
 * 渲染进程没有任何 Node/Electron 直接权限。
 */
export function registerIpc(getWindow: () => BrowserWindow | null): void {
  const ctx = context()

  /**
   * IPC 只接受主窗口主 frame 的调用。sender 校验不能替代 XSS 防护，
   * 但能阻止远程 frame、异常 window 或未来新增的错误 preload 边界直接获得特权 API。
   */
  const trustedHandle = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      const win = getWindow()
      const frame = event.senderFrame
      if (!win || event.sender !== win.webContents || !frame || frame !== event.sender.mainFrame) {
        throw new Error('拒绝来自非主窗口主 frame 的 IPC 调用')
      }
      const devUrl = process.env['ELECTRON_RENDERER_URL']
      let trusted = false
      if (devUrl) {
        try {
          trusted = new URL(frame.url).origin === new URL(devUrl).origin
        } catch {
          trusted = false
        }
      } else {
        trusted = frame.url.startsWith('file://')
      }
      if (!trusted) throw new Error('拒绝来自不可信页面的 IPC 调用')
      return listener(event, ...args)
    })
  }

  /**
   * serialization scope（声明式并发，借鉴 Codex app-server 的方法表）：
   * 同一 key 的请求按到达顺序串行，其它通道并发不受影响。
   * key 函数从请求参数提取（如会话 id）；'global' 用于跨会话的可变操作。
   * 注意：handler 之间没有互相等待的通道，不会成环。
   */
  const chains = new Map<string, Promise<unknown>>()
  const serial =
    (
      keyOf: (...args: any[]) => string,
      listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown
    ): ((event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>) =>
    (event, ...args) => {
      const key = keyOf(...args)
      const prev = chains.get(key) ?? Promise.resolve()
      const next = prev.then(() => listener(event, ...args))
      // 记录的是吞掉错误的链尾（下一次请求从它接着排）；finally 里按同一引用清理
      const recorded = next.catch(() => {})
      chains.set(key, recorded)
      void recorded.then(() => {
        if (chains.get(key) === recorded) chains.delete(key)
      })
      return next
    }
  const sessionScoped = (listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) =>
    serial((...args) => `s:${String(args[0] ?? '')}`, listener)
  const globalScoped = (listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) =>
    serial(() => 'global', listener)

  trustedHandle(IPC.bootstrap, (): Bootstrap => {
    const synced = ctx.syncProjects()
    return {
      config: ctx.config.toPublic(),
      sessions: synced.sessions,
      projects: synced.projects,
      appVersion: app.getVersion(),
      platform: process.platform,
      dataDir: getDataDir(),
      logsDir: paths.logs(),
      running: ctx.runner.runningIds()
    }
  })

  trustedHandle(IPC.configSave, globalScoped((_e, raw: unknown) => {
    const patch = validatePatch(raw)
    ctx.config.patch(patch)
    return ctx.config.toPublic()
  }))

  trustedHandle(IPC.logsOpen, async () => {
    const dir = paths.logs()
    const err = await shell.openPath(dir)
    if (err) logger.warn('logs.open_failed', err)
    return dir
  })

  /** 打开（必要时创建空模板）用户人格文件 SOUL.md，用系统默认编辑器编辑 */
  trustedHandle(IPC.soulEdit, async (): Promise<string> => {
    const file = paths.soul()
    if (!existsSync(file)) {
      try {
        writeFileSync(
          file,
          '# SOUL.md — pi 的人格与口吻（存在即注入 system prompt）\n\n# 示例：\n# - 回答保持简洁，先给结论再给细节\n# - 称呼用户为"老板"\n# - 代码注释用英文\n',
          'utf8'
        )
      } catch (err) {
        logger.warn('soul.create_failed', err)
      }
    }
    const err = await shell.openPath(file)
    if (err) logger.warn('soul.open_failed', { err })
    return file
  })

  trustedHandle(IPC.sessionList, () => ctx.syncProjects().sessions)

  trustedHandle(IPC.sessionLoad, (_e, id: string): SessionView => ctx.sessions.view(id))

  /** 只弹目录选择框，不创建任何东西——新建项目时先把目录存在草稿里 */
  trustedHandle(IPC.pickDir, async (): Promise<string | null> => {
    return pickDirectory(getWindow(), ctx.config.load().lastCwd || undefined)
  })

  /**
   * 真正落盘创建会话。渲染层只会在"发送第一条消息"时调用，
   * 所以侧栏不会出现没发过消息的空会话。
   */
  trustedHandle(
    IPC.sessionNew,
    (
      _e,
      cwd?: string,
      preset?: { profileId?: string; model?: string; thinking?: ThinkingEffort; projectId?: string }
    ): SessionView => {
      const cfg = ctx.config.load()
      const requested = typeof cwd === 'string' ? cwd.trim() : ''
      const project = preset?.projectId ? ctx.projects.get(String(preset.projectId)) : undefined
      if (preset?.projectId && !project) throw new Error('项目不存在或已被删除')
      if (project && requested && resolve(project.cwd) !== resolve(requested)) {
        throw new Error('会话目录必须与所属项目一致')
      }
      const dir = project?.cwd ?? requested
      const owned = project ?? (dir ? ctx.projects.ensure(dir) : undefined)
      const profileId =
        preset?.profileId && cfg.profiles.some((p) => p.id === preset.profileId)
          ? preset.profileId
          : cfg.activeProfileId
      const model = preset?.model?.trim() || cfg.model

      const meta = ctx.sessions.create(owned?.cwd ?? dir, {
        profileId,
        model,
        projectId: owned?.id
      })
      // 与 sessionThinking 同一白名单：渲染层传入的 preset.thinking 未校验不能直接落盘
      const thinking = validThinking(preset?.thinking)
      if (thinking) ctx.sessions.setThinking(meta.id, thinking)
      if (dir) ctx.config.setLastCwd(dir)
      ctx.config.setLastSession(meta.id)
      logger.info('session.created', { id: meta.id, cwd: dir || '(lazy)', projectId: owned?.id })
      return ctx.sessions.view(meta.id)
    }
  )

  trustedHandle(IPC.projectList, (): ProjectInfo[] => ctx.syncProjects().projects)

  trustedHandle(IPC.projectCreate, globalScoped((_e, rawCwd: string): { project: ProjectInfo; projects: ProjectInfo[] } => {
    const cwd = String(rawCwd ?? '').trim()
    if (!cwd) throw new Error('请选择项目目录')
    const abs = resolve(cwd)
    let isDir = false
    try {
      isDir = statSync(abs).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) throw new Error(`目录不存在或不可用：${abs}`)
    const project = ctx.projects.ensure(abs)
    ctx.config.setLastCwd(abs)
    logger.info('project.created', { id: project.id, cwd: abs })
    return { project, projects: ctx.projects.list() }
  }))

  trustedHandle(IPC.projectRename, globalScoped((_e, rawId: string, rawName: string): ProjectInfo[] => {
    return ctx.projects.rename(String(rawId ?? ''), String(rawName ?? ''))
  }))

  trustedHandle(IPC.projectToggle, globalScoped((_e, rawId: string, collapsed: boolean): ProjectInfo[] => {
    return ctx.projects.toggle(String(rawId ?? ''), Boolean(collapsed))
  }))

  trustedHandle(IPC.projectDelete, globalScoped((_e, rawId: string): ProjectInfo[] => {
    const id = String(rawId ?? '')
    const synced = ctx.syncProjects()
    const used = synced.sessions.filter((session) => session.projectId === id)
    if (used.length) throw new Error(`项目下还有 ${used.length} 个会话，请先删除会话`)
    const projects = ctx.projects.remove(id)
    logger.info('project.deleted', { id })
    return projects
  }))

  trustedHandle(IPC.projectReveal, async (_e, rawId: string): Promise<string> => {
    const project = ctx.projects.get(String(rawId ?? ''))
    if (!project) throw new Error('项目不存在')
    const err = await shell.openPath(project.cwd)
    if (err) logger.warn('project.reveal_failed', { id: project.id, message: err })
    return project.cwd
  })

  /** 更换某个项目的工作目录；会话一旦开始就不允许再改，避免历史消息的路径失效。 */
  trustedHandle(IPC.sessionCwd, async (_e, id: string): Promise<SessionView | null> => {
    // 与渲染层 store.changeCwd 同一条规则：目录归项目管，项目会话不可单独换目录。
    // UI 拦截只是体验，主进程必须独立拒绝越权请求（CLI 或被篡改的渲染层同样受限）。
    if (ctx.sessions.meta(id).projectId) {
      throw new Error('目录由项目统一管理；需要换目录请新建项目。')
    }
    if (ctx.sessions.hasStarted(id)) {
      throw new Error('会话已经开始，目录不可更改。需要换目录请新建项目。')
    }
    const current = ctx.sessions.view(id)
    const dir = await pickDirectory(getWindow(), current.cwd || ctx.config.load().lastCwd || undefined)
    if (!dir) return null

    const project = ctx.projects.ensure(dir)
    ctx.sessions.setCwd(id, dir)
    ctx.sessions.setProject(id, project.id)
    ctx.config.setLastCwd(dir)
    logger.info('session.cwd_changed', { id, cwd: dir, projectId: project.id })
    return ctx.sessions.view(id)
  })

  trustedHandle(IPC.sessionModel, (_e, rawId: string, profileId: string, model: string): SessionView => {
    const id = assertSessionId(rawId)
    const profile = ctx.config.profileById(String(profileId)) ?? ctx.config.activeProfile()
    ctx.sessions.setModel(id, profile.id, String(model ?? ''))
    logger.info('session.model_changed', { id, profile: profile.id, model })
    return ctx.sessions.view(id)
  })

  trustedHandle(IPC.sessionThinking, (_e, rawId: string, thinking: string | null): SessionView => {
    const id = assertSessionId(rawId)
    const value = validThinking(thinking)
    ctx.sessions.setThinking(id, value)
    logger.info('session.thinking_changed', { id, thinking: value ?? '(global)' })
    return ctx.sessions.view(id)
  })


  trustedHandle(IPC.sessionPin, (_e, rawId: string, pinned: boolean): SessionSummary[] => {
    const id = assertSessionId(rawId)
    ctx.sessions.setPinned(id, Boolean(pinned))
    logger.info('session.pinned', { id, pinned: Boolean(pinned) })
    return ctx.sessions.list()
  })

  /** 在系统文件管理器里定位项目目录；目录还没建好时给出明确提示 */
  trustedHandle(IPC.sessionReveal, (_e, id: string): void => {
    const cwd = ctx.sessions.meta(id).cwd
    if (!cwd) throw new Error('这个项目还没有目录，先发一条消息再打开')
    if (!existsSync(cwd)) throw new Error(`目录不存在：${cwd}`)
    shell.showItemInFolder(cwd)
  })

  /**
   * 导出运行轨迹：仿 agent harness 的 trajectory dump。
   * format=json 是机器可读的完整结构；md 是人类可读的分段报告。
   * 弹系统保存框，取消返回 null。
   */
  trustedHandle(IPC.sessionTrajectory, async (_e, id: string, format: 'json' | 'md'): Promise<string | null> => {
    const trajectory = buildTrajectory(ctx.sessions, id)
    const safeTitle = (trajectory.title || 'session').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50)
    const ext = format === 'json' ? 'json' : 'md'
    const win = getWindow()
    const opts = {
      title: '导出运行轨迹',
      defaultPath: `trajectory-${safeTitle}.${ext}`,
      filters: [{ name: format === 'json' ? 'JSON' : 'Markdown', extensions: [ext] }]
    }
    const picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (picked.canceled || !picked.filePath) return null

    const content =
      format === 'json' ? JSON.stringify(trajectory, null, 2) : trajectoryToMarkdown(trajectory)
    writeFileSync(picked.filePath, content, 'utf8')
    logger.info('session.trajectory_exported', { id, format, path: picked.filePath })
    return picked.filePath
  })

  trustedHandle(IPC.sessionRename, (_e, id: string, title: string): SessionView => {
    ctx.sessions.rename(id, String(title ?? ''))
    return ctx.sessions.view(id)
  })

  trustedHandle(IPC.sessionDelete, async (_e, rawId: string) => {
    const id = assertSessionId(rawId)
    // 先停掉正在跑的任务，等它把收尾消息落盘后再删文件，
    // 否则残留的 append 会把已删除的会话文件重新创建出来。
    ctx.runner.abort(id)
    for (let i = 0; i < 50 && ctx.runner.isRunning(id); i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    // 等待超时（长 bash / 子任务收尾慢）就不能删：否则 run 继续写会重建已删除的文件
    if (ctx.runner.isRunning(id)) {
      throw new Error('会话正在停止中，请稍后再删除。')
    }
    ctx.sessions.remove(id)
    removeSessionAttachments(id)
    termHost.kill(id)
    // 挂在该会话上的定时任务一并下线，避免到点静默失败并被被动禁用
    removeSchedulesBySession(id)
    if (ctx.config.load().lastSessionId === id) ctx.config.setLastSession(ctx.sessions.list()[0]?.id)
    logger.info('session.deleted', { id })
    return ctx.sessions.list()
  })

  trustedHandle(IPC.sessionFork, sessionScoped((_e, id: string, messageId: string): SessionView => {
    if (ctx.runner.isRunning(id)) throw new Error('运行中无法切换分支，请先停止')
    return ctx.sessions.fork(id, messageId)
  }))

  trustedHandle(IPC.sessionClone, (_e, id: string): SessionView => {
    if (ctx.runner.isRunning(id)) throw new Error('运行中无法克隆会话，请先停止')
    return ctx.sessions.clone(id)
  })

  trustedHandle(
    IPC.sessionSwitch,
    sessionScoped(
      async (_e, id: string, entryId: string, direction: -1 | 1): Promise<SessionView> => {
        return ctx.runner.switchBranchWithSummary(id, entryId, direction === -1 ? -1 : 1)
      }
    )
  )

  trustedHandle(IPC.sessionLabel, (_e, id: string, messageId: string, label?: string): SessionView => {
    ctx.sessions.setLabel(id, messageId, label)
    return ctx.sessions.view(id)
  })

  trustedHandle(
    IPC.projectApproval,
    globalScoped(async (_e, rawId: string, rawMode: string): Promise<boolean> => {
      const id = assertSessionId(rawId)
      const cwd = ctx.sessions.meta(id).cwd
      if (!cwd) throw new Error('会话目录尚未确定')
      const mode =
        rawMode === 'manual' || rawMode === 'auto' || rawMode === 'full' ? rawMode : null
      if (!mode) throw new Error('无效的审批模式')
      // 切到 full 后命令不再逐条询问审批，属于高危降级：主进程侧必须有原生用户手势，
      // 不能只信渲染层的一次点击。没保存过模式的项目（默认值虽是 full）同样按“当前不是 full”处理。
      const current = hasProjectApproval(cwd) ? getProjectApproval(cwd) : undefined
      if (mode === 'full' && current !== 'full') {
        const win = getWindow()
        const box: MessageBoxOptions = {
          type: 'warning',
          title: '启用完全访问模式',
          message: '完全访问模式下，Agent 执行命令不再逐条询问审批。',
          detail: `项目目录：${cwd}\n请确认你信任这个目录里的项目级配置与代码。`,
          buttons: ['启用完全访问', '取消'],
          defaultId: 1,
          cancelId: 1,
          noLink: true
        }
        const result = win ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box)
        // 用户点「取消」是正常结果，不是故障：IPC 只透传 message，所以用这句固定文案让渲染层识别
        if (result.response !== 0) throw new Error(APPROVAL_CANCEL_MESSAGE)
      }
      setProjectApproval(cwd, mode)
      // 任一显式模式即视为信任项目：立即加载项目级 MCP（失败只降级该 server）
      await mcpHost.reload(cwd, true, id)
      return true
    })
  )

  // 当前项目的审批模式：没有保存过时按默认值（完全访问）
  trustedHandle(IPC.projectApprovalState, (_e, rawId: string) => {
    const id = assertSessionId(rawId)
    const cwd = ctx.sessions.meta(id).cwd
    if (!cwd) return { hasDir: false as const }
    return {
      hasDir: true as const,
      cwd,
      mode: getProjectApproval(cwd),
      hasResources: hasProjectResources(cwd),
      // 没有显式保存过模式的项目，项目级资源要等首次运行确认后才加载
      confirmed: projectResourcesAllowed(cwd)
    }
  })

  const mcpStatus = async (id: string, force = false): Promise<McpServerStatus[]> => {
    const cwd = ctx.sessions.meta(id).cwd
    // force：用户手动重载 / 刚完成授权，绕过失败退避立刻重试
    await mcpHost.reload(cwd, projectResourcesAllowed(cwd), id, force)
    return mcpHost.status()
  }
  trustedHandle(IPC.mcpStatus, globalScoped((_e, id: string) => mcpStatus(id)))
  trustedHandle(IPC.mcpReload, globalScoped((_e, id: string) => mcpStatus(id, true)))
  // 技能管理（与 agent 的 skills 工具读写同一批文件，格式互相兼容）
  trustedHandle(IPC.skillsList, (): SkillInfo[] => skillsList())
  trustedHandle(IPC.skillsRead, (_e, rawId: string): SkillDetail => skillsRead(String(rawId ?? '')))
  trustedHandle(
    IPC.skillsWrite,
    globalScoped((_e, rawId: string, description: string, body: string): SkillInfo[] =>
      skillsWrite(String(rawId ?? ''), String(description ?? ''), String(body ?? ''))
    )
  )
  trustedHandle(IPC.skillsDelete, globalScoped((_e, rawId: string): SkillInfo[] => skillsDelete(String(rawId ?? ''))))
  // 显式授权：等待该 server 的授权会话完成（授权是用户动作，不在连接路径里阻塞）
  trustedHandle(IPC.mcpAuthorize, async (_e, rawId: string, rawName: string): Promise<boolean> => {
    const id = assertSessionId(rawId)
    const name = String(rawName ?? '')
    const ok = await mcpHost.authorizeByName(name)
    // 授权刚完成：这是一次明确的用户操作，绕过失败退避立刻重连
    if (ok) await mcpStatus(id, true)
    return ok
  })

  trustedHandle(
    IPC.chatSend,
    sessionScoped(
      (
        _e,
        id: string,
        text: string,
        attachments?: unknown,
        mode?: 'steer' | 'followUp',
        opts?: { expectedRunId?: string; clientId?: string }
      ): SendResult => {
        return ctx.runner.send(id, String(text ?? ''), attachments, mode, opts)
      }
    )
  )

  trustedHandle(IPC.chatTakeQueue, (_e, id: string): { id: string; text: string }[] => {
    return ctx.runner.takeFollowUps(id).map((item) => ({ id: item.id, text: item.text }))
  })

  trustedHandle(IPC.chatAbort, (_e, id: string) => {
    ctx.runner.abort(id)
    return true
  })

  /** 重试上一步：回退一格重新生成，不新增 user 消息 */
  trustedHandle(
    IPC.chatRetry,
    sessionScoped((_e, id: string): SessionView => {
      ctx.runner.retry(id)
      return ctx.sessions.view(id)
    })
  )

  // ask 工具：渲染层把用户选择回填给等待中的提问（未知的 callId 忽略）
  trustedHandle(IPC.askAnswer, (_e, callId: string, choice: number, text: string): boolean =>
    answerAsk(String(callId ?? ''), Number(choice ?? -1), String(text ?? ''))
  )

  // MCP elicitation：渲染层把一次性表单的答案回填给等待中的反向请求
  trustedHandle(IPC.mcpElicitAnswer, (_e, callId: string, action: string, content: unknown): boolean => {
    const values = (content ?? {}) as Record<string, unknown>
    const clean: Record<string, string> = {}
    for (const [key, value] of Object.entries(values)) {
      const text = String(value ?? '').trim().slice(0, 2000)
      if (text) clean[key] = text
    }
    return answerMcpElicit(String(callId ?? ''), action === 'accept' ? 'accept' : 'decline', clean)
  })

  /* ---------------- 定时任务 ---------------- */

  trustedHandle(IPC.scheduleList, (): ScheduleTask[] => listSchedules())
  trustedHandle(
    IPC.scheduleCreate,
    (_e, raw: { name?: unknown; cron?: unknown; prompt?: unknown; sessionId?: unknown }): ScheduleTask =>
      createSchedule({
        name: String(raw?.name ?? ''),
        cron: String(raw?.cron ?? ''),
        prompt: String(raw?.prompt ?? ''),
        sessionId: String(raw?.sessionId ?? '')
      })
  )
  trustedHandle(IPC.scheduleUpdate, (_e, id: string, patch: unknown): ScheduleTask => {
    const p = (patch ?? {}) as Record<string, unknown>
    return updateSchedule(String(id ?? ''), {
      name: typeof p.name === 'string' ? p.name : undefined,
      cron: typeof p.cron === 'string' ? p.cron : undefined,
      prompt: typeof p.prompt === 'string' ? p.prompt : undefined,
      sessionId: typeof p.sessionId === 'string' ? p.sessionId : undefined,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : undefined
    })
  })
  trustedHandle(IPC.scheduleRemove, (_e, id: string): void => removeSchedule(String(id ?? '')))

  /** 跨会话检索：拿当前会话列表做范围，扫最近 50 个会话的 JSONL */
  trustedHandle(IPC.sessionSearch, (_e, query: string): SessionSearchHit[] =>
    searchSessions(String(query ?? ''), ctx.sessions.list())
  )

  /* ---------------- 附件 ---------------- */

  /** 渲染层把文件字节传进来，主进程写到本会话的附件目录并返回元数据 */
  trustedHandle(IPC.attachmentStage, (_e, sessionId: string, name: string, mime: string, bytes: unknown) => {
    const sid = assertSessionId(sessionId)
    if (!ctx.sessions.exists(sid)) throw new Error(`会话不存在：${sid}`)
    if (!(bytes instanceof Uint8Array)) throw new Error('无效的附件数据')
    return stageAttachment(sid, String(name ?? ''), String(mime ?? ''), bytes)
  })

  trustedHandle(IPC.attachmentDiscard, (_e, sessionId: string, ids: unknown): void => {
    discardStagedAttachments(sessionId, ids)
  })

  /**
   * 弹系统文件选择框并读出字节（渲染进程沙箱里读不了任意路径）。
   * 只返回字节与元数据，真正的暂存发生在发送时——这样草稿会话也能先挑好附件。
   */
  trustedHandle(IPC.attachmentPick, async (_e): Promise<PickedFile[] | null> => {
    const win = getWindow()
    const opts: OpenDialogOptions = {
      title: '添加附件',
      buttonLabel: '添加',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '图片与文本', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'txt', 'md', 'json', 'csv', 'log', 'ts', 'tsx', 'js', 'jsx', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'css', 'html', 'xml', 'yml', 'yaml', 'toml', 'sh', 'sql'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    }
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (result.canceled || !result.filePaths.length) return null
    if (result.filePaths.length > MAX_ATTACHMENTS) throw new Error(`一条消息最多带 ${MAX_ATTACHMENTS} 个附件`)
    return Promise.all(
      result.filePaths.map(async (p) => {
        const name = p.split(/[\\/]/).pop() ?? p
        const mime = pickMime(p)
        const info = await stat(p)
        if (!info.isFile()) throw new Error(`「${name}」不是普通文件`)
        if (info.size === 0) throw new Error(`「${name}」是空文件`)
        const limit = attachmentLimit(name, mime)
        if (info.size > limit) {
          const label = limit === MAX_IMAGE_BYTES ? '10MB' : `${MAX_TEXT_BYTES / 1024}KB`
          throw new Error(`附件「${name}」超过 ${label} 上限`)
        }
        const bytes = new Uint8Array(await readFile(p))
        if (bytes.byteLength > limit) throw new Error(`附件「${name}」超过大小上限`)
        return { name, mime, bytes }
      })
    )
  })

  /* ---------------- 工作空间面板 ---------------- */

  /** 面板动作都绑定会话的工作目录；目录缺失时给出人能读懂的错误 */
  const requireCwd = (id: unknown): string => {
    const sid = assertSessionId(id)
    const cwd = ctx.sessions.meta(sid).cwd
    if (!cwd) throw new Error('这个项目还没有目录，先发一条消息再试')
    return cwd
  }

  trustedHandle(IPC.workspaceOpen, (_e, id: string): Promise<void> => openWorkspace(requireCwd(id)))

  trustedHandle(IPC.workspaceChanges, (_e, id: string) => workspaceChanges(requireCwd(id)))

  trustedHandle(IPC.workspaceDiff, (_e, id: string, file: string) => diffOf(requireCwd(id), String(file ?? '')))

  trustedHandle(IPC.workspaceFileOpen, (_e, id: string, file: string): Promise<void> =>
    openFile(requireCwd(id), String(file ?? ''))
  )

  /* ---------------- 面板内嵌：文件树 / 终端 ---------------- */

  trustedHandle(IPC.fsList, (_e, rawId: string, rel: string) => listDir(requireCwd(rawId), String(rel ?? '')))

  // HTML 预览的静态服务器：会话 → 工作目录在这里注入（服务器本身懒启动）
  bindPreviewCwdResolver((id) => {
    try {
      return ctx.sessions.meta(id).cwd || undefined
    } catch {
      return undefined
    }
  })
  trustedHandle(IPC.previewUrl, async (_e, rawId: string, rel: string): Promise<string | null> =>
    previewUrlFor(assertSessionId(rawId), String(rel ?? ''))
  )

  /** @ 引用：搜文件名 / 读文本文件（发送时内联），都限定在会话工作目录内 */
  trustedHandle(IPC.fsSearch, (_e, rawId: string, query: string): string[] =>
    searchFiles(requireCwd(rawId), String(query ?? ''))
  )
  trustedHandle(IPC.fsRead, (_e, rawId: string, rel: string): { name: string; text: string } | null =>
    readTextFile(requireCwd(rawId), String(rel ?? ''))
  )

  /** 轨迹数据（面板内检查器，不弹保存框） */
  trustedHandle(IPC.sessionTrajectoryData, (_e, rawId: string): Trajectory =>
    buildTrajectory(ctx.sessions, assertSessionId(rawId))
  )

  /** 上下文压缩：当前分支 → 摘要新分支（耗时模型调用，渲染层自行展示等待态） */
  trustedHandle(IPC.sessionCompact, sessionScoped(async (_e, rawId: string): Promise<SessionView> => {
    const id = assertSessionId(rawId)
    await ctx.runner.compact(id)
    return ctx.sessions.view(id)
  }))

  // ask 工具：提问事件投递到窗口（渲染层弹卡片）
  bindAskDelivery((payload) => {
    const win = getWindow()
    if (win) win.webContents.send(IPC.event, { type: 'ask_question', ...payload })
  })
  bindAskCloseDelivery((payload) => {
    const win = getWindow()
    if (win) win.webContents.send(IPC.event, { type: 'ask_closed', ...payload })
  })
  // MCP elicitation：一次性表单事件（独立于 askQueue 的反向请求队列）
  bindElicitDelivery((req) => {
    const win = getWindow()
    if (win) win.webContents.send(IPC.event, { type: 'mcp_elicit', ...req })
  })
  bindElicitCloseDelivery((payload) => {
    const win = getWindow()
    if (win) win.webContents.send(IPC.event, { type: 'mcp_elicit_closed', ...payload })
  })

  // 内嵌终端事件（流式输出 / 退出）按会话广播给渲染层，渲染层自行按当前会话过滤
  termHost.bind((_sessionId, event) => {
    const win = getWindow()
    if (win) win.webContents.send(IPC.termEvent, event)
  })

  trustedHandle(IPC.termSpawn, (_e, rawId: string, kind: unknown): string =>
    termHost.spawn(assertSessionId(rawId), requireCwd(rawId), kind as TermShellKind)
  )

  trustedHandle(IPC.termWrite, (_e, rawId: string, line: string): void => {
    termHost.write(assertSessionId(rawId), String(line ?? ''))
  })

  trustedHandle(IPC.termData, (_e, rawId: string): string => termHost.data(assertSessionId(rawId)))

  trustedHandle(IPC.termKill, (_e, rawId: string): boolean => {
    termHost.kill(assertSessionId(rawId))
    return true
  })

  /* ---------------- 插件 ---------------- */

  trustedHandle(IPC.pluginsList, (): PluginInfo[] => pluginHost.list())

  trustedHandle(IPC.pluginsReload, (): PluginInfo[] => pluginHost.reload())

  trustedHandle(IPC.pluginsInstall, async (_e, mode: 'file' | 'dir'): Promise<PluginInfo[] | null> => {
    const win = getWindow()
    const opts: OpenDialogOptions =
      mode === 'dir'
        ? { title: '选择插件目录', buttonLabel: '安装', properties: ['openDirectory'] }
        : {
            title: '选择插件清单或脚本',
            buttonLabel: '安装',
            properties: ['openFile'],
            filters: [
              { name: '插件', extensions: ['json', 'js', 'cjs'] },
              { name: '所有文件', extensions: ['*'] }
            ]
          }
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (result.canceled || !result.filePaths[0]) return null

    pluginHost.install(result.filePaths[0])
    return pluginHost.list()
  })

  /** 从 GitHub 仓库安装；失败把原因带回渲染层直接显示 */
  trustedHandle(
    IPC.pluginsInstallGithub,
    async (_e, url: string): Promise<{ ok: boolean; plugins?: PluginInfo[]; error?: string }> => {
      try {
        await pluginHost.installFromGitHub(String(url))
        return { ok: true, plugins: pluginHost.list() }
      } catch (err) {
        const message = (err as Error).message
        logger.warn('plugin.github_install_failed', { url, message })
        return { ok: false, error: message }
      }
    }
  )

  trustedHandle(IPC.pluginsToggle, (_e, id: string, enabled: boolean): PluginInfo[] => {
    pluginHost.setEnabled(String(id), Boolean(enabled))
    return pluginHost.list()
  })

  trustedHandle(IPC.pluginsRemove, (_e, id: string): PluginInfo[] => {
    pluginHost.remove(String(id))
    return pluginHost.list()
  })

  trustedHandle(IPC.pluginsOpenDir, async (): Promise<string> => {
    const dir = paths.plugins()
    const err = await shell.openPath(dir)
    if (err) logger.warn('plugins.open_dir_failed', err)
    return dir
  })

  /**
   * 读取服务商支持的模型名。
   * 优先用界面上尚未保存的 key（用户刚粘贴完就想看列表），否则回落到已存 key / OAuth token。
   */
  trustedHandle(IPC.modelsFetch, async (_e, raw: ModelListRequest): Promise<ModelListResult> => {
    const profileId = String(raw?.profileId ?? '')
    const profile = ctx.config.profileById(profileId)
    const protocol: Protocol =
      raw?.protocol === 'anthropic' || raw?.protocol === 'responses'
        ? raw.protocol
        : profile?.protocol ?? 'openai'
    const baseUrl = String(raw?.baseUrl || profile?.baseUrl || '').trim()
    const typedKey = String(raw?.apiKey ?? '').trim()
    // 已保存凭据只允许发回原来的协议和 origin。改 Base URL 后必须重新输入 Key，
    // 否则“读取模型”会变成把档案凭据转发到任意主机的通道。
    const sameEndpoint = Boolean(
      profile && canReuseCredentials(profile.protocol, profile.baseUrl, protocol, baseUrl)
    )
    const key = typedKey || (sameEndpoint && profile ? await resolveBearer(ctx.config, profile) : '')

    try {
      const models = await listModels(protocol, baseUrl, key)
      if (profile && sameEndpoint) ctx.config.saveModels(profileId, models)
      logger.info('models.fetched', { profileId, protocol, baseUrl, count: models.length })
      return { ok: true, models, fetchedAt: Date.now() }
    } catch (err) {
      const error = describeFailure(err)
      logger.warn('models.fetch_failed', { profileId, protocol, baseUrl, kind: error.kind, message: error.message })
      return { ok: false, models: sameEndpoint ? profile?.models ?? [] : [], error }
    }
  })

  /**
   * OpenAI OAuth 登录：起本地回调服务 → 打开浏览器授权 → token 加密存进档案。
   * 全程最多 5 分钟；端口被占用（已有一次登录在进行）直接报错。
   */
  const pendingLogins = new Map<string, LoginHandle>()
  trustedHandle(IPC.oauthLogin, async (_e, rawId: string): Promise<{ connected: true; account?: string }> => {
    const profileId = String(rawId ?? '')
    if (!ctx.config.profileById(profileId)) throw new Error(`档案不存在：${profileId}`)
    const login = startLogin({ open: (url) => void shell.openExternal(url) })
    pendingLogins.set(profileId, login)
    try {
      const tokens = await login.promise
      ctx.config.setOAuth(profileId, tokens)
      logger.info('oauth.connected', { profile: profileId, account: tokens.account })
      return { connected: true, account: tokens.account }
    } catch (err) {
      throw new Error(`OpenAI 登录失败：${(err as Error).message}`)
    } finally {
      pendingLogins.delete(profileId)
    }
  })

  trustedHandle(IPC.oauthLogout, (_e, rawId: string): void => {
    const profileId = String(rawId ?? '')
    // 先取消进行中的登录：否则浏览器授权完成后会把刚删掉的凭据写回来（注销-复活竞态）
    pendingLogins.get(profileId)?.cancel('用户已注销')
    pendingLogins.delete(profileId)
    ctx.config.clearOAuth(profileId)
    logger.info('oauth.disconnected', { profile: profileId })
  })
}
