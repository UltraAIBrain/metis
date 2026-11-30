import type {
  AgentEvent,
  Attachment,
  AssistantMessage,
  Bootstrap,
  ChangeList,
  ConfigPatch,
  DirEntry,
  McpElicitField,
  Message,
  ModelListResult,
  ModelOption,
  PickedFile,
  PluginInfo,
  ProjectApprovalMode,
  ProjectInfo,
  PublicConfig,
  PublicProfile,
  SessionSummary,
  SessionView,
  TermShellKind,
  ThinkingEffort,
  ToolMessage,
  Trajectory
} from '@shared/types'
import { lookupModel, resolveContextWindow } from '@shared/model-catalog'
import { useCallback, useRef, useSyncExternalStore } from 'react'

export interface SendOutcome {
  ok: boolean
  sessionId: string
}

/**
 * 主进程「启用完全访问」原生确认框里点取消时的固定 message（与 main/ipc.ts 的
 * APPROVAL_CANCEL_MESSAGE 保持一致）：跨进程只透传 message，用文案片段区分取消与失败。
 */
const APPROVAL_CANCEL_MESSAGE = '已取消启用完全访问模式'

export interface LiveState {
  messageId: string
  text: string
  /** 思维链尾部，只用于"思考中"的提示 */
  thinking: string
  tools: { callId: string; name: string; label?: string; progress?: string }[]
  /** 子智能体正在执行的工具（不落盘，只做进度反馈） */
  subTools: { callId: string; taskCallId: string; label: string; name: string }[]
}

export interface Notice {
  id: string
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface PendingQuestion {
  sessionId: string
  callId: string
  question: string
  options: string[]
}

/** MCP elicitation 反向请求：一次性表单（与普通 ask 分开排队，避免互相顶掉） */
export interface PendingElicit {
  sessionId: string
  callId: string
  server: string
  message: string
  fields: McpElicitField[]
}

/** 面板预览请求：把某个产物定位到文件树并选中（nonce 变化才重新应用） */
export interface PreviewTarget {
  sessionId: string
  rel: string
  nonce: number
}

/** 右侧面板的视图类型（每个标签页一个） */
export type PanelView = 'menu' | 'changes' | 'browser' | 'files' | 'terminal' | 'trace'

/** 右侧面板的标签页：按会话归属，存在渲染层内存里 */
export interface PanelTab {
  id: string
  view: PanelView
  /** 创建时间，标签列表里显示相对时间 */
  createdAt: number
  /** 浏览器标签：当前地址（新选项卡由链接点击创建时带上） */
  url?: string
  /** 产物预览定位：nonce 变化时文件视图会选中该路径 */
  target?: { rel: string; nonce: number }
}

export interface PanelTabsState {
  tabs: PanelTab[]
  activeId: string
}

/** 面板展开状态按会话持久化：每个会话记住自己上次是开还是关 */
const PANEL_OPEN_KEY = 'metis.panelOpenBySession'

function readPanelOpenMap(): Record<string, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(PANEL_OPEN_KEY) ?? '{}') as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, boolean> = {}
    for (const [id, open] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof open === 'boolean') out[id] = open
    }
    return out
  } catch {
    return {}
  }
}

/** 标签页 id 全局单调：切会话/重开面板时旧 id 不会撞上新标签 */
let panelTabSeq = 0
export function nextPanelTabId(): string {
  return `tab-${++panelTabSeq}`
}

export interface State {
  ready: boolean
  fatal: string | null
  app: Bootstrap | null
  config: PublicConfig
  sessions: SessionSummary[]
  projects: ProjectInfo[]
  session: SessionView | null
  /** 按会话隔离的流式状态，切换会话不会丢正在生成的内容 */
  live: Record<string, LiveState>
  runningIds: string[]
  queue: Record<string, string[]>
  notices: Notice[]
  settingsOpen: boolean
  loading: boolean
  /** 本次运行中临时拉到的模型列表，优先于配置里的缓存 */
  modelCache: Record<string, ModelOption[]>
  plugins: PluginInfo[]
  /** 右侧功能面板按会话归属：每个会话各自记住展开/收起 */
  panelOpenBySession: Record<string, boolean>
  /** 面板标签页同样按会话归属（内存态；面板宽度仍是全局偏好） */
  panelTabsBySession: Record<string, PanelTabsState>
  /** 功能面板完整视图：面板接管聊天区，顶部多选项卡切换（窗口级视图模式） */
  panelFull: boolean
  /** 待定位的产物预览（非空时面板会打开文件视图并选中该文件） */
  previewTarget: PreviewTarget | null
  /** 按到达顺序保留各会话的待回答提问，界面一次展示一条。 */
  askQueue: PendingQuestion[]
  /** MCP 反向请求队列（elicitation 一次性表单），按到达顺序展示队首 */
  elicitQueue: PendingElicit[]
  /** 项目级资源确认计数：变化时审批 chip 重新读取状态 */
  approvalRevision: number
}

/** 草稿会话 id：新建后未发消息时存在，不写磁盘、不进侧栏 */
/** IPC 抛回来的错误会带一长串前缀，剥掉只留人能读的部分 */
export function cleanIpcError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
}

export const DRAFT_ID = 'draft'
let draftSeq = 0

export function isDraftId(id: string | null | undefined): boolean {
  return Boolean(id && (id === DRAFT_ID || id.startsWith(`${DRAFT_ID}_`)))
}

export function isDraftSession(state: State): boolean {
  return isDraftId(state.session?.id)
}

/**
 * 按内容从排队列表里摘掉一条消息（没匹配到返回 null，调用方保持原状）。
 * 不用 slice(1) 盲出队：run_end 已不清队列，中止后再正常发一条消息会被误判成"队首出队"，
 * 把主进程仍持有的 follow-up chip 摘掉。
 */
function dequeueByText(queue: string[] | undefined, text: string): string[] | null {
  if (!queue?.length) return null
  const wanted = text.trim()
  const idx = queue.findIndex((item) => item.trim() === wanted)
  if (idx < 0) return null
  return [...queue.slice(0, idx), ...queue.slice(idx + 1)]
}

function draftSession(cwd = '', projectId?: string): SessionView {
  return {
    // 每个内存草稿都必须是唯一 id：重复点“新建项目”才能重置输入草稿。
    id: `${DRAFT_ID}_${++draftSeq}`,
    title: '',
    cwd,
    projectId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    leafId: null,
    messages: [],
    branch: {}
  }
}

const EMPTY_CONFIG: PublicConfig = {
  lastCwd: '',
  activeProfileId: 'openai',
  profiles: [],
  model: '',
  temperature: 0.2,
  maxTokens: 0,
  shell: 'auto',
  thinking: 'high',
  autoCompact: true,
  mcpSampling: 'ask',
  previewAutoOpen: 'prompt',
  sensitiveFiles: 'block'
}

let noticeSeq = 0

class Store {
  private state: State = {
    ready: false,
    fatal: null,
    app: null,
    config: EMPTY_CONFIG,
    sessions: [],
    projects: [],
    session: null,
    live: {},
    runningIds: [],
    queue: {},
    notices: [],
    settingsOpen: false,
    loading: false,
    modelCache: {},
    plugins: [],
    panelOpenBySession: readPanelOpenMap(),
    panelTabsBySession: {},
    panelFull: false,
    previewTarget: null,
    askQueue: [],
    elicitQueue: [],
    approvalRevision: 0
  }

