/**
 * 主进程 / 渲染进程共享的领域类型。
 * 这里只描述"代理"本身的概念，不夹带任何 UI 或 Electron 细节。
 */

/** 协议族：openai / anthropic 为 chat/completions 与 messages 两套 SSE；
 *  responses 是 OpenAI Responses API（ChatGPT 登录后的 codex 后端走这一套） */
export type Protocol = 'openai' | 'anthropic' | 'responses'

/** 历史命名保留：消息上记录的 provider 实际就是协议族 */
export type ProviderId = Protocol

export type StopReason = 'stop' | 'toolUse' | 'maxTokens' | 'aborted' | 'error'

export type ShellKind = 'auto' | 'powershell' | 'cmd' | 'bash'

/**
 * 项目级审批模式（每个项目独立保存）：
 * manual = 危险操作逐条确认；auto = 可判定的危险操作直接放行、红线仍确认；
 * full = 不经审批直接执行。
 */
export type ProjectApprovalMode = 'manual' | 'auto' | 'full'

/** MCP server 请求客户端采样时的授权策略 */
export type McpSamplingPolicy = 'ask' | 'always' | 'never'

/**
 * 工具产出可预览文件时的界面反应（纯渲染层偏好，内核只发语义事件）：
 * off = 不提示；prompt = 只在工具卡片上给「预览」入口；auto = 自动展开面板并定位该文件。
 */
export type PreviewAutoOpen = 'off' | 'prompt' | 'auto'

/** 可预览文件的分类（由扩展名决定，与面板预览能力一致） */
export type ArtifactKind = 'md' | 'html' | 'image'

/** MCP elicitation（elicitation/create）表单字段：由 requestedSchema.properties 转换而来 */
export interface McpElicitField {
  name: string
  description?: string
  /** 枚举候选值（来自 enum）；为空表示自由输入 */
  options?: string[]
  required?: boolean
  /** schema 声明的值类型；UI 输入是字符串，回填时按它转换（server 按原类型校验） */
  valueType?: 'string' | 'number' | 'boolean'
}

/** MCP server 在设置页的状态快照 */
export interface McpServerStatus {
  name: string
  tools: string[]
  resources: number
  prompts: number
  transport: 'stdio' | 'http' | 'sse'
  error?: string
  /** OAuth 需要用户授权时给出的浏览器地址 */
  authUrl?: string
}

/**
 * 思考强度：与 GLM-5.x 的 reasoning_effort 一一对应（low / high / max）。
 * 其他协议按各自字段映射，模型不支持时会自动退回不传。
 */
export type ThinkingEffort = 'low' | 'high' | 'max'

export interface Usage {
  input: number
  output: number
  /** 命中缓存的输入 token（0.1x 计价）：OpenAI prompt_tokens_details.cached_tokens / Anthropic cache_read */
  cachedInput?: number
}

/** 助手输出中的内容块：文本或工具调用。 */
export interface TextBlock {
  type: 'text'
  text: string
}

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export type Block = TextBlock | ToolUseBlock

/** 工具结果的附加信息，供 UI 做差异化渲染（diff、退出码等）。 */
/** 子智能体类型：general 通用 / explore 只读调研 / plan 产出实施计划 */
export type SubagentType = 'general' | 'explore' | 'plan'

export type ToolMeta =
  | { kind: 'bash'; exitCode: number | null; durationMs: number; truncated: boolean; timedOut: boolean }
  | {
      kind: 'task'
      /** 子任务的短标签 */
      label: string
      /** 子智能体类型 */
      type: SubagentType
      /** 子智能体实际跑的模型往返步数 */
      steps: number
      durationMs: number
      inputTokens: number
      outputTokens: number
    }
  | { kind: 'read'; path: string; startLine: number; endLine: number; totalLines: number; truncated: boolean }
  | { kind: 'write'; path: string; bytes: number; created: boolean }
  | { kind: 'edit'; path: string; diff: string; additions: number; removals: number }