  private listeners = new Set<() => void>()
  private initialized = false
  private navigationSeq = 0
  private sessionsSeq = 0
  private sendingIds = new Set<string>()
  private creatingProject = false
  private draftSendSessionId: string | null = null
  private modelSeq = new Map<string, number>()
  private liveFrame: number | null = null
  private pendingLive = new Map<string, { messageId: string; text: string; thinking: string }>()
  /** 预览请求序号：只有 id 变化时面板才重新定位同一条路径 */
  private previewSeq = 0
  /** 上一次自动展开的产物：同一个文件连续被写时不反复抢焦点 */
  private lastAutoPreview: { sessionId: string; rel: string } | null = null
  /** 每个会话视图的本地修改版本；异步 loadSession 只能在版本未变时落地。 */
  private sessionRevisions = new Map<string, number>()

  private rev(id: string): number {
    return this.sessionRevisions.get(id) ?? 0
  }

  private bumpSessionRevision(id: string): void {
    this.sessionRevisions.set(id, this.rev(id) + 1)
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getSnapshot = (): State => this.state

  private set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
    const next = typeof patch === 'function' ? patch(this.state) : patch
    this.state = { ...this.state, ...next }
    for (const fn of this.listeners) fn()
  }

  /** 草稿会话的占位 id：只在内存里存在，发第一条消息时才真正落盘 */
  private get currentId(): string | null {
    const id = this.state.session?.id
    return !id || isDraftId(id) ? null : id
  }

  /** 草稿发送后自动落盘的会话 id；Composer 用它区分“自动切换”与用户手动切换。 */
  isDraftSendSession(id: string): boolean {
    return this.draftSendSessionId === id
  }

  /* ---------------- 初始化 ---------------- */

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true

    if (typeof window === 'undefined' || !window.metis) {
      this.set({ ready: true, fatal: '预加载脚本未注入，应用无法与主进程通信。请重新启动。' })
      return
    }

    // 事件在 bootstrap 之前就可能到达（定时任务、上次未结束的运行）。
    // 先缓冲，应用快照后按顺序重放，避免旧快照覆盖运行状态或丢掉 message_added。
    const buffered: AgentEvent[] = []
    let initializing = true
    window.metis.onEvent((event) => {
      if (initializing) buffered.push(event)
      else this.onEvent(event)
    })
    window.metis.onMenuAction((action) => this.onMenuAction(action))

    try {
      const app = await window.metis.bootstrap()
      const session = await this.resolveInitialSession(app)
      this.set({
        app,
        config: app.config,
        sessions: app.sessions,
        projects: app.projects,
        session,
        runningIds: app.running
      })
      initializing = false
      // 缓冲期事件可能晚于初始快照落盘：按消息 id 去重，避免同一消息在 UI 出现两份
      // （快照已含该消息、message_added 又到一次），直到该 run 的 run_end 触发 reload 才自愈
      const seenIds = new Set(
        (this.state.session?.messages ?? []).map((m) => (m as { id?: string }).id ?? '')
      )
      for (const event of buffered) {
        if (
          event.type === 'message_added' &&
          event.message.id &&
          seenIds.has(event.message.id)
        ) {
          continue
        }
        this.onEvent(event)
      }
      buffered.length = 0
      this.set({ ready: true })
      void this.loadPlugins()
    } catch (err) {
      initializing = false
      buffered.length = 0
      this.set({ ready: true, fatal: `初始化失败：${(err as Error).message}` })
    }
  }

  private async resolveInitialSession(app: Bootstrap): Promise<SessionView | null> {
    const list = app.sessions
    const preferred =
      app.config.lastSessionId && list.some((s) => s.id === app.config.lastSessionId)
        ? app.config.lastSessionId
        : list[0]?.id
    if (!preferred) return null // 没有项目就显示起始页，不偷偷弹目录选择框
    try {
      return await window.metis.loadSession(preferred)
    } catch {
      return null
    }
  }

  /* ---------------- 会话操作 ---------------- */

  /**
   * 新建项目：先选目录并落盘项目，再打开一个该项目的内存草稿会话。
   * 只有发出第一条消息时才会创建会话文件，空会话不会污染侧栏。
   */
  async createProject(): Promise<ProjectInfo | null> {
    if (this.creatingProject) return null
    this.creatingProject = true
    try {
      const dir = await window.metis.pickDirectory()
      if (!dir) return null
      const result = await window.metis.createProject(dir)
      this.set({ projects: result.projects })
      if (result.project.collapsed) await this.toggleProject(result.project.id, false)
      this.openProjectDraft(result.project)
      return result.project
    } catch (err) {
      this.notify('error', `创建项目失败：${cleanIpcError(err)}`)
      return null
    } finally {
      this.creatingProject = false
    }
  }

  /** 在已有项目下开一个新会话草稿；同一项目可以有任意多条会话。 */
  startProjectSession(projectId: string): void {
    const project = this.state.projects.find((item) => item.id === projectId)
    if (!project) {
      this.notify('error', '项目不存在或已被删除')
      return
    }
    if (project.collapsed) void this.toggleProject(project.id, false)
    this.openProjectDraft(project)
  }

  private openProjectDraft(project: ProjectInfo): void {
    this.navigationSeq++
    this.draftSendSessionId = null
    this.set({ session: draftSession(project.cwd, project.id), loading: false })
  }

  /** 无目录的临时草稿；旧数据/未归档会话仍可用。 */
  newSession(): void {
    this.navigationSeq++
    this.draftSendSessionId = null
    this.set({ session: draftSession(), loading: false })
  }

  private async fetchProjects(): Promise<ProjectInfo[] | null> {
    try {
      return await window.metis.listProjects()
    } catch (err) {
      this.notify('error', `读取项目失败：${cleanIpcError(err)}`)
      return null
    }
  }

  async refreshProjects(): Promise<void> {
    const projects = await this.fetchProjects()
    if (projects) this.set({ projects })
  }

  async renameProject(id: string, name: string): Promise<void> {
    try {
      this.set({ projects: await window.metis.renameProject(id, name) })
    } catch (err) {
      this.notify('error', `重命名项目失败：${cleanIpcError(err)}`)
    }
  }

  async toggleProject(id: string, collapsed: boolean): Promise<void> {
    const previous = this.state.projects
    this.set({
      projects: previous.map((project) => (project.id === id ? { ...project, collapsed } : project))
    })
    try {
      this.set({ projects: await window.metis.toggleProject(id, collapsed) })
    } catch (err) {
      this.set({ projects: previous })
      this.notify('error', `更新项目失败：${cleanIpcError(err)}`)
    }
  }

  async deleteProject(id: string): Promise<void> {
    if (this.state.session && isDraftId(this.state.session.id) && this.state.session.projectId === id) {
      this.notify('warn', '当前项目里还有未发送的会话，请先发送或切换会话')
      return
    }
    try {
      this.set({ projects: await window.metis.deleteProject(id) })
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  async revealProject(id: string): Promise<void> {
    try {
      await window.metis.revealProject(id)
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  /** 更换当前项目的目录；会话开始后不再允许改 */
  async changeCwd(): Promise<void> {
    const session = this.state.session
    if (!session) return
    if (session.projectId) {
      this.notify('warn', '目录由项目统一管理；需要换目录请新建项目')
      return
    }
    const navigation = this.navigationSeq
    if (isDraftId(session.id)) {
      try {
        const dir = await window.metis.pickDirectory()
        if (dir && navigation === this.navigationSeq && this.state.session === session) {
          // 目录与项目绑定：如果目标目录已有项目则直接归入，否则由后端在首次发送时新建项目。
          const project = this.state.projects.find((item) => item.cwd === dir)
          this.set({ session: { ...session, cwd: dir, projectId: project?.id } })
        }
      } catch (err) {
        this.notify('error', `选择目录失败：${(err as Error).message}`)
      }
      return
    }
    const id = this.currentId
    if (!id) return
    if ((this.state.session?.messages.length ?? 0) > 0) {
      this.notify('warn', '会话已经开始，目录不可更改。需要换目录请新建项目。')
      return
    }
    try {
      const view = await window.metis.changeSessionCwd(id)
      if (!view || navigation !== this.navigationSeq || this.currentId !== id) return
      this.set({ session: view })
      const [sessions, projects] = await Promise.all([this.listSessions(), this.fetchProjects()])
      if (navigation !== this.navigationSeq || this.currentId !== id) return
      this.set({
        ...(sessions ? { sessions } : {}),
        ...(projects ? { projects } : {})
      })
    } catch (err) {
      this.notify('error', `更换目录失败：${(err as Error).message}`)
    }
  }

  async selectSession(id: string): Promise<void> {
    if (id === this.currentId) return
    const request = ++this.navigationSeq
    // 手动切换即放弃"草稿发送在途"的标记：陈旧 id 会让 Composer 把目标会话
    // 误判成草稿落盘的延续，导致发送态卡死与跨会话草稿污染。
    this.draftSendSessionId = null
    this.set({ loading: true })
    try {
      const view = await window.metis.loadSession(id)
      if (request !== this.navigationSeq) return
      this.set({ session: view, loading: false })
    } catch (err) {
      if (request === this.navigationSeq) this.set({ loading: false })
      this.notify('error', `打开会话失败：${(err as Error).message}`)
    }
  }

  async deleteSession(id: string): Promise<void> {
    const deletingCurrent = id === this.currentId
    const navigation = deletingCurrent ? ++this.navigationSeq : this.navigationSeq
    try {
      const sessions = await window.metis.deleteSession(id)
      // 清掉该会话的流式/排队残留，避免幽灵状态
      const live = { ...this.state.live }
      delete live[id]
      const queue = { ...this.state.queue }
      delete queue[id]
      // 面板状态也按会话存：会话删了就一起清，别留孤儿键
      const panelOpenBySession = { ...this.state.panelOpenBySession }
      delete panelOpenBySession[id]
      const panelTabsBySession = { ...this.state.panelTabsBySession }
      delete panelTabsBySession[id]
      this.persistPanelOpen(panelOpenBySession)
      if (deletingCurrent) {
        // 删掉的是当前项目：还有别的就切过去，没有就回到起始页（不自动建）
        const next = sessions[0] ? await window.metis.loadSession(sessions[0].id) : null
        if (navigation !== this.navigationSeq) return
        this.set({ session: next, sessions, loading: false, live, queue, panelOpenBySession, panelTabsBySession })
      } else {
        this.set({ sessions, live, queue, panelOpenBySession, panelTabsBySession })
      }
    } catch (err) {
      this.notify('error', `删除会话失败：${(err as Error).message}`)
    }
  }

  /** 置顶 / 取消置顶：主进程返回重排后的完整列表 */
  async setSessionPinned(id: string, pinned: boolean): Promise<void> {
    try {
      this.set({ sessions: await window.metis.setSessionPinned(id, pinned) })
    } catch (err) {
      this.notify('error', `置顶失败：${cleanIpcError(err)}`)
    }
  }

  /** 在系统文件管理器里定位项目目录 */
  async revealSession(id: string): Promise<void> {
    try {
      await window.metis.revealSession(id)
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  /** 导出运行轨迹（JSON 机器可读 / Markdown 人类可读）；取消保存框静默返回 */
  async exportTrajectory(id: string, format: 'json' | 'md'): Promise<void> {
    try {
      const savedTo = await window.metis.exportTrajectory(id, format)
      if (savedTo) this.notify('info', `轨迹已导出到 ${savedTo}`)
    } catch (err) {
      this.notify('error', `导出轨迹失败：${cleanIpcError(err)}`)
    }
  }

  async renameSession(id: string, title: string): Promise<void> {
    this.bumpSessionRevision(id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.renameSession(id, title)
      const sessions = await this.listSessions()
      if (!sessions || navigation !== this.navigationSeq) return
      this.set({ sessions, session: id === this.currentId ? view : this.state.session })
    } catch (err) {
      this.notify('error', `重命名失败：${(err as Error).message}`)
    }
  }

  async cloneSession(id: string): Promise<void> {
    try {
      const view = await window.metis.cloneSession(id)
      await this.refreshSessions()
      await this.selectSession(view.id)
      this.notify('info', '已克隆为独立会话，可并行比较两种方案。')
    } catch (err) {
      this.notify('error', `克隆会话失败：${cleanIpcError(err)}`)
    }
  }

  async fork(messageId: string): Promise<void> {
    const id = this.currentId
    if (!id) return
    this.bumpSessionRevision(id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.forkSession(id, messageId)
      if (navigation !== this.navigationSeq || this.currentId !== id) return
      this.set({ session: view })
      this.notify('info', '已切换到该消息处分叉，下一条消息会创建新分支。')
    } catch (err) {
      this.notify('error', `分叉失败：${(err as Error).message}`)
    }
  }

  async setLabel(messageId: string, label?: string): Promise<void> {
    const id = this.currentId
    if (!id || isDraftId(id)) return
    try {
      const view = await window.metis.setSessionLabel(id, messageId, label)
      if (this.currentId === id) this.set({ session: view })
    } catch (err) {
      this.notify('error', `标签保存失败：${cleanIpcError(err)}`)
    }
  }

  async mcpStatus(reload = false): Promise<import('@shared/types').McpServerStatus[]> {
    const id = this.currentId
    if (!id || isDraftId(id)) return []
    try {
      return reload ? await window.metis.reloadMcp(id) : await window.metis.mcpStatus(id)
    } catch (err) {
      this.notify('error', `MCP 状态读取失败：${cleanIpcError(err)}`)
      return []
    }
  }

  /** 等待某个 MCP server 的 OAuth 授权会话完成（显式用户动作），成功后刷新状态 */
  async authorizeMcp(name: string): Promise<boolean> {
    const id = this.currentId
    if (!id || isDraftId(id)) return false
    try {
      return await window.metis.authorizeMcp(id, name)
    } catch (err) {
      this.notify('error', `MCP 授权失败：${cleanIpcError(err)}`)
      return false
    }
  }

  async setProjectApproval(id: string, mode: ProjectApprovalMode): Promise<void> {
    if (!id || isDraftId(id)) return
    try {
      await window.metis.setProjectApproval(id, mode)
      const label = mode === 'manual' ? '手动审批' : mode === 'auto' ? '自动审批' : '完全访问'
      this.notify('info', `当前项目审批模式：${label}（对后续工具调用生效）。`)
    } catch (err) {
      // 用户在原生确认框里点取消是正常结果，不该显示成「设置审批模式失败」
      if (((err as Error)?.message ?? '').includes(APPROVAL_CANCEL_MESSAGE)) {
        this.notify('info', '已取消切换审批模式')
        return
      }
      this.notify('error', `设置审批模式失败：${cleanIpcError(err)}`)
    }
  }

  /** 查询当前项目绑定的审批模式与项目资源情况（未保存过时为默认值）。 */
  async approvalState(
    id: string
  ): Promise<
    | { hasDir: false }
    | {
        hasDir: true
        cwd: string
        mode: ProjectApprovalMode
        hasResources: boolean
        confirmed: boolean
      }
  > {
    return window.metis.projectApprovalState(id)
  }

  /** 把当前会话的 follow-up 队列取回编辑器。 */
  async takeQueue(): Promise<string[]> {
    const id = this.currentId
    if (!id) return []
    try {
      const items = await window.metis.takeQueue(id)
      this.set({ queue: { ...this.state.queue, [id]: [] } })
      return items.map((item) => item.text)
    } catch (err) {
      this.notify('error', `取回队列失败：${cleanIpcError(err)}`)
      return []
    }
  }

  async switchBranch(entryId: string, direction: -1 | 1): Promise<void> {
    const id = this.currentId
    if (!id) return
    this.bumpSessionRevision(id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.switchBranch(id, entryId, direction)
      if (navigation !== this.navigationSeq || this.currentId !== id) return
      this.set({ session: view })
    } catch (err) {
      this.notify('error', `切换分支失败：${(err as Error).message}`)
    }
  }

  /** 绑定当前会话使用的提供商与模型，只影响这个会话之后的请求 */
  async setSessionModel(profileId: string, model: string): Promise<boolean> {
    const session = this.state.session
    if (session && isDraftId(session.id)) {
      // 草稿阶段先记在内存里，创建会话时一并写进 meta
      this.set({ session: { ...session, profileId, model } })
      return true
    }
    const id = this.currentId
    if (!id) return false
    this.bumpSessionRevision(id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.setSessionModel(id, profileId, model)
      if (navigation !== this.navigationSeq || this.currentId !== id) return false
      this.set({ session: view })
      return true
    } catch (err) {
      this.notify('error', `切换模型失败：${(err as Error).message}`)
      return false
    }
  }

  /** 切换当前会话的思考强度；只影响这个会话之后的请求 */
  async setSessionThinking(thinking: ThinkingEffort | undefined): Promise<void> {
    const session = this.state.session
    if (!session) return
    if (isDraftId(session.id)) {
      this.set({ session: { ...session, thinking } })
      return
    }
    this.bumpSessionRevision(session.id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.setSessionThinking(session.id, thinking ?? null)
      if (navigation !== this.navigationSeq || this.currentId !== session.id) return
      this.set({ session: view })
    } catch (err) {
      this.notify('error', `切换思考强度失败：${(err as Error).message}`)
    }
  }


  /** 拉取某家提供商的模型列表，结果同时写进内存缓存 */
  async loadModels(profile: PublicProfile): Promise<ModelListResult> {
    const request = (this.modelSeq.get(profile.id) ?? 0) + 1
    this.modelSeq.set(profile.id, request)
    const res = await window.metis.fetchModels({
      profileId: profile.id,
      protocol: profile.protocol,
      baseUrl: profile.baseUrl
    })
    if (res.ok && this.modelSeq.get(profile.id) === request) {
      this.set({ modelCache: { ...this.state.modelCache, [profile.id]: res.models } })
    }
    return res
  }

  /* ---------------- 对话 ---------------- */

  /**
   * 发送消息；files 是渲染层持有的附件字节（选择框 / 粘贴 / 拖拽），
   * 真正的暂存放在这里：草稿会话先落盘拿到真实 id，附件才进对的目录。
   */
  async send(
    sessionId: string,
    text: string,
    files?: PickedFile[],
    mode: 'steer' | 'followUp' = 'steer'
  ): Promise<SendOutcome | null> {
    const trimmed = text.trim()
    if (!trimmed && !files?.length) return null

    let session = this.state.session
    // @ 文件读取发生在提交之前；切换会话后不得把旧输入发给当前会话。
    if (session?.id !== sessionId) {
      this.notify('warn', '会话已切换，消息保留在原会话草稿中，请切回后重试。')
      return { ok: false, sessionId }
    }
    if (!session) return null
    if (this.sendingIds.has(session.id)) {
      // 静默丢弃会让用户以为消息已发出，至少提示一次
      this.notify('warn', '上一条消息仍在发送中，请稍候再试')
      return null
    }

    const locks = new Set<string>([session.id])
    const navigation = this.navigationSeq
    locks.forEach((id) => this.sendingIds.add(id))
    let createdFromDraft = false
    let attachments: Attachment[] | undefined
    try {
      // 草稿：先把会话落盘，再发消息；这样事件里的 sessionId 才是真的
      if (isDraftId(session.id)) {
        const view = await window.metis.newSession(session.cwd, {
          profileId: session.profileId,
          model: session.model,
          thinking: session.thinking,
          projectId: session.projectId
        })
        session = view
        createdFromDraft = true
        this.draftSendSessionId = view.id
        this.sendingIds.add(view.id)
        locks.add(view.id)
        const draftId = this.state.session?.id
        // 面板状态跟着草稿 id 换成真实会话 id：发一条消息不该把刚打开的面板收起来
        if (this.navigationSeq === navigation && draftId && isDraftId(draftId)) {
          this.set({ session: view, ...this.renamePanelSession(draftId, view.id) })
        }
      }

      if (files?.length) {
        // 任一附件暂存失败就整条不发，并回滚本次已写入的文件。
        attachments = []
        try {
          for (const f of files) {
            attachments.push(await window.metis.stageAttachment(session.id, f.name, f.mime, f.bytes))
          }
        } catch (err) {
          const staged = attachments.map((a) => a.id)
          if (staged.length) {
            await window.metis.discardAttachments(session.id, staged).catch(() => undefined)
          }
          throw err
        }
      }
      // chat:send 失败时消息可能已经落盘，不能在这里删除附件，否则会留下悬空引用。
      // clientId 幂等：同一次用户动作的 IPC 重发不会造成重复消息
      const outcome = await window.metis.send(session.id, trimmed, attachments, mode, {
        clientId: `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      })
      if (outcome.type === 'declined') {
        this.notify('warn', '消息未提交：会话状态已变化（当前任务已不是发送时的那个），请重试')
        return { ok: false, sessionId: session.id }
      }
      return { ok: true, sessionId: session.id }
    } catch (err) {
      this.notify('error', `${isDraftId(session.id) ? '创建会话' : '发送'}失败：${(err as Error).message}`)
      return { ok: false, sessionId: session.id }
    } finally {
      locks.forEach((id) => this.sendingIds.delete(id))
      // 发送已结束（成功或失败），"草稿落盘的会话"标记使命完成；留着只会造成陈旧匹配
      this.draftSendSessionId = null
      // 标题由首条消息生成，落盘后再刷新列表，侧栏才不会停在"新会话"
      if (createdFromDraft) {
        try {
          const sessions = await this.listSessions()
          if (sessions) this.set({ sessions })
          // 选择新目录的会话会在创建时自动生成项目，补一次项目列表。
          void this.refreshProjects()
        } catch {
          /* 列表刷新失败不影响当前会话 */
        }
      }
    }
  }

  async abort(): Promise<void> {
    const id = this.currentId
    if (!id) return
    try {
      await window.metis.abort(id)
    } catch (err) {
      this.notify('error', `停止失败：${(err as Error).message}`)
    }
  }

  /** 重试上一步：主进程把 leaf 回退一格再重新生成，不新增 user 消息 */
  async retryStep(): Promise<void> {
    const id = this.currentId
    if (!id) return
    this.bumpSessionRevision(id)
    try {
      const view = await window.metis.retryStep(id)
      if (this.state.session?.id === id) this.set({ session: view })
    } catch (err) {
      this.notify('error', `重试失败：${cleanIpcError(err)}`)
    }
  }

  /* ---------------- 配置 ---------------- */

  async saveConfig(patch: ConfigPatch): Promise<boolean> {
    try {
      const config = await window.metis.saveConfig(patch)
      const sessions = await this.listSessions()
      if (!sessions) return false
      this.set({ config, sessions, settingsOpen: false })
      return true
    } catch (err) {
      this.notify('error', `保存配置失败：${(err as Error).message}`)
      return false
    }
  }

  /* ---------------- 插件 ---------------- */

  async loadPlugins(): Promise<void> {
    try {
      this.set({ plugins: await window.metis.listPlugins() })
    } catch (err) {
      this.notify('error', `读取插件失败：${(err as Error).message}`)
    }
  }

  async installPlugin(mode: 'file' | 'dir'): Promise<void> {
    try {
      const list = await window.metis.installPlugin(mode)
      if (!list) return // 用户取消
      this.set({ plugins: list })
      // 安装只落盘：主进程不会加载未启用的插件，提示必须引导到列表里启用
      this.notify('info', '插件已安装并停用，请在设置 → 插件列表中启用。')
    } catch (err) {
      this.notify('error', `安装插件失败：${(err as Error).message}`)
    }
  }

  /** 从 GitHub 在线安装；返回错误信息（成功返回 null）方便界面就地展示 */
  async installPluginFromGitHub(url: string): Promise<string | null> {
    try {
      const res = await window.metis.installPluginFromGitHub(url)
      if (!res.ok) {
        const msg = res.error ?? '安装失败'
        this.notify('error', msg)
        return msg
      }
      this.set({ plugins: res.plugins ?? [] })
      this.notify('info', '插件已从 GitHub 安装')
      return null
    } catch (err) {
      const msg = (err as Error).message
      this.notify('error', `安装失败：${msg}`)
      return msg
    }
  }

  async togglePlugin(id: string, enabled: boolean): Promise<void> {
    try {
      this.set({ plugins: await window.metis.togglePlugin(id, enabled) })
    } catch (err) {
      this.notify('error', `切换插件状态失败：${(err as Error).message}`)
    }
  }

  async removePlugin(id: string): Promise<void> {
    try {
      this.set({ plugins: await window.metis.removePlugin(id) })
      this.notify('info', '插件已卸载')
    } catch (err) {
      this.notify('error', `卸载插件失败：${(err as Error).message}`)
    }
  }

  async reloadPlugins(): Promise<void> {
    try {
      this.set({ plugins: await window.metis.reloadPlugins() })
      this.notify('info', '已重新加载插件')
    } catch (err) {
      this.notify('error', `重新加载失败：${(err as Error).message}`)
    }
  }

  async openPluginsDir(): Promise<void> {
    try {
      const dir = await window.metis.openPluginsDir()
      this.notify('info', `插件目录：${dir}`)
    } catch (err) {
      this.notify('error', `打开插件目录失败：${(err as Error).message}`)
    }
  }

  async openLogs(): Promise<void> {
    try {
      const dir = await window.metis.openLogs()
      this.notify('info', `已打开日志目录：${dir}`)
    } catch (err) {
      this.notify('error', `打开日志失败：${(err as Error).message}`)
    }
  }

  /** 打开（必要时创建模板）SOUL.md 人格文件 */
  async editSoul(): Promise<void> {
    try {
      const file = await window.metis.editSoul()
      this.notify('info', `已打开人格文件：${file}`)
    } catch (err) {
      this.notify('error', `打开人格文件失败：${(err as Error).message}`)
    }
  }

  openSettings(): void {
    this.set({ settingsOpen: true })
  }

  closeSettings(): void {
    this.set({ settingsOpen: false })
  }

  /** 保证某个会话有面板标签页状态：首次打开面板、或重启后恢复「展开」时补一个「新标签页」 */
  ensurePanelTabs(sessionId: string): void {
    if (this.state.panelTabsBySession[sessionId]) return
    const tab: PanelTab = { id: nextPanelTabId(), view: 'menu', createdAt: Date.now() }
    this.set({
      panelTabsBySession: { ...this.state.panelTabsBySession, [sessionId]: { tabs: [tab], activeId: tab.id } }
    })
  }

  /** 更新某个会话的面板标签页；激活标签被删掉时自动落到第一个标签 */
  updatePanelTabs(sessionId: string, fn: (prev: PanelTabsState) => PanelTabsState): void {
    const prev = this.state.panelTabsBySession[sessionId]
    if (!prev) return
    const next = fn(prev)
    if (next === prev) return
    const activeId = next.tabs.some((tab) => tab.id === next.activeId) ? next.activeId : next.tabs[0]?.id ?? ''
    this.set({
      panelTabsBySession: {
        ...this.state.panelTabsBySession,
        [sessionId]: activeId === next.activeId ? next : { ...next, activeId }
      }
    })
  }

  /** 持久化「每会话面板展开状态」；草稿 id 是内存里的临时键，落盘后会撞上重启后的同号新草稿 */
  private persistPanelOpen(map: Record<string, boolean>): void {
    const persisted: Record<string, boolean> = {}
    for (const [id, open] of Object.entries(map)) if (!isDraftId(id)) persisted[id] = open
    localStorage.setItem(PANEL_OPEN_KEY, JSON.stringify(persisted))
  }

  /** 只改某个会话的面板展开状态（不影响其它会话） */
  private setPanelOpen(sessionId: string, open: boolean): void {
    const map = { ...this.state.panelOpenBySession, [sessionId]: open }
    this.persistPanelOpen(map)
    if (open) this.ensurePanelTabs(sessionId)
    /* 面板收起时同步退出完整视图，避免下次打开直接接管聊天区 */
    this.set(open ? { panelOpenBySession: map } : { panelOpenBySession: map, panelFull: false })
  }

  togglePanel(): void {
    const session = this.state.session
    if (!session) return
    this.setPanelOpen(session.id, !this.state.panelOpenBySession[session.id])
  }

  /**
   * 草稿落盘后把面板状态从草稿 id 挪到真实会话 id：
   * 否则发第一条消息时会话 id 一变，刚打开的面板与标签页就跟着丢了。
   */
  private renamePanelSession(from: string, to: string): Partial<State> {
    const open = this.state.panelOpenBySession[from]
    const tabs = this.state.panelTabsBySession[from]
    if (open === undefined && !tabs) return {}
    const panelOpenBySession = { ...this.state.panelOpenBySession }
    const panelTabsBySession = { ...this.state.panelTabsBySession }
    if (open !== undefined) {
      panelOpenBySession[to] = open
      delete panelOpenBySession[from]
    }
    if (tabs) {
      panelTabsBySession[to] = tabs
      delete panelTabsBySession[from]
    }
    this.persistPanelOpen(panelOpenBySession)
    return { panelOpenBySession, panelTabsBySession }
  }

  /**
   * 在面板里定位并预览一个产物：工具卡片上的「预览」入口与自动展开共用。
   * auto 模式对「同一个文件连续被写」去重，避免每一步都抢焦点。
   */
  requestPreview(rel: string, opts: { auto?: boolean } = {}): void {
    const session = this.state.session
    if (!session || isDraftId(session.id)) return
    if (opts.auto) {
      const last = this.lastAutoPreview
      this.lastAutoPreview = { sessionId: session.id, rel }
      if (last && last.sessionId === session.id && last.rel === rel && this.state.panelOpenBySession[session.id]) return
    }
    this.ensurePanelTabs(session.id)
    const panelOpenBySession = { ...this.state.panelOpenBySession, [session.id]: true }
    this.persistPanelOpen(panelOpenBySession)
    this.set({
      panelOpenBySession,
      panelFull: false,
      previewTarget: { sessionId: session.id, rel, nonce: ++this.previewSeq }
    })
  }

  /** 回答 ask 工具的结构化提问（choice=-1 表示自行输入） */
  async answerAsk(sessionId: string, callId: string, choice: number, text: string): Promise<void> {
    try {
      await window.metis.answerAsk(callId, choice, text)
      // false 表示该提问已经结束；同样移除它，但不影响刚到达的其他提问。
      this.closeAsk(sessionId, callId)
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  private closeAsk(sessionId: string, callId: string): void {
    this.set({ askQueue: this.state.askQueue.filter((ask) => ask.sessionId !== sessionId || ask.callId !== callId) })
  }

  /** 回答 MCP elicitation 一次性表单（decline = 拒绝填写整个表单） */
  async answerElicit(callId: string, action: 'accept' | 'decline', content?: Record<string, string>): Promise<void> {
    try {
      await window.metis.answerMcpElicit(callId, action, content)
      this.set({ elicitQueue: this.state.elicitQueue.filter((item) => item.callId !== callId) })
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  togglePanelFull(): void {
    this.set({ panelFull: !this.state.panelFull })
  }

  /* ---------------- 工作空间面板 ---------------- */

  /** 在系统文件管理器中打开工作目录（文件树视图里的辅助入口） */
  async openWorkspace(id: string): Promise<void> {
    if (isDraftId(id)) return
    try {
      await window.metis.openWorkspace(id)
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  /** 目录树单层列表（懒加载） */
  async fetchDir(id: string, rel: string): Promise<DirEntry[]> {
    if (isDraftId(id)) return []
    return window.metis.fsList(id, rel)
  }

  /** @ 引用：搜工作目录文件名（草稿会话没有目录，返回空） */
  async searchFiles(id: string, query: string): Promise<string[]> {
    if (isDraftId(id)) return []
    try {
      return await window.metis.fsSearch(id, query)
    } catch {
      return []
    }
  }

  /** @ 引用：读工作目录内文本文件（返回 null = 不存在/二进制/超限，调用方跳过） */
  async readFile(id: string, rel: string): Promise<{ name: string; text: string } | null> {
    if (isDraftId(id)) return null
    try {
      return await window.metis.fsRead(id, rel)
    } catch {
      return null
    }
  }

  /** HTML 文件预览地址（本地回环静态服务器）；失败返回 null，调用方回退源码文本 */
  async previewUrl(id: string, rel: string): Promise<string | null> {
    if (isDraftId(id)) return null
    try {
      return await window.metis.previewUrl(id, rel)
    } catch {
      return null
    }
  }

  /** 上下文压缩：成功返回新视图；失败抛错由调用方提示 */
  async compactSession(id: string): Promise<void> {
    if (isDraftId(id)) throw new Error('草稿会话不能压缩')
    await window.metis.compactSession(id)
  }

  /** 轨迹数据（面板内检查器） */
  async trajectoryData(id: string): Promise<Trajectory> {
    if (isDraftId(id)) throw new Error('草稿会话还没有轨迹')
    return window.metis.trajectoryData(id)
  }

  /** 内嵌终端：spawn（幂等，返回历史缓冲）；kind 指定 shell，默认平台自动 */
  async spawnTerm(id: string, kind?: TermShellKind): Promise<string> {
    if (isDraftId(id)) return ''
    return window.metis.termSpawn(id, kind)
  }

  writeTerm(id: string, line: string): Promise<void> {
    return window.metis.termWrite(id, line)
  }

  fetchTermData(id: string): Promise<string> {
    return window.metis.termData(id)
  }

  async killTerm(id: string): Promise<void> {
    try {
      await window.metis.termKill(id)
    } catch (err) {
      this.notify('error', `关闭终端失败：${cleanIpcError(err)}`)
    }
  }

  async fetchChanges(id: string): Promise<ChangeList> {
    if (isDraftId(id)) return { supported: false, files: [] }
    return window.metis.fetchChanges(id)
  }

  fetchDiff(id: string, file: string): Promise<string> {
    if (isDraftId(id)) return Promise.resolve('')
    return window.metis.fetchDiff(id, file)
  }

  async openWorkspaceFile(id: string, file: string): Promise<void> {
    if (isDraftId(id)) return
    try {
      await window.metis.openWorkspaceFile(id, file)
    } catch (err) {
      this.notify('error', cleanIpcError(err))
    }
  }

  /* ---------------- 事件 ---------------- */

  private appendMessage(sessionId: string, message: Message): void {
    const s = this.state
    if (s.session?.id !== sessionId) return
    this.bumpSessionRevision(sessionId)
    this.set({ session: { ...s.session, messages: [...s.session.messages, message] } })
  }

  private queueLiveDelta(sessionId: string, messageId: string, text: string, thinking: string): void {
    const previous = this.pendingLive.get(sessionId)
    const pending = previous?.messageId === messageId ? previous : { messageId, text: '', thinking: '' }
    pending.text += text
    pending.thinking += thinking
    this.pendingLive.set(sessionId, pending)
    if (this.liveFrame !== null) return
    this.liveFrame = requestAnimationFrame(() => this.flushLive())
  }

  private flushLive(): void {
    if (this.liveFrame !== null) cancelAnimationFrame(this.liveFrame)
    this.liveFrame = null
    if (!this.pendingLive.size) return
    let live = this.state.live
    for (const [sessionId, pending] of this.pendingLive) {
      const current = live[sessionId]
      if (!current || current.messageId !== pending.messageId) continue
      live = {
        ...live,
        [sessionId]: {
          ...current,
          text: current.text + pending.text,
          thinking: (current.thinking + pending.thinking).slice(-200)
        }
      }
    }
    this.pendingLive.clear()
    this.set({ live })
  }

  private onEvent(e: AgentEvent): void {
    if (['assistant_start', 'tool_start', 'tool_end', 'assistant_end', 'run_end'].includes(e.type)) this.flushLive()
    const s = this.state

    switch (e.type) {
      case 'message_added': {
        this.appendMessage(e.sessionId, e.message)
        // 排队消息被注入成正式消息后出队：按文本匹配，而不是"任意 user 消息就 slice(1)"。
        // 主进程每次真正取用排队项都会先 follow_up_started（runner.ts）再紧跟着
        // message_added 同文本消息（steer 注入同理），所以这里按内容出队既精确又能让
        // 重复文本逐条对齐；同时 follow_up_started 不单独出队，避免同文本被减两次。
        // 匹配不上（如空文本 + 附件、placeholder 文本）就保留 chip，直到 takeQueue。
        if (e.message.role === 'user') {
          const next = dequeueByText(s.queue[e.sessionId], e.message.text)
          if (next) this.set({ queue: { ...s.queue, [e.sessionId]: next } })
        }
        this.refreshSessions()
        break
      }
      case 'run_start': {
        if (!s.runningIds.includes(e.sessionId)) this.set({ runningIds: [...s.runningIds, e.sessionId] })
        break
      }
      case 'assistant_start': {
        this.set({
          live: {
            ...s.live,
            [e.sessionId]: { messageId: e.messageId, text: '', thinking: '', tools: [], subTools: [] }
          }
        })
        break
      }
      case 'thinking_delta': {
        const live = s.live[e.sessionId]
        if (!live || live.messageId !== e.messageId) break
        this.queueLiveDelta(e.sessionId, e.messageId, '', e.delta)
        break
      }
      case 'text_delta': {
        const live = s.live[e.sessionId]
        if (!live || live.messageId !== e.messageId) break
        this.queueLiveDelta(e.sessionId, e.messageId, e.delta, '')
        break
      }
      case 'tool_start': {
        const live = s.live[e.sessionId]
        if (!live) break
        // task 带上子任务标签，运行中提示才可读（"task · 搜索测试失败"而不是裸的 "task"）
        const label = e.name === 'task' && typeof e.input?.label === 'string' ? e.input.label : undefined
        this.set({
          live: {
            ...s.live,
            [e.sessionId]: { ...live, tools: [...live.tools, { callId: e.callId, name: e.name, label }] }
          }
        })
        break
      }
      case 'tool_update': {
        const live = s.live[e.sessionId]
        if (!live) break
        this.set({
          live: {
            ...s.live,
            [e.sessionId]: {
              ...live,
              tools: live.tools.map((tool) =>
                tool.callId === e.callId ? { ...tool, progress: e.text.slice(0, 160) } : tool
              )
            }
          }
        })
        break
      }
      case 'tool_end': {
        const live = s.live[e.sessionId]
        this.appendMessage(e.sessionId, e.message)
        if (live) {
          const tools = live.tools.filter((tool) => tool.callId !== e.message.toolCallId)
          const nextLive = { ...s.live }
          // 这一轮的工具都结束了、也没有流式文本：撤掉实时气泡，避免下一步开始前闪一个空气泡
          if (!tools.length && !live.text && !live.thinking) delete nextLive[e.sessionId]
          else {
            nextLive[e.sessionId] = {
              ...live,
              tools,
              subTools: live.subTools.filter((st) => tools.some((tool) => tool.callId === st.taskCallId))
            }
          }
          this.set({ live: nextLive })
        }
        break
      }
      case 'assistant_end': {
        const live = s.live[e.sessionId]
        // 模型发起了工具调用：实时气泡留着显示工具行与进度。
        // runner 是先落盘助手消息（assistant_end）、再逐个执行工具（tool_start）的，这里不能清状态。
        if (e.message.blocks.some((b) => b.type === 'tool_use')) {
          this.appendMessage(e.sessionId, e.message)
          this.set({
            live: {
              ...s.live,
              [e.sessionId]: { messageId: e.message.id, text: '', thinking: '', tools: live?.tools ?? [], subTools: live?.subTools ?? [] }
            }
          })
          break
        }
        const nextLive = { ...s.live }
        delete nextLive[e.sessionId]
        this.appendMessage(e.sessionId, e.message)
        this.set({ live: nextLive })
        break
      }
      case 'steering_queued': {
        const q = s.queue[e.sessionId] ?? []
        this.set({ queue: { ...s.queue, [e.sessionId]: [...q, e.text] } })
        break
      }
      /**
       * 子智能体的工具活动（不落盘）：运行中的 task 卡片下面实时显示它正在做什么，
       * 否则长任务只有一个 spinner，观感等同于卡死。
       */
      case 'subagent_tool': {
        const live = s.live[e.sessionId]
        if (!live) break
        const others = live.subTools.filter((t) => t.callId !== e.callId)
        const subTools =
          e.phase === 'start'
            ? [...others, { callId: e.callId, taskCallId: e.taskCallId, label: e.label, name: e.name }]
            : others
        this.set({ live: { ...s.live, [e.sessionId]: { ...live, subTools } } })
        break
      }
      case 'session_cwd': {
        if (s.session?.id === e.sessionId) {
          this.bumpSessionRevision(e.sessionId)
          this.set({ session: { ...s.session, cwd: e.cwd } })
        }
        break
      }
      case 'project_confirmed': {
        this.set({ approvalRevision: s.approvalRevision + 1 })
        break
      }
      case 'notice': {
        this.notify(e.level, e.text)
        break
      }
      case 'ask_question': {
        if (!s.askQueue.some((ask) => ask.sessionId === e.sessionId && ask.callId === e.callId)) {
          this.set({ askQueue: [...s.askQueue, { sessionId: e.sessionId, callId: e.callId, question: e.question, options: e.options }] })
        }
        break
      }
      case 'ask_closed': {
        this.closeAsk(e.sessionId, e.callId)
        break
      }
      case 'mcp_elicit': {
        if (!s.elicitQueue.some((item) => item.callId === e.callId)) {
          this.set({
            elicitQueue: [
              ...s.elicitQueue,
              { sessionId: e.sessionId, callId: e.callId, server: e.server, message: e.message, fields: e.fields }
            ]
          })
        }
        break
      }
      case 'mcp_elicit_closed': {
        this.set({ elicitQueue: s.elicitQueue.filter((item) => item.callId !== e.callId) })
        break
      }
      case 'run_end': {
        const nextLive = { ...s.live }
        delete nextLive[e.sessionId]
        // 不清空 queue：主进程仍保留 follow-up（可经 chat:take-queue 取回），
        // 渲染层清掉 chip 会和主进程状态漂移；出队由 message_added 驱动，取回走 takeQueue。
        this.set({
          live: nextLive,
          runningIds: s.runningIds.filter((id) => id !== e.sessionId),
          askQueue: s.askQueue.filter((ask) => ask.sessionId !== e.sessionId),
          elicitQueue: s.elicitQueue.filter((item) => item.sessionId !== e.sessionId)
        })
        if (e.sessionId === s.session?.id) void this.reloadSession(e.sessionId)
        this.refreshSessions()
        break
      }
      case 'session_compacted': {
        // 压缩完成：当前分支已切到摘要根，直接替换视图（本地没有可依赖的增量事件）
        if (e.sessionId === s.session?.id) void this.reloadSession(e.sessionId, true)
        this.refreshSessions()
        break
      }
      case 'artifact_ready': {
        // 内核只报「写了可预览的文件」；是否抢焦点由用户偏好决定：
        // auto 只响应模型显式标记的产物（present），其余交给工具卡片上的入口。
        if (s.config.previewAutoOpen !== 'auto' || !e.present) break
        if (s.session?.id !== e.sessionId) break
        this.requestPreview(e.path, { auto: true })
        break
      }
    }
  }

  private async reloadSession(id: string, force = false): Promise<void> {
    const revision = this.rev(id)
    const navigation = this.navigationSeq
    try {
      const view = await window.metis.loadSession(id)
      const cur = this.state.session
      if (cur?.id !== id || navigation !== this.navigationSeq) return
      // 异步快照只有在该会话期间没有任何本地修改时才能落地；
      // 仅比较消息数无法识别同长度分支、模型、思考强度与标题变化。
      if (!force && this.rev(id) !== revision) return
      this.set({ session: view })
    } catch {
      /* 会话可能已被删除 */
    }
  }

  private async listSessions(): Promise<SessionSummary[] | null> {
    const request = ++this.sessionsSeq
    const sessions = await window.metis.listSessions()
    return request === this.sessionsSeq ? sessions : null
  }

  /** 列表刷新做 300ms 合并：一次运行会产生大量 message_added，不必每条都拉全量列表 */
  private refreshTimer: ReturnType<typeof setTimeout> | null = null

  private refreshSessions(): void {
    if (this.refreshTimer) return
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      this.listSessions()
        .then((sessions) => {
          if (!sessions) return
          this.set({ sessions })
          const known = new Set(this.state.projects.map((project) => project.id))
          if (sessions.some((session) => session.projectId && !known.has(session.projectId))) {
            void this.refreshProjects()
          }
        })
        .catch(() => {
          /* 忽略 */
        })
    }, 300)
  }

  private onMenuAction(action: string): void {
    switch (action) {
      case 'new-project':
        void this.createProject()
        break
      case 'new-session':
        if (this.state.session?.projectId) this.startProjectSession(this.state.session.projectId)
        else void this.createProject()
        break
      case 'new-session-pick':
        void this.createProject()
        break
      case 'change-cwd':
        void this.changeCwd()
        break
      case 'settings':
        this.openSettings()
        break
      case 'open-logs':
        void this.openLogs()
        break
      case 'about':
        this.notify(
          'info',
          `Metis ${this.state.app?.appVersion ?? ''} · 数据目录 ${this.state.app?.dataDir ?? ''}`
        )
        break
    }
  }

  notify(level: Notice['level'], text: string): void {
    const id = `n${++noticeSeq}`
    this.set({ notices: [...this.state.notices, { id, level, text }] })
    const ttl = level === 'error' ? 9000 : 4500
    setTimeout(() => this.dismiss(id), ttl)
  }

  dismiss(id: string): void {
    this.set({ notices: this.state.notices.filter((n) => n.id !== id) })
  }
}

export const store = new Store()

export function useApp(): State {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

/**
 * 按切片订阅：selector 结果不变（Object.is）就不触发本组件重渲染。
 * 流式输出时每个 delta 都会更新整份 state，只关心 sessions / runningIds
 * 这类切片的组件（侧栏、状态栏、顶栏 chip）用这个 hook 避免跟着每条 delta 重渲染。
 */
export function useSlice<T>(selector: (s: State) => T): T {
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  /**
   * 缓存必须同时匹配「状态」与「selector」：按 session.id 取切片的 selector 会随 props 变，
   * 只看状态会把上一个会话的切片当成新会话的（组件重渲染前 React 也可能用旧 selector 查一次）。
   */
  const cache = useRef<{ state: State; selector: (s: State) => T; value: T } | null>(null)
  const getSnapshot = useCallback((): T => {
    const state = store.getSnapshot()
    const current = selectorRef.current
    const last = cache.current
    if (last && last.state === state && last.selector === current) return last.value
    const value = current(state)
    if (last && Object.is(last.value, value)) {
      cache.current = { state, selector: current, value: last.value }
      return last.value
    }
    cache.current = { state, selector: current, value }
    return value
  }, [])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

/** 当前生效的提供商档案（全局默认） */
export function activeProfileOf(state: Pick<State, 'config'>): PublicProfile | undefined {
  const { profiles, activeProfileId } = state.config
  return profiles.find((p) => p.id === activeProfileId) ?? profiles[0]
}

/** 当前会话实际使用的提供商：会话绑定优先，否则回落全局默认 */
export function sessionProfileOf(state: Pick<State, 'config' | 'session'>): PublicProfile | undefined {
  const bound = state.session?.profileId
  if (bound) {
    const hit = state.config.profiles.find((p) => p.id === bound)
    if (hit) return hit
  }
  return activeProfileOf(state)
}

/** 当前会话实际使用的模型名 */
export function sessionThinkingOf(state: Pick<State, 'session' | 'config'>): ThinkingEffort {
  return state.session?.thinking ?? state.config.thinking ?? 'high'
}

export function sessionModelOf(state: Pick<State, 'session' | 'config'>): string {
  return state.session?.model?.trim() || state.config.model
}

/** 某家提供商可选的模型：优先本次运行新拉的，其次配置缓存 */
export function modelsOf(state: Pick<State, 'modelCache'>, profile?: PublicProfile): ModelOption[] {
  if (!profile) return []
  return state.modelCache[profile.id] ?? profile.models
}

/**
 * 当前会话模型的上下文窗口（tokens）：接口返回的优先，其次内置兜底表。
 * 与 runner 取 maxOutput、modelSupportsImagesOf 取 inputs 的顺序保持一致——
 * 只查内置表会让「接口说 1M、表里写 128K」的模型被算成严重超限（假 100%）。
 */
export function contextWindowOf(state: Pick<State, 'config' | 'session' | 'modelCache'>): number | undefined {
  const model = sessionModelOf(state)
  if (!model) return undefined
  const cached = modelsOf(state, sessionProfileOf(state)).find((m) => m.id === model)
  return resolveContextWindow(model, cached)
}

export function isRunning(state: Pick<State, 'runningIds' | 'session'>): boolean {
  const id = state.session?.id
  return Boolean(id && state.runningIds.includes(id))
}

/**
 * 当前模型是否支持图片输入。模型参数未知（没拉过接口、内置表也没有）时
 * 宁可放行——图片发出去服务端报错也看得见；只有明确不支持时才拦。
 */
export function modelSupportsImagesOf(state: Pick<State, 'config' | 'session' | 'modelCache'>): boolean {
  const profile = sessionProfileOf(state)
  const model = sessionModelOf(state)
  const cached = profile ? (state.modelCache[profile.id] ?? profile.models).find((m) => m.id === model) : undefined
  const inputs = cached?.inputs ?? lookupModel(model)?.inputs
  return !inputs || inputs.includes('image')
}

/** 产物列表里的一项 */
export interface Artifact {
  path: string
  kind: 'write' | 'edit'
  ts: number
}

/**
 * 本会话产出过的文件：从 write / edit 工具记录推导，
 * 同一文件取最近一次操作，最新的排前面。
 */
export function artifactsOf(session: Pick<SessionView, 'messages'>): Artifact[] {
  const byPath = new Map<string, Artifact>()
  for (const m of session.messages) {
    if (m.role !== 'tool' || m.isError) continue
    const meta = (m as ToolMessage).meta
    if (!meta || (meta.kind !== 'write' && meta.kind !== 'edit')) continue
    byPath.set(meta.path, { path: meta.path, kind: meta.kind, ts: (m as ToolMessage).ts })
  }
  return [...byPath.values()].sort((a, b) => b.ts - a.ts)
}

export type { AssistantMessage, ToolMessage, SessionSummary }