/**
 * 用户消息携带的附件。
 * 文件字节由渲染层经 IPC 传入，暂存在数据目录 attachments/<sessionId>/ 下，
 * 消息里只存元数据；构造 provider 请求时按需读取（分支回放同样适用）。
 */
export interface Attachment {
  id: string
  name: string
  mime: string
  size: number
  /** image = 作为图片块发给模型；text = 内容内联进文本 */
  kind: 'image' | 'text'
  /** 暂存文件的绝对路径（主进程会校验它必须位于本会话的附件目录内） */
  path: string
}

export interface UserMessage {
  role: 'user'
  id: string
  ts: number
  text: string
  attachments?: Attachment[]
}

export interface AssistantMessage {
  role: 'assistant'
  id: string
  ts: number
  blocks: Block[]
  model: string
  provider: ProviderId
  usage?: Usage
  stopReason: StopReason
  error?: string
}

export interface ToolMessage {
  role: 'tool'
  id: string
  ts: number
  toolCallId: string
  name: string
  /** 原始调用参数，供 UI 展示命令/路径 */
  input?: Record<string, unknown>
  content: string
  isError: boolean
  meta?: ToolMeta
  /** 工具返回的结构化数据，不进入模型上下文 */
  structured?: unknown
}

export type Message = UserMessage | AssistantMessage | ToolMessage

/** 工具声明，直接喂给 provider 的 tools 参数。 */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/* ------------------------------------------------------------------ */
/* 会话                                                                */
/* ------------------------------------------------------------------ */

export interface SessionSummary {
  id: string
  title: string
  cwd: string
  createdAt: number
  updatedAt: number
  messageCount: number
  /** 是否置顶（置顶的排在列表最前） */
  pinned?: boolean
  /** 所属项目；项目以工作目录为边界，一个项目可以有多条会话 */
  projectId?: string
}

/** 项目：绑定一个工作目录，下面可以有多个会话。 */
export interface ProjectInfo {
  id: string
  name: string
  cwd: string
  createdAt: number
  updatedAt: number
  /** 侧栏折叠状态 */
  collapsed?: boolean
}

/** 某条消息在兄弟分支中的位置，用于 UI 的 1/3 切换器。 */
export interface BranchInfo {
  index: number
  count: number
}

export interface SessionView {
  id: string
  title: string
  /** 该会话（项目）绑定的工作目录 */
  cwd: string
  /** 所属项目；旧数据或未指定目录的草稿可能为空 */
  projectId?: string
  createdAt: number
  updatedAt: number
  leafId: string | null
  /** 该会话绑定的提供商档案；为空表示沿用全局默认 */
  profileId?: string
  /** 该会话绑定的模型；为空表示沿用全局默认 */
  model?: string
  /** 该会话的思考强度；为空表示沿用全局默认 */
  thinking?: ThinkingEffort
  messages: Message[]
  branch: Record<string, BranchInfo>
  /** 用户书签：messageId -> label */
  labels?: Record<string, string>
}

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

/** 从服务商 /models 接口读到的一个模型 */
/** 模型支持的输入模态 */
export type ModelInput = 'text' | 'image' | 'file' | 'audio' | 'video'

export interface ModelOption {
  id: string
  /** 展示名（Anthropic 的 display_name 等） */
  label?: string
  /** 次要说明：owned_by / 创建时间等 */
  hint?: string
  /** 上下文窗口（tokens），来自服务商接口或内置表 */
  contextWindow?: number
  /** 最大输出 tokens */
  maxOutput?: number
  /** 支持的输入模态 */
  inputs?: ModelInput[]
  /** 每 1M tokens 的美元价格；仅服务商返回价格元数据时存在 */
  pricing?: { input: number; output: number }
  /** 参数来源：api = 接口返回，catalog = 内置表推断 */
  metaSource?: 'api' | 'catalog'
}

/** 技能条目（设置 → 技能 的列表行）：~/.metis/skills/<id>/SKILL.md */
export interface SkillInfo {
  id: string
  description: string
  /** 正文字符数（不含 frontmatter） */
  chars: number
  updatedAt: number
}

/** 技能全文（读取/编辑用） */
export type SkillDetail = SkillInfo & { body: string }

/** 一个提供商档案：同一家厂商的 baseUrl + key + 模型缓存绑定在一起 */
export interface PublicProfile {
  id: string
  label: string
  protocol: Protocol
  baseUrl: string
  hasKey: boolean
  keyProtected: boolean
  /** OAuth 登录状态（只报账号与是否已连接，token 永不出主进程） */
  oauth?: { connected: true; account?: string }
  /** 上次从接口拉到的模型列表，离线时也能选 */
  models: ModelOption[]
  modelsFetchedAt?: number
}

export interface PublicConfig {
  /** 上次选过的目录，仅作为选择器的默认起始位置 */
  lastCwd: string
  activeProfileId: string
  profiles: PublicProfile[]
  model: string
  temperature: number
  /** 输出上限（tokens）；0 表示用服务商默认 */
  maxTokens: number
  shell: ShellKind
  thinking: ThinkingEffort
  /** 上下文接近窗口上限时是否自动压缩（保留最近消息） */
  autoCompact: boolean
  mcpSampling: McpSamplingPolicy
  /** 工具产出可预览文件时的反应：off / prompt（默认）/ auto */
  previewAutoOpen: PreviewAutoOpen
  /** 敏感文件（.env/密钥/凭据类）读取策略：block（默认）| allow */
  sensitiveFiles: 'block' | 'allow'
  lastSessionId?: string
}

export interface ProfilePatch {
  id: string
  label?: string
  protocol?: Protocol
  baseUrl?: string
  apiKey?: string
  clearKey?: boolean
  models?: ModelOption[]
  modelsFetchedAt?: number
}

export interface ConfigPatch {
  activeProfileId?: string
  profiles?: ProfilePatch[]
  model?: string
  temperature?: number
  maxTokens?: number
  shell?: ShellKind
  thinking?: ThinkingEffort
  autoCompact?: boolean
  mcpSampling?: McpSamplingPolicy
  previewAutoOpen?: PreviewAutoOpen
  sensitiveFiles?: 'block' | 'allow'
}

export interface ModelListRequest {
  profileId: string
  protocol: Protocol
  baseUrl: string
  /** 未保存的新 key；不传则用已存 key / 环境变量 */
  apiKey?: string
}

/** 定时任务：cron（本地时区 5 段）到点把 prompt 注入指定会话 */
export interface ScheduleTask {
  id: string
  name: string
  cron: string
  prompt: string
  sessionId: string
  enabled: boolean
  createdAt: number
}

/** 跨会话检索的一条命中 */
export interface SessionSearchHit {
  sessionId: string
  title: string
  messageId: string
  role: string
  snippet: string
  ts: number
  score: number
}

export type ModelListResult =
  | { ok: true; models: ModelOption[]; fetchedAt: number }
  | { ok: false; models: ModelOption[]; error: AgentError }

/* ------------------------------------------------------------------ */
/* 插件                                                                */
/* ------------------------------------------------------------------ */

export interface PluginInfo {
  id: string
  name: string
  version: string
  description: string
  enabled: boolean
  /** 该插件注册的工具名 */
  tools: string[]
  dir: string
  /** 加载失败或部分降级时的原因 */
  error?: string
}

/* ------------------------------------------------------------------ */
/* 运行事件                                                            */
/* ------------------------------------------------------------------ */

export interface AgentError {
  kind: 'auth' | 'rate_limit' | 'network' | 'context' | 'server' | 'bad_response' | 'config' | 'unknown'
  message: string
  retryable: boolean
  status?: number
}

export type AgentEvent =
  | { type: 'run_start'; sessionId: string; at: number }
  | { type: 'message_added'; sessionId: string; message: Message }
  | { type: 'assistant_start'; sessionId: string; messageId: string; model: string }
  | { type: 'text_delta'; sessionId: string; messageId: string; delta: string }
  | { type: 'tool_start'; sessionId: string; callId: string; name: string; input: Record<string, unknown> }
  /** 工具执行中的一行进度（不落盘），用于长命令反馈 */
  | { type: 'tool_update'; sessionId: string; callId: string; name: string; text: string }
  | { type: 'tool_end'; sessionId: string; message: ToolMessage }
  | { type: 'assistant_end'; sessionId: string; message: AssistantMessage }
  | {
      type: 'steering_queued'
      sessionId: string
      text: string
      pending: number
      /** steer = 当前任务下一步注入；followUp = 当前任务结束后提交 */
      mode?: 'steer' | 'followUp'
    }
  | { type: 'follow_up_started'; sessionId: string; text: string; queuedId: string; manual?: boolean }
  /**
   * 子智能体的工具活动（只用于界面进度反馈，不落盘）。
   * taskCallId 是父会话里 task 工具调用的 id，用于 task 结束时清理。
   */
  | {
      type: 'subagent_tool'
      sessionId: string
      callId: string
      taskCallId: string
      label: string
      name: string
      phase: 'start' | 'end'
    }
  /** 推理模型的思维链增量：只用于界面反馈，不写入会话 */
  | { type: 'thinking_delta'; sessionId: string; messageId: string; delta: string }
  /** 模型发起结构化提问（ask 工具）：渲染层弹卡片，回答经 IPC ask:answer 回填 */
  | { type: 'ask_question'; sessionId: string; callId: string; question: string; options: string[] }
  /** 提问已回答、取消或超时，移除对应的待答卡片 */
  | { type: 'ask_closed'; sessionId: string; callId: string }
  /** MCP server 发起 elicitation 反向请求：渲染层弹一次性表单，答案经 IPC mcp:elicit-answer 回填 */
  | {
      type: 'mcp_elicit'
      sessionId: string
      callId: string
      server: string
      message: string
      fields: McpElicitField[]
    }
  /** MCP elicitation 已回答、取消或超时，移除对应的待答表单 */
  | { type: 'mcp_elicit_closed'; sessionId: string; callId: string }
  /** 会话第一次真正开始运行时，自动创建了项目目录 */
  | { type: 'session_cwd'; sessionId: string; cwd: string }
  /** 项目级资源首次确认完成（审批模式已保存）：界面据此刷新审批状态与项目提示模板 */
  | { type: 'project_confirmed'; sessionId: string; cwd: string }
  /** 上下文压缩完成：当前分支已切到摘要新分支，原分支完整保留 */
  | { type: 'session_compacted'; sessionId: string }
  /**
   * 工具写出了可预览的文件（.md / .html / 图片）。
   * 内核只报语义：界面可据此在工具卡片给出预览入口，或按偏好自动展开面板——
   * 内核不命令界面，也没有「打开面板」这种工具。
   * `present` 表示模型显式把这次产出标记为「值得用户看一眼」（write / edit 的 present=true）：
   * 自动展开只认这个信号，避免每写一个可预览文件就抢焦点。
   */
  | { type: 'artifact_ready'; sessionId: string; path: string; kind: ArtifactKind; present: boolean }
  | { type: 'notice'; sessionId: string; level: 'info' | 'warn' | 'error'; text: string }
  /**
   * status:
   * - done    模型不再调用工具，正常收尾
   * - aborted 用户中止（Esc）
   * - error   请求或配置错误
   * 注意：没有 stuck —— 空转只提醒不中止（Codex / Claude Code 都不做行为级硬停）
   */
  | {
      type: 'run_end'
      sessionId: string
      status: 'done' | 'aborted' | 'error'
      error?: AgentError
    }

export interface Bootstrap {
  config: PublicConfig
  sessions: SessionSummary[]
  projects: ProjectInfo[]
  appVersion: string
  platform: string
  dataDir: string
  logsDir: string
  running: string[]
}

/**
 * 发送结果分型（对齐 Codex 的 StartOrSteer 语义）：
 * started = 空闲时新开 run；steered = 注入运行中 run 的下一步；
 * followUpQueued = 排队待任务结束后提交；declined = 拒绝——
 * **declined 既不落盘也不入队**，调用方自己决定重试还是提示。
 */
export type SendOutcome =
  | { type: 'started'; runId: string; message: Message }
  | { type: 'steered'; runId: string; pending: number }
  | { type: 'followUpQueued'; queuedId: string; pending: number }
  | { type: 'declined'; reason: 'expected-run-mismatch' }

export type SendResult = SendOutcome & {
  /** 兼容字段：steered / followUpQueued 为 true，started / declined 为 false */
  queued: boolean
}

/** 渲染层通过文件选择框拿到的附件（只有字节与元数据，尚未暂存） */
export interface PickedFile {
  name: string
  mime: string
  bytes: Uint8Array
}

/* ------------------------------------------------------------------ */
/* 工作空间面板                                                          */
/* ------------------------------------------------------------------ */

/** git status --porcelain 的一行：两位状态码 + 相对路径 */
export interface ChangeEntry {
  status: string
  path: string
}

export interface ChangeList {
  /** false = 目录不是 Git 仓库（或 git 不可用） */
  supported: boolean
  files: ChangeEntry[]
}

/** 目录树的一个条目（懒加载，单层列表；符号链接不展开） */
export interface DirEntry {
  name: string
  kind: 'dir' | 'file'
  size: number
}

/** 内嵌终端事件：流式输出 / 进程退出（按 sessionId 过滤） */
export type TermEvent =
  | { type: 'data'; sessionId: string; data: string }
  | { type: 'exit'; sessionId: string }

/** 内嵌终端的 shell 类型；auto = 平台默认（Windows 上优先 PowerShell 7，其次 5.1） */
export type TermShellKind = 'auto' | 'powershell' | 'pwsh' | 'cmd' | 'bash'

/* ------------------------------------------------------------------ */
/* 运行轨迹（仿 agent harness 的 trajectory）                          */
/* ------------------------------------------------------------------ */

/** 轨迹中的一次工具往返：assistant 发起 tool_use → tool 返回结果 */
export interface TrajectoryStep {
  toolCallId: string
  name: string
  /** 发起时的参数（命令 / 路径等） */
  input?: Record<string, unknown>
  /** 工具输出（截断后的原文） */
  content: string
  isError: boolean
  meta?: ToolMeta
  durationMs?: number
}

/** 一个回合：一条用户消息到下一条用户消息之间的全部模型活动 */
export interface TrajectoryTurn {
  /** 用户消息 id */
  userId: string
  /** 用户输入（附件以 [附件名] 占位） */
  userText: string
  startedAt: number
  endedAt: number
  /** 模型往返步数（含工具轮） */
  steps: number
  /** 本回合内每次模型响应的列表；每项含文本与工具往返 */
  responses: {
    assistantId: string
    model: string
    text: string
    /** 该响应里的工具调用（含结果，结果消息在其后） */
    toolCalls: TrajectoryStep[]
    usage?: Usage
    stopReason: StopReason
    error?: string
    durationMs: number
  }[]
  inputTokens: number
  outputTokens: number
}

/** 一次子任务运行的完整过程（落盘于 sessions/<id>.subagents.jsonl，按 taskCallId 关联） */
export interface SubagentRun {
  taskCallId: string
  label: string
  type: SubagentType
  startedAt: number
  endedAt: number
  steps: number
  usage: Usage
  isError: boolean
  /** 最终汇报文本 */
  result: string
  /** 子循环的完整消息历史（user / assistant / tool） */
  messages: Message[]
}

export interface Trajectory {
  sessionId: string
  title: string
  cwd: string
  model: string
  createdAt: number
  exportedAt: number
  turns: TrajectoryTurn[]
  totals: { turns: number; steps: number; inputTokens: number; outputTokens: number; durationMs: number }
  /** taskCallId → 子任务完整过程；没有子任务时为空 */
  subProcesses?: Record<string, SubagentRun>
}
