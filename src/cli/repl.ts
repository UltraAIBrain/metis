/**
 * Metis 终端版主体：REPL / 无头模式 / RPC 与终端渲染。
 * 入口在 ./index（先处理 --help / --version，再动态加载本模块），
 * 纯格式化工具在 ./format。
 *
 * 启动：metis [--new] [--session <id>] [--dir <工作目录>]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import pkg from '../../package.json'
import { getDataDir, initPaths, paths } from '../main/paths'
import { Logger } from '../main/logger'
import { ConfigStore, fallbackSecretBox, type StoredProfile } from '../main/config'
import { SessionStore } from '../main/agent/session'
import { AgentRunner, type QueuedMessage } from '../main/agent/runner'
import { pluginHost } from '../main/plugins'
import { mcpHost } from '../main/mcp'
import { attachmentLimit, MAX_ATTACHMENTS, MAX_IMAGE_BYTES, pickMime, stageAttachment } from '../main/attachments'
import { startLogin, type LoginHandle } from '../main/oauth'
import { formatTokens, resolveContextWindow } from '../shared/model-catalog'
import { PRESETS, presetById } from '../shared/providers'
import {
  LOGIN_PROVIDER_PRESETS,
  loginProviderById,
  normalizeLoginProvider
} from './login-presets'
import { answerAsk, bindAskCloseDelivery, bindAskDelivery } from '../main/agent/tools/ask'
import {
  answerMcpElicit,
  bindElicitCloseDelivery,
  bindElicitDelivery,
  elicit,
  fieldsFromSchema
} from '../main/mcp-elicit'
import { buildTrajectory } from '../main/trajectory'
import { trajectoryToMarkdown } from '../main/trajectory-md'
import {
  SLASH_MENU_PAGE_SIZE,
  buildSlashMenu,
  builtinCommandNames,
  clipDisplay,
  displayWidth,
  findCommand,
  helpText,
  padDisplay,
  setExtraCommands,
  slashCompleter,
  suggestCommands,
  type SlashMenu
} from './slash'
import {
  clearProjectApproval,
  getProjectApproval,
  projectResourcesAllowed,
  hasProjectResources,
  setProjectApproval
} from '../main/project-approval'
import {
  expandPromptTemplate,
  loadPromptTemplates,
  templateCommandName,
  templateUsage,
  type PromptTemplate
} from './prompt-templates'
import { c, isTTY, metaLine, short, terminalSafe, tokenText, wrapDisplay } from './format'
import type { AgentEvent, AssistantMessage, Attachment, McpElicitField, SessionSummary } from '../shared/types'

/* ---------------- 终端着色（检测 TTY，管道输出自动去色） ---------------- */

const PROMPT = c.cyan('▌ ')
const ANSI_RESET = isTTY ? '\x1b[0m' : ''
const THINKING_STYLE = isTTY ? '\x1b[3m\x1b[2m' : ''
const USER_BLOCK_STYLE = isTTY ? '\x1b[48;2;30;58;74m\x1b[38;2;235;240;245m' : ''
let slashMenuOpen = false
let paintingSlashMenu = false
/** 面板占用的 6 行在关闭后仍可复用，避免反复输入 / 时每次都向下滚动。 */
let slashPanelReserved = false
/** 提示符显示是幂等状态：后台会话结束、ask 恢复等多条路径都会尝试重画。 */
let promptVisible = false
let promptMode: 'login' | 'key' | 'ask' | 'normal' | '' = ''

/** 登录选择器：服务商 → 认证方式 → 模型，TTY 下用 ↑/↓ 菜单而不是平铺长列表。 */
let loginPicker: LoginPickerState | null = null
let loginPendingKey: { profileId: string } | null = null
let loginPanelOpen = false
let loginPanelReserved = false

/** 流式增量缓冲：16ms 合并一次写，减少高频 stdout.write（Windows 终端尤其明显） */
let streamBuffer = ''
let streamTimer: NodeJS.Timeout | null = null
/** flushStream 自己也在写：避免 write → flush → write 的递归 */
let writingStream = false

/** 立刻写出缓冲的增量；任何非增量输出都会先经过 write() 触发它，保证顺序不变 */
function flushStream(): void {
  if (streamTimer) {
    clearTimeout(streamTimer)
    streamTimer = null
  }
  if (!streamBuffer) return
  const chunk = streamBuffer
  streamBuffer = ''
  writingStream = true
  try {
    write(chunk)
  } finally {
    writingStream = false
  }
}

/** 增量入缓冲，最多 16ms 刷一次（与渲染层的 rAF 合批同一思路） */
function queueStream(chunk: string): void {
  if (!chunk) return
  streamBuffer += chunk
  if (streamTimer) return
  streamTimer = setTimeout(() => {
    streamTimer = null
    flushStream()
  }, 16)
  streamTimer.unref?.()
}

const write = (s: string): void => {
  // 增量还在缓冲里时先刷出去，避免正文与工具行 / 状态栏交错
  if (!writingStream && streamBuffer) flushStream()
  if (!paintingSlashMenu && s) {
    if (slashMenuOpen) closeSlashMenu()
    if (loginPicker) dismissLoginPicker()
    if (loginPendingKey) dismissLoginKeyInput()
    slashPanelReserved = false
    promptVisible = false
    promptMode = ''
  }
  process.stdout.write(s)
}

/* ---------------- 状态 ---------------- */

export const logger = new Logger('info')
// store 在 main() 里 initPaths 之后构造（--home 才能生效）
let config!: ConfigStore
let sessions!: SessionStore
let runner: AgentRunner
/** 无界面模式接管事件流；为 null 时才走交互式 renderEvent。 */
let headlessSink: ((event: AgentEvent) => void) | null = null
let sessionId = ''
let pendingAttachments: Attachment[] | undefined
/** 当前会话可用的 Markdown 提示模板；项目模板覆盖同名用户模板。 */
let promptTemplates: PromptTemplate[] = []
let promptTemplateWarnings: string[] = []
let thinkingShown = false
let thinkingStreaming = false
let textOpen = false
/** 本轮运行累计：最大上下文输入 + 总输出，用于底部状态栏。 */
let runMaxInput = 0
let runOutput = 0
let statusShownForRun = false
/** 正在运行的会话集合：run_start/run_end 无条件更新，与当前显示的会话解耦，切换后不会卡住 */
const runningIds = new Set<string>()
const toolStartedAt = new Map<string, number>()
let rlRef: readline.Interface | null = null
let sigintPending = false
/** 下一次回车按「排队跟进」而不是「插话」提交（Alt+Enter 置位） */
let nextSubmitFollowUp = false
/** 命令面板补全了需要参数的命令、或 Ctrl+J 插入换行：readline 紧接着 emit 的 line 只用来恢复输入行，不提交。 */
let suppressNextLine = false
/** Ctrl+J 要恢复成的多行内容（含光标位置与按键前的历史长度）；命令面板路径下为 null。 */
let multilineRestore: { line: string; cursor: number; historyLength: number } | null = null
/** 粘贴的多行文本：readline 会把它拆成多次 line emit，这里先攒着，整批处理完后合并回一条多行草稿。 */
let pasteLines: string[] | null = null
/** 这一批粘贴里被 readline 当成回车的行合计占用的终端行数：结束时要从那里回到原提示符行。 */
let pasteRows = 0
let pasteTimer: NodeJS.Timeout | null = null
/** 粘贴批次开始时的历史长度：撤回 readline 刚加的历史前先确认它确实变长了，避免误删同名旧记录。 */
let pasteHistoryLength = -1
/** `!cmd` 正在执行的命令：Ctrl+C 要能中止它，否则只能等它自己结束 */
let bangAbort: AbortController | null = null
/** 已决定退出：此后的 prompt 都跳过，免得"再见"后面再冒出一个 › */
let quitting = false
/** stdin 已关闭（Ctrl+D / 管道结束）：任务收尾后按本轮状态退出，不再画提示符 */
let stdinClosed = false
interface CliAsk {
  sessionId: string
  callId: string
  question: string
  options: string[]
}

/** 每个会话的提问按到达顺序排队；只展示当前会话的队首，后台问题不会被错答。 */
const askQueue: CliAsk[] = []
let pendingAsk: CliAsk | null = null

/** MCP elicitation 表单：字段顺序收集（终端版的“一次性表单”），填完统一提交。 */
interface CliElicit {
  sessionId: string
  callId: string
  server: string
  message: string
  fields: McpElicitField[]
}
const elicitQueue: CliElicit[] = []
let pendingElicit: CliElicit | null = null
let elicitIndex = 0
let elicitValues: Record<string, string> = {}

/** 统一退出：关闭 readline，等待 stdout 队列 flush；2 秒兜底防止异常流永久挂住。 */
function exitSoon(code: number): void {
  quitting = true
  commandQueue.length = 0
  closeSlashMenu()
  loginPicker = null
  loginPendingKey = null
  disableKeyMask()
  closeLoginPanel()
  if (titleTimer) {
    clearInterval(titleTimer)
    titleTimer = null
  }
  if (isTTY) process.stdout.write(ANSI_RESET)
  mcpHost.closeAll()
  logger.close()
  rlRef?.close()
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    process.exit(code)
  }
  const fallback = setTimeout(finish, 2_000)
  // 兜底定时器保持引用：否则 stdout 回调不来时进程以 0 退出，非零退出码就丢了
  process.stdout.write('', () => {
    clearTimeout(fallback)
    finish()
  })
}

function isRunning(): boolean {
  return runningIds.size > 0
}

/* ---------------- 事件渲染 ---------------- */

/** 输入回显占用的终端行数：按列宽折行估算；readline 对多行草稿的续行带「| 」两列前缀（见 restoreDraft），首行起于提示符之后；Ctrl+J 的换行各占一行。 */
function inputLineRows(line: string, promptWidth = 2): number {
  const columns = Math.max(1, process.stdout.columns || 100)
  const segments = terminalSafe(line).replace(/\r/g, '').split('\n')
  return segments.reduce((rows, seg, index) => {
    // tab 按终端的 8 列制表位展开（不再是固定 2 列）；续行段从「| 」前缀之后起算列
    let width = index === 0 ? promptWidth : 2
    for (const ch of seg) width = ch === '\t' ? (Math.floor(width / 8) + 1) * 8 : width + displayWidth(ch)
    return rows + Math.max(1, Math.ceil(width / columns))
  }, 0)
}

/** readline 回车后会留在下一行；清掉上一块输入回显，避免用户消息出现两次。 */
function clearInputEcho(line: string, promptWidth = 2): void {
  const rows = inputLineRows(line, promptWidth)
  write(`\x1b[${rows}A`)
  for (let i = 0; i < rows; i++) {
    write('\r\x1b[2K')
    if (i < rows - 1) write('\x1b[1B')
  }
  if (rows > 1) write(`\x1b[${rows - 1}A`)
  write('\r')
}

/** 用户消息：全宽蓝色块，和参考图的消息层级一致。管道输出不重现输入。 */
function renderUserBlock(text: string, attachments?: import('../shared/types').Attachment[]): void {
  if (!isTTY) return
  const columns = process.stdout.columns || 100
  const inner = Math.max(8, columns - 4)
  const suffix = attachments?.length ? `\n[附件 ${attachments.length}]` : ''
  const lines = wrapDisplay(
    `${terminalSafe(text)}${suffix}`.replace(/\r/g, '').replace(/\t/g, '  '),
    inner
  )
  write('\n')
  for (const line of lines) {
    write(`${USER_BLOCK_STYLE} ${padDisplay(line, inner)} ${ANSI_RESET}\n`)
  }
  write('\n')
}

function closeThinkingBlock(): void {
  if (!thinkingStreaming) return
  write(`${ANSI_RESET}\n\n`)
  thinkingStreaming = false
}

/** 尽量使用系统剪贴板；无可用命令时返回 false，由调用方降级提示。 */
function copyToClipboard(text: string): boolean {
  const run = (command: string, args: string[]): boolean => {
    try {
      return spawnSync(command, args, { input: text, encoding: 'utf8' }).status === 0
    } catch {
      return false
    }
  }
  // Windows 的 clip 按控制台代码页解码 stdin：CP936 下中文会变成乱码。
  // 改用 PowerShell 显式按 UTF-8 读 stdin 再写剪贴板；调用失败才回退 clip。
  if (process.platform === 'win32') {
    return (
      run('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())'
      ]) || run('clip', [])
    )
  }
  if (process.platform === 'darwin') return run('pbcopy', [])
  return run('xclip', ['-selection', 'clipboard'])
}

/** 回答结束后的状态栏：本轮用量、上下文占用、模型与思考强度。 */
function renderStatusBar(model?: string): void {
  const columns = process.stdout.columns || 100
  const binding = currentBinding()
  const shownModel = terminalSafe(model || binding.modelId || '未选择')
  const cached = config.profileById(binding.profileId)?.models?.find((item) => item.id === shownModel)
  const window = resolveContextWindow(shownModel, cached)
  const pct = window ? Math.min(999.9, (runMaxInput / window) * 100) : 0
  const pctText = (Math.round(pct * 10) / 10).toFixed(1)
  const windowText = window
    ? window >= 1_000_000
      ? `${(window / 1_000_000).toFixed(1)}M`
      : formatTokens(window)
    : ''
  const auto = config.load().maxTokens === 0 ? ' (auto)' : ''
  const context = window ? `${pctText}%/${windowText}${auto}` : `${tokenText(runMaxInput)}${auto}`
  const price = cached?.pricing
  const cost = price
    ? (runMaxInput * price.input + runOutput * price.output) / 1_000_000
    : 0
  const costText = cost > 0 ? `  ≈$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}` : ''
  const left = `↑${tokenText(runMaxInput)} ↓${tokenText(runOutput)}  ctx ${context}${costText}`
  const thinking = sessions.meta(sessionId).thinking ?? config.load().thinking
  const right = `(${binding.profileId}) ${shownModel} • ${thinking}`
  const width = Math.max(20, columns - 4)

  write(`\n${c.dim('─'.repeat(width))}\n`)
  const gap = width - displayWidth(left) - displayWidth(right)
  if (gap >= 2) {
    write(`  ${c.dim(left)}${' '.repeat(gap)}${c.dim(right)}\n\n`)
  } else {
    write(`  ${c.dim(left)}\n`)
    write(`${' '.repeat(Math.max(0, width - displayWidth(right)))}${c.dim(right)}\n\n`)
  }
  statusShownForRun = true
}

function queuedCount(session: string): number {
  return runner.followUpCount(session)
}

const RUN_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
let runSpinnerFrame = 0
let titleTimer: NodeJS.Timeout | null = null

function updateTerminalTitle(): void {
  if (!isTTY) return
  const queue = queuedCount(sessionId)
  const running = runningIds.size
  const title =
    running > 0
      ? `${RUN_SPINNER[runSpinnerFrame % RUN_SPINNER.length]} metis · 运行中${
          running > 1 ? ` ${running}` : ''
        }${queue ? ` · 队列 ${queue}` : ''}`
      : queue
        ? `metis · 队列 ${queue}`
        : 'metis'
  if (running > 0 && !titleTimer) {
    titleTimer = setInterval(() => {
      runSpinnerFrame = (runSpinnerFrame + 1) % RUN_SPINNER.length
      updateTerminalTitle()
    }, 500)
    titleTimer.unref?.()
  } else if (running === 0 && titleTimer) {
    clearInterval(titleTimer)
    titleTimer = null
  }
  process.stdout.write(`\x1b]0;${title}\x07`)
}

function enqueueTask(
  session: string,
  text: string,
  attachments?: Attachment[],
  hint = '当前任务正常结束后自动提交；中止后 /queue run'
): QueuedMessage {
  const task = runner.enqueueFollowUp(session, text, attachments)
  if (session === sessionId) {
    write(
      `\n  ${c.cyan('↳')} 已加入待提交队列 ${c.bold(`#${task.id}`)} ${c.dim(
        `· ${hint}（共 ${queuedCount(session)} 条）`
      )}\n`
    )
    write(`    ${c.dim(`${short(text, 60)} · /queue 查看 · /queue clear 清空`)}\n`)
  }
  updateTerminalTitle()
  return task
}

/** 提交当前会话队列的下一条；runner 会把 follow-up 作为新任务启动。 */
function startNextQueued(session: string, _reason: 'auto' | 'manual'): boolean {
  if (runner.isRunning(session)) return false
  try {
    const started = runner.startNextFollowUp(session)
    updateTerminalTitle()
    return started
  } catch (err) {
    if (session === sessionId) write(`${c.red('提交队列任务失败：' + (err as Error).message)}\n`)
    updateTerminalTitle()
    return false
  }
}

/**
 * 统一提交用户消息（与桌面端同一套语义）：
 * - 空闲：直接开跑；
 * - 运行中 Enter = 插话（下一步开始前注入，不打断当前步骤）；
 * - 运行中 Alt+Enter = 排队跟进（本条任务结束、且正常收尾后才提交）；
 * - 队列暂停时：一律追加到待提交队列，等 /queue run。
 */
function submitUserTask(
  text: string,
  attachments?: Attachment[],
  mode: 'steer' | 'followUp' = 'steer'
): void {
  if (!text.trim() && !attachments?.length) return
  if (runner.isRunning(sessionId)) {
    if (mode === 'followUp') {
      try {
        enqueueTask(sessionId, text, attachments)
      } catch (err) {
        // enqueueFollowUp 对附件失效 / 超限直接抛错：排队失败不能让 line 监听器崩掉
        write(`${c.red('加入待提交队列失败：' + (err as Error).message)}\n`)
      }
      return
    }
    try {
      const result = runner.send(sessionId, text, attachments, 'steer')
      // 插话成功由 steering_queued 事件负责提示；declined / 异常才需要兜底
      if (result.type === 'steered') return
      try {
        enqueueTask(sessionId, text, attachments, '未能插话，已改为待提交队列')
      } catch (err) {
        write(`${c.red('加入待提交队列失败：' + (err as Error).message)}\n`)
      }
      return
    } catch (err) {
      write(`${c.red('插话失败：' + (err as Error).message)}\n`)
      try {
        enqueueTask(sessionId, text, attachments, '已改为待提交队列')
      } catch (queueErr) {
        write(`${c.red('加入待提交队列失败：' + (queueErr as Error).message)}\n`)
      }
      return
    }
  }
  if (queuedCount(sessionId) > 0) {
    enqueueTask(sessionId, text, attachments, '队列暂停中，/queue run 继续')
    replPrompt()
    return
  }
  renderUserBlock(text, attachments)
  try {
    runner.send(sessionId, text, attachments)
  } catch (err) {
    write(`${c.red('发送失败：' + (err as Error).message)}\n`)
    replPrompt()
  }
}

/** `!cmd` 执行并交给模型；`!!cmd` 只执行，不把输出送进上下文。 */
async function runShellShortcut(line: string): Promise<void> {
  const toModel = !line.startsWith('!!')
  const command = line.replace(/^!+/, '').trim()
  if (!command) {
    write('用法：!command 执行并交给模型，!!command 仅执行\n')
    replPrompt()
    return
  }
  const cwd = sessions.meta(sessionId).cwd || process.cwd()
  write(`  ${c.dim(`$ ${command}`)}\n`)
  const controller = new AbortController()
  bangAbort = controller
  try {
    const { bashTool } = await import('../main/agent/tools/bash')
    const result = await bashTool.run(
      { command },
      {
        workspace: cwd,
        shell: config.load().shell,
        signal: controller.signal,
        log: () => {},
        sessionId,
        callId: '',
        approvalMode: getProjectApproval(cwd)
      }
    )
    write(`${terminalSafe(result.content)}\n`)
    // 被中止或被拒绝的命令不再交给模型：用户刚按了 Ctrl+C，不该反过来开一轮。
    // 拒绝时 bash 工具的返回固定以这句开头；只搜「用户拒绝」会误伤自身输出含该词的命令
    if (controller.signal.aborted || (result.isError && result.content.startsWith('用户拒绝了这条命令'))) {
      replPrompt()
      return
    }
    if (toModel) {
      submitUserTask(`[本地命令] ${command}\n\n${result.content}`)
    } else {
      replPrompt()
    }
  } catch (err) {
    write(`${c.red(`命令执行失败：${(err as Error).message}`)}\n`)
    replPrompt()
  } finally {
    if (bangAbort === controller) bangAbort = null
  }
}

/** 正常结束后自动提交下一条；中止/出错时保留队列，等用户 /queue run。 */
function advanceQueueAfterRun(session: string, status: 'done' | 'aborted' | 'error'): boolean {  if (status !== 'done') {
    updateTerminalTitle()
    return false
  }
  // 压缩期间不启动新任务，否则摘要新分支会被新消息插入。
  if (session === sessionId && compacting) {
    updateTerminalTitle()
    return false
  }
  const started = startNextQueued(session, 'auto')
  updateTerminalTitle()
  return started
}

/** 切换显示目标或开始新 run 时，清掉上一轮的用量/思考/正文状态，避免跨会话污染状态栏。 */
function resetRunRenderState(): void {
  closeThinkingBlock()
  runMaxInput = 0
  runOutput = 0
  statusShownForRun = false
  thinkingShown = false
  thinkingStreaming = false
  textOpen = false
}

function renderEvent(e: AgentEvent): void {
  let queueStarted = false
  // 运行状态无条件跟踪（否则切换会话后旧 run 的 run_end 被过滤，running 会永远卡住）；
  // 其余输出按当前会话路由：切走后旧会话的事件不再往新会话的终端里打
  if (e.type === 'run_start') {
    runningIds.add(e.sessionId)
    if (e.sessionId === sessionId) {
      resetRunRenderState()
      const queued = queuedCount(e.sessionId)
      write(
        `  ${c.yellow('◐ 智能体运行中')} ${c.dim(
          `· Enter 插话 / Alt+Enter 排队${queued ? `（待提交 ${queued} 条）` : ''} · Ctrl+C 中止`
        )}\n`
      )
    }
    updateTerminalTitle()
  }
  if (e.type === 'run_end') {
    runningIds.delete(e.sessionId)
    // 复位必须发生在会话过滤之前：切到别的会话时下面会早退，
    // 漏掉复位会让下一次 Ctrl+C 被误判成"第二次"，直接强退、任务来不及收尾
    sigintPending = false
    queueStarted = advanceQueueAfterRun(e.sessionId, e.status)
  }
  if ('sessionId' in e && e.sessionId !== sessionId) {
    if (e.type === 'run_end' && runningIds.size === 0 && !quitting && !queueStarted) replPrompt()
    return
  }
  switch (e.type) {
    case 'project_confirmed':
      // 审批模式刚保存：项目提示模板这时才可见
      reloadPromptTemplates(false)
      write(`  ${c.green('已确认加载本项目的项目级资源。')}\n`)
      break
    case 'session_cwd':
      write(
        `  ${c.dim(
          `📁 工作目录：${short(e.cwd, Math.max(16, (process.stdout.columns || 100) - 30))}`
        )}\n`
      )
      // 惰性目录确定后才能发现项目级 .metis/prompts 与 MCP；两者都只对确认过审批模式的项目加载。
      reloadPromptTemplates(false)
      void mcpHost.reload(e.cwd, projectResourcesAllowed(e.cwd))
      break
    case 'assistant_start':
      closeThinkingBlock()
      write('\n')
      thinkingShown = false
      textOpen = false
      break
    case 'thinking_delta':
      if (textOpen || !terminalSafe(e.delta)) break
      if (!isTTY) {
        if (!thinkingShown) {
          write(`  ${c.dim('⋯ 思考中')}\n`)
          thinkingShown = true
        }
        break
      }
      if (!thinkingStreaming) {
        write(`  ${c.dim('思考')}\n  ${THINKING_STYLE}`)
        thinkingStreaming = true
        thinkingShown = true
      }
      queueStream(terminalSafe(e.delta).replace(/\n/g, '\n  '))
      break
    case 'text_delta':
      closeThinkingBlock()
      if (e.delta) {
        queueStream(terminalSafe(e.delta))
        textOpen = true
      }
      break
    case 'tool_start': {
      closeThinkingBlock()
      if (textOpen) {
        write('\n')
        textOpen = false
      }
      toolStartedAt.set(e.callId, Date.now())
      const input = (e.input ?? {}) as Record<string, unknown>
      // 所有字段都来自模型输出（不可信）：路径同样要过 short()，否则 ANSI / 换行能直接打进终端
      const arg = typeof input.command === 'string' ? short(input.command)
        : typeof input.path === 'string' ? short(String(input.path))
        : e.name === 'task' && typeof input.label === 'string' ? `子任务「${short(input.label, 40)}」${typeof input.prompt === 'string' ? ` · ${short(input.prompt, 60)}` : ''}`
        : e.name === 'ask' && typeof input.question === 'string' ? `「${short(input.question, 40)}」`
        : ''
      // 工具活动用左侧圆点和名称，参数压暗，避免连续工具步骤盖过正文。
      write(`  ${c.cyan('⏺')} ${c.bold(short(e.name, 32))}${arg ? ` ${c.dim(arg)}` : ''}\n`)
      break
    }
    case 'tool_update':
      if (e.text.trim()) write(`    ${c.dim(`… ${short(e.text, Math.max(24, (process.stdout.columns || 100) - 12))}`)}\n`)
      break
    case 'tool_end': {
      const started = toolStartedAt.get(e.message.toolCallId)
      toolStartedAt.delete(e.message.toolCallId)
      const ms = started ? Date.now() - started : 0
      const mark = e.message.isError ? c.red('✗') : c.green('✓')
      const extra = metaLine(e.message)
      write(`    ${mark} ${short(e.message.name, 32)}${extra ? c.dim(` · ${extra}`) : ''}${c.dim(` · ${(ms / 1000).toFixed(1)}s`)}\n`)
      break
    }
    case 'assistant_end': {
      const m = e.message as AssistantMessage
      if (m.usage) {
        runMaxInput = Math.max(runMaxInput, m.usage.input)
        runOutput += m.usage.output
      }
      closeThinkingBlock()
      if (textOpen) {
        write('\n')
        textOpen = false
      }
      if (m.stopReason === 'error') write(`  ${c.red('本轮出错：' + terminalSafe((m.error ?? '').split('\n')[0]))}\n`)
      // 工具轮（包括被截断的 tool_use）不画状态栏；最终回答后用一行汇总用量和上下文。
      const hasToolBlocks = m.blocks.some((block) => block.type === 'tool_use')
      if (!hasToolBlocks && m.stopReason !== 'toolUse') renderStatusBar(m.model)
      break
    }
    case 'steering_queued':
      // follow-up 的入队提示由 enqueueTask 统一渲染；这里只报 steering。
      if (e.mode !== 'followUp') {
        write(`  ${c.dim(`↳ 已插话（第 ${e.pending} 条，下一步开始前注入）`)}\n`)
      }
      break
    case 'follow_up_started':
      renderUserBlock(e.text)
      write(
        `  ${c.green('▶')} ${e.manual ? '提交队列任务' : '自动提交队列任务'} ${c.dim(
          `· 剩余 ${queuedCount(e.sessionId)} 条`
        )}\n`
      )
      break
    case 'subagent_tool':
      // 子任务进度：否则长任务只有一个 spinner，像卡死
      if (e.phase === 'start') write(`    ${c.dim(`↳ [${short(e.label, 40)}] ${short(e.name, 32)}…`)}\n`)
      break
    case 'notice': {
      // 与桌面一致按级别着色：error 级（如子代理崩溃、写盘失败）不能被当成普通提醒
      const text = terminalSafe(e.text.replace(/\n/g, ' '))
      const line = e.level === 'error' ? c.red(`! ${text}`) : e.level === 'warn' ? c.yellow(`! ${text}`) : c.dim(`! ${text}`)
      write(`  ${line}\n`)
      break
    }
    case 'run_end': {
      closeThinkingBlock()
      if (textOpen) {
        write('\n')
        textOpen = false
      }
      if (e.status === 'aborted') write(`  ${c.yellow('已中止')}\n`)
      if (!statusShownForRun && (runMaxInput > 0 || runOutput > 0)) renderStatusBar()
      const paused = queuedCount(sessionId)
      if (e.status !== 'done' && paused) {
        write(
          `  ${c.yellow('⏸')} 待提交队列已暂停（${paused} 条）· /queue run 继续 · /queue clear 清空\n`
        )
      }
      // 输入流已关闭（Ctrl+D）：任务收尾后按本轮状态退出，别让失败也返回 0
      if (stdinClosed) {
        if (runningIds.size === 0 && !queueStarted) exitSoon(e.status === 'done' ? 0 : 1)
        break
      }
      // 压缩自己也会发 run_end，但提示符由命令队列收尾负责（见 compacting 注释）
      if (runningIds.size === 0 && !compacting && !quitting && !queueStarted) replPrompt()
      break
    }
    default:
      break
  }
}

/* ---------------- 斜杠命令 ---------------- */

function writeCommandSuggestions(prefix: string): void {
  const matches = suggestCommands(prefix)
  if (!matches.length) {
    write(`  ${c.dim('输入 / 查看全部命令，或 /help 查看详细说明。')}\n`)
    return
  }
  write(`  ${c.dim('你是不是想找：')}\n`)
  for (const command of matches) {
    write(`    ${c.cyan(command.usage)}  ${c.dim(command.desc)}\n`)
  }
}

/* ---------------- 斜杠命令面板 ---------------- */

/** 5 条命令 + 1 行页码/操作提示。 */
const SLASH_MENU_ROWS = SLASH_MENU_PAGE_SIZE + 1
let slashSelected = 0
let slashMenuLine = ''
/** Esc 主动收起面板时的输入行：内容没变就不再自动弹出，避免 readline 的 escape 按键把它重新画出来。 */
let slashMenuDismissedLine: string | null = null
/** 菜单打开期间暂时卸掉历史，↑/↓ 只用于选择命令，不会把长历史行画进输入区。 */
let suspendedHistory: string[] | null = null
let suspendedHistoryIndex = -1

function editorState(): { line: string; cursor: number; historyIndex: number; history: string[] } | null {
  return rlRef as unknown as { line: string; cursor: number; historyIndex: number; history: string[] } | null
}

/**
 * 只有纯换行（\r\n / \r / \n 单独一笔）= 回车按键；带内容又含换行（含单行 `abc\r\n`）= 粘贴。
 * 单行粘贴若被当成回车，readline 会立刻 emit line 把消息发出去，用户以为还在编辑。
 */
function isPasteChunk(bytes: Buffer): boolean {
  if (bytes.length < 2) return false
  // 去掉转义序列时要用 s 标志：`.` 默认不匹配换行，否则 ESC+CR（Alt+Enter）会被当成粘贴。
  const text = bytes.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b./gs, '')
  // 纯换行才是「回车」：有的终端把一次回车发成 \r\n，单独一笔的一律不算粘贴。
  if (/^(?:\r\n|\r|\n)$/.test(text)) return false
  // 其余带换行的（含 `abc\r\n` 这种单行粘贴）都进草稿，等用户自己按回车提交
  return /[\r\n]/.test(text)
}

/** 粘贴批次结束：把攒下的行和编辑器里剩下的最后一行拼成一条多行草稿，回到原提示符行重画。 */
function finishPaste(): void {
  const lines = pasteLines
  pasteLines = null
  if (!lines) return
  const editor = editorState()
  if (!editor) return
  // 运行中的排队输入没有回显（readline 输出被屏蔽），没有行需要清
  const echoHidden = runner.isRunning(sessionId) && !pendingAsk && !pendingElicit && !loginPendingKey && !loginPicker
  if (!echoHidden) {
    // readline 每次 _line() 都把光标移到输入行下方：退回原提示符行，清掉粘贴过程留下的全部行
    write(`\x1b[${pasteRows}A\r\x1b[J`)
  }
  restoreDraft([...lines, editor.line].join('\n'))
  if (!echoHidden) {
    promptVisible = false
    promptMode = ''
    replPrompt()
  }
}

/* ---------------- @文件引用（与 Claude Code / Codex 一致） ---------------- */

/** `@` 只有在行首或空白之后才是文件引用（邮箱、句内 @ 不算）；匹配到空白为止。 */
const FILE_REF_RE = /(^|\s)@([^\s@]+)/g
const FILE_REF_COMPLETER_RE = /(^|\s)@([^\s@]*)$/

/**
 * `@路径` 与 `/attach` 的相对路径基准：**会话工作目录**。
 * 模型工具也按会话目录解析路径，而进程启动目录在 `--session` 恢复其他项目、
 * `/new <目录>` 指定别处、`/switch` 切换后都可能不同——两者不一致时会把
 * 启动目录下的同名文件当附件发出去，内容与模型看到的工作区错位。
 */
function fileRefRoot(): string {
  try {
    return sessions.meta(sessionId).cwd || process.cwd()
  } catch {
    // 会话元数据暂时读不到（理论上不会走到）：退回进程目录，至少不比旧行为更差
    return process.cwd()
  }
}

/**
 * Tab 补全行尾的 `@路径`：列当前目录（目录补 `/`）。
 * readline 的契约：候选是整行替换文本，第二项是传进来的整行（公共前缀在它的基础上续写）。
 */
function fileRefCompleter(line: string): [string[], string] {
  const match = FILE_REF_COMPLETER_RE.exec(line)
  if (!match) return [[], line]
  const token = match[0].trimStart()
  const typed = match[2]
  // Windows 用户会输入反斜杠路径：base 切分同时认 / 与 \
  const sepAt = Math.max(typed.lastIndexOf('/'), typed.lastIndexOf('\\'))
  const base = typed.slice(0, sepAt + 1)
  const prefix = typed.slice(base.length)
  let entries: string[]
  try {
    // 相对路径按会话工作目录解析（与模型工具一致），绝对路径 resolve 会原样保留
    entries = readdirSync(resolve(fileRefRoot(), base || '.'))
  } catch {
    return [[], line]
  }
  const head = line.slice(0, line.length - token.length)
  const hits: string[] = []
  for (const name of entries) {
    if (!name.startsWith(prefix) || name === 'node_modules' || name === '.git' || /\s/.test(name)) continue
    // 没输入前缀时先藏起点文件，输入 `@.` 后再展示
    if (!prefix.startsWith('.') && name.startsWith('.')) continue
    let isDir = false
    try {
      isDir = statSync(resolve(fileRefRoot(), base || '.', name)).isDirectory()
    } catch {
      continue
    }
    hits.push(`${head}@${base}${name}${isDir ? '/' : ''}`)
    if (hits.length >= 50) break
  }
  return [hits, line]
}

/** 把 `@路径` 对应的文件暂存为附件；不存在 / 非普通文件 / 空文件 / 超限 / 不支持类型都返回 null。 */
function stageFileRef(rawPath: string): Attachment | null {
  try {
    // 与 `@` 补全、模型工具一致：相对路径以会话工作目录为基准
    const file = resolve(fileRefRoot(), rawPath)
    if (!existsSync(file)) return null
    const info = statSync(file)
    if (!info.isFile() || info.size === 0) return null
    const name = basename(file)
    const mime = pickMime(name)
    try {
      if (info.size > attachmentLimit(name, mime)) return null
    } catch {
      return null
    }
    return stageAttachment(sessionId, name, mime, new Uint8Array(readFileSync(file)))
  } catch {
    // statSync / readFileSync 可能因权限、文件在引用瞬间被删除等抛异常：@引用失败只算附件缺失，不能崩掉 CLI
    return null
  }
}

/** 展开消息里的 `@文件`：能作为附件的并入附件列表（同一路径只加一次，总数受 MAX_ATTACHMENTS 限制），原文保留给模型。 */
function collectFileRefs(text: string, existing?: Attachment[]): { attachments: Attachment[] | undefined; failed: string[] } {
  const attachments = existing ? [...existing] : []
  const failed: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(FILE_REF_RE)) {
    const rawPath = match[2]
    if (seen.has(rawPath)) continue
    seen.add(rawPath)
    if (attachments.length >= MAX_ATTACHMENTS) {
      failed.push(`@${rawPath}（附件数已达上限）`)
      continue
    }
    const att = stageFileRef(rawPath)
    if (att) attachments.push(att)
    else failed.push(`@${rawPath}`)
  }
  return { attachments: attachments.length ? attachments : undefined, failed }
}

function suspendHistory(): void {
  if (suspendedHistory) return
  const editor = editorState()
  if (!editor || !Array.isArray(editor.history)) return
  suspendedHistory = editor.history
  suspendedHistoryIndex = editor.historyIndex
  editor.history = []
  editor.historyIndex = -1
}

function restoreHistory(): void {
  if (!suspendedHistory) return
  const editor = editorState()
  const history = suspendedHistory
  const index = suspendedHistoryIndex
  suspendedHistory = null
  suspendedHistoryIndex = -1
  if (!editor) return
  editor.history = history
  editor.historyIndex = index
}

function paintPanel(fn: () => void): void {
  const previous = paintingSlashMenu
  paintingSlashMenu = true
  try {
    fn()
  } finally {
    paintingSlashMenu = previous
  }
}

function moveToInputEnd(line: string): void {
  const width = 2 + displayWidth(line)
  if (width > 0) write(`\x1b[${width}C`)
}

/** 清掉已占用的面板行，但保留占用空间，避免拖动整屏内容。 */
function eraseSlashMenu(): void {
  if (!isTTY || !slashMenuOpen || !rlRef) return
  const line = rlRef.line
  paintPanel(() => {
    write('\x1b[1B')
    for (let i = 0; i < SLASH_MENU_ROWS; i++) {
      write('\r\x1b[2K')
      if (i < SLASH_MENU_ROWS - 1) write('\x1b[1B')
    }
    write(`\x1b[${SLASH_MENU_ROWS}A\r`)
    moveToInputEnd(line)
  })
}

function closeSlashMenu(): void {
  if (!slashMenuOpen) return
  eraseSlashMenu()
  slashMenuOpen = false
  slashMenuLine = ''
  restoreHistory()
}

/** 首次显示时在输入行下方开出固定高度；位于屏幕底部时由终端自然滚动。 */
function reserveSlashMenu(): void {
  if (!rlRef) return
  suspendHistory()
  paintPanel(() => {
    write('\n'.repeat(SLASH_MENU_ROWS))
    write(`\x1b[${SLASH_MENU_ROWS}A\r`)
    moveToInputEnd(rlRef!.line)
  })
  slashPanelReserved = true
  slashMenuOpen = true
}

function menuLine(row: { label: string; desc: string; selected: boolean }, labelWidth: number): string {
  const prefix = row.selected ? c.cyan('➜ ') : '  '
  const label = padDisplay(row.label, labelWidth)
  return `${prefix}${row.selected ? c.cyan(label) : label}  ${c.dim(row.desc)}`
}

function paintSlashMenu(line: string): void {
  if (!rlRef) return
  const columns = process.stdout.columns || 100
  const menu = buildSlashMenu(line, slashSelected, columns)
  if (!menu) return
  slashSelected = menu.selected

  if (slashMenuOpen) eraseSlashMenu()
  else if (!slashPanelReserved) reserveSlashMenu()
  else {
    slashMenuOpen = true
    suspendHistory()
  }

  const footer = menu.total
    ? `(${menu.page + 1}/${menu.pages})  ↑/↓ 选择 · Tab 补全 · Enter 执行`
    : '(0/0)  无匹配命令，继续输入过滤'

  paintPanel(() => {
    write('\x1b[1B\r')
    for (let i = 0; i < SLASH_MENU_ROWS; i++) {
      write('\x1b[2K')
      const row = menu.rows[i]
      if (row) {
        write(menuLine(row, menu.labelWidth))
      } else if (i === 0 && !menu.rows.length) {
        write(`  ${c.dim('无匹配命令 · 输入 / 查看全部')}`)
      } else if (i === SLASH_MENU_ROWS - 1) {
        write(`  ${c.dim(clipDisplay(footer, Math.max(10, columns - 4)))}`)
      }
      if (i < SLASH_MENU_ROWS - 1) write('\x1b[1B\r')
    }
    write(`\x1b[${SLASH_MENU_ROWS}A\r`)
    moveToInputEnd(line)
  })
}

function updateSlashMenu(): void {
  if (!isTTY || !rlRef || pendingAsk || quitting || runner.isRunning(sessionId)) {
    closeSlashMenu()
    return
  }
  const line = rlRef.line
  // Esc 收起面板后，readline 仍会把那次 Esc 报成 keypress（走这里）；输入没变就不该重新弹出。
  if (slashMenuDismissedLine !== null) {
    if (line === slashMenuDismissedLine) {
      closeSlashMenu()
      return
    }
    slashMenuDismissedLine = null
  }
  const rows = process.stdout.rows || 24
  const columns = process.stdout.columns || 100
  const layoutInvalid = rows < 12 || 2 + displayWidth(line) > columns - 8
  if (layoutInvalid || rlRef.cursor !== line.length || !line.startsWith('/') || /\s/.test(line)) {
    closeSlashMenu()
    // 小窗口/折行会让之前预留的行位置失效，下次必须重新开辟。
    if (layoutInvalid) slashPanelReserved = false
    return
  }
  if (line !== slashMenuLine) {
    slashSelected = 0
    slashMenuLine = line
  }
  paintSlashMenu(line)
}

/** ↑/↓：readline 会先按历史记录改行；下一拍恢复原输入，再移动菜单选择。 */
function moveSlashSelection(key: 'up' | 'down', originalLine: string): void {
  if (!slashMenuOpen || !rlRef) return
  const editor = editorState()
  if (editor && editor.line !== originalLine) {
    editor.line = originalLine
    editor.cursor = originalLine.length
    paintPanel(() => write(`\r\x1b[2K${PROMPT}${originalLine}`))
  }

  const columns = process.stdout.columns || 100
  const menu = buildSlashMenu(originalLine, slashSelected, columns)
  if (menu?.total) {
    slashSelected = key === 'up' ? (slashSelected - 1 + menu.total) % menu.total : (slashSelected + 1) % menu.total
  }
  // readline 已同步重绘过输入行；这里只重画面板一次，不再额外写输入行（否则每键擦写两遍）。
  paintSlashMenu(originalLine)
}

function applySlashPick(menu: SlashMenu | null, line: string, repaint = true): string | null {
  const picked = menu?.selectedName
  if (!menu || !picked || /\s/.test(line)) return null
  const editor = editorState()
  if (!editor) return null
  const next = menu.selectedArgsRequired ? `${picked} ` : picked
  editor.line = next
  editor.cursor = next.length
  if (repaint) paintPanel(() => write(`\r\x1b[2K${PROMPT}${next}`))
  return next
}

/** Tab：不交给 readline 重绘候选，直接把当前高亮项补到输入行（不执行）。 */
function completeSlashSelection(): void {
  if (!slashMenuOpen || !rlRef) return
  const editor = editorState()
  if (!editor) return
  // TERM=dumb 的终端（非 win32）走 readline 的 _ttyWriteDumb：Tab 不经 completer、直接插进行缓冲，
  // 这里把混进来的 \t 剔掉再补全；正常终端下 completer 已返回空，不会出现 \t。
  if (editor.line.includes('\t')) {
    editor.line = editor.line.replace(/\t/g, '')
    editor.cursor = editor.line.length
  }
  const line = editor.line
  const menu = buildSlashMenu(line, slashSelected, process.stdout.columns || 100)
  if (!menu?.selectedName || line === menu.selectedName) {
    // 已是完整命令：readline 仍会把 \t 插进输入行并把光标推到下一制表位，重画一次收回来。
    editor.line = line
    editor.cursor = line.length
    paintPanel(() => write(`\r\x1b[2K${PROMPT}${line}`))
    return
  }
  const next = applySlashPick(menu, line)
  // 已经补成完整命令名：没有可选项了，收起面板；需要参数的停在参数位、同样收起。
  if (next && (menu.selectedArgsRequired || next === menu.selectedName)) closeSlashMenu()
  else updateSlashMenu()
}

/** 回车：把当前高亮命令补全为最终命令；需要参数的命令只停在参数位，不执行。 */
function acceptSlashSelection(): void {
  if (!slashMenuOpen || !rlRef) return
  const line = rlRef.line
  const columns = process.stdout.columns || 100
  const menu = buildSlashMenu(line, slashSelected, columns)
  const picked = menu?.selectedName
  if (!picked || /\s/.test(line) || line === picked) {
    closeSlashMenu()
    return
  }
  // 需要参数：补全后留在输入行，下一次回车才执行。输入行由 line 处理统一重画。
  if (menu?.selectedArgsRequired) {
    closeSlashMenu()
    applySlashPick(menu, line, false)
    // readline 随后仍会 emit 这次回车：在 line 处理里丢弃，只恢复输入行。
    suppressNextLine = true
    return
  }
  const editor = editorState()
  if (!editor) return
  editor.line = picked
  editor.cursor = picked.length
  write(`\r\x1b[2K${PROMPT}${picked}`)
}

/** 所有提示符恢复都走这里：先清理命令面板，再让 readline 重绘输入行。 */
function currentPromptMode(): 'login' | 'key' | 'ask' | 'normal' {
  if (loginPicker) return 'login'
  if (loginPendingKey) return 'key'
  if (pendingAsk) return 'ask'
  return 'normal'
}

function promptWidthForMode(mode: 'login' | 'key' | 'ask' | 'normal'): number {
  if (mode === 'key') return 10
  if (mode === 'ask') return 5
  return 2
}

/** 按名字在 readline 原型链上找内部符号（名字在不同小版本间不变，位置会变）。 */
function readlineSymbol(name: string): symbol | undefined {
  let proto: object | null = Object.getPrototypeOf(readline.Interface.prototype)
  while (proto && proto !== Object.prototype) {
    const found = Object.getOwnPropertySymbols(proto).find((symbol) => String(symbol) === name)
    if (found) return found
    proto = Object.getPrototypeOf(proto)
  }
  return undefined
}

/** readline 内部的 setLine：它会把含换行的缓冲标记成多行，续行加「| 」前缀，并按行维护光标位置。 */
const RL_SET_LINE = readlineSymbol('Symbol(_setLine)')

/** 兜底：拿不到 readline 内部方法时自己按 \r\n 重画（readline 会把续行接在上一行末尾）。 */
function paintDraftLine(line: string): void {
  paintPanel(() => write(`\r\x1b[2K${rlRef?.getPrompt() ?? PROMPT}${line.replace(/\n/g, '\r\n')}`))
}

/**
 * 把整行草稿写回编辑器并重画。交给 readline 的 setLine 时，多行草稿的续行与历史回溯里的多行条目
 * 长得一样（「| 」前缀），后续的退格 / 左右移动也由 readline 自己按行计算光标。
 */
function restoreDraft(line: string, cursor = line.length): void {
  const editor = editorState()
  if (!editor) return
  if (RL_SET_LINE) {
    ;(rlRef as unknown as Record<symbol, (value: string) => void>)[RL_SET_LINE](line)
    editor.cursor = cursor
    // 调用前已经用转义序列把光标收回输入首行，readline 记的行号要跟着归零，否则重画会多挪几行。
    ;(rlRef as unknown as { prevRows?: number }).prevRows = 0
    // 必须保留光标：prompt() 默认把 cursor 归零，多行草稿会被当成从行首编辑。
    rlRef?.prompt(true)
    return
  }
  editor.line = line
  editor.cursor = cursor
  paintDraftLine(line)
}

function replPrompt(): void {
  if (!isTTY || quitting || stdinClosed) return
  closeSlashMenu()
  const mode = currentPromptMode()
  // 后台会话结束、ask 队列恢复、命令队列收尾都可能尝试重画；没有变化时不重复输出。
  if (promptVisible && promptMode === mode) return
  if (promptVisible && promptMode && rlRef) {
    // ask 超时/失效这类路径没有新输出就把提示符类型换掉；先清旧行，避免同Line拼接。
    clearInputEcho(rlRef.line, promptWidthForMode(promptMode))
    promptVisible = false
    promptMode = ''
  }
  if (mode === 'login') {
    rlRef?.prompt()
    promptVisible = true
    promptMode = mode
    paintLoginPicker()
    return
  }
  if (mode === 'key') {
    rlRef?.prompt()
    promptVisible = true
    promptMode = mode
    return
  }
  // 当前会话还在跑时不要抢着画输入行（ask 需要回答提示符是例外）。
  if (mode === 'normal' && runner.isRunning(sessionId)) return
  slashPanelReserved = false
  // 保留光标：粘贴合并 / 多行草稿回来时缓冲区里已有内容，归零会把光标跳到行首。
  rlRef?.prompt(true)
  promptVisible = true
  promptMode = mode
}

/* ---------------- 登录选择器（服务商 → 认证方式 → 模型） ---------------- */

type LoginPickerStep = 'provider' | 'auth' | 'model'
type LoginAuthKind = 'oauth' | 'apiKey' | 'existing'

interface LoginPickerItem {
  kind: LoginPickerStep
  label: string
  hint?: string
  status?: string
  tone?: 'ok' | 'warn'
  profileId?: string
  auth?: LoginAuthKind
  modelId?: string
}

interface LoginPickerState {
  step: LoginPickerStep
  items: LoginPickerItem[]
  selected: number
  query: string
  profileId?: string
}

/** 选择器固定高度：标题 + 6 条候选 + 操作栏。 */
const LOGIN_MENU_ROWS = 8
const LOGIN_MENU_VISIBLE = LOGIN_MENU_ROWS - 2

interface MaskableReadline {
  _writeToOutput?: (this: MaskableReadline, s: string) => void
}

let maskedReadline: MaskableReadline | null = null
let maskedWriteOriginal: ((this: MaskableReadline, s: string) => void) | null = null

function clearEditorLine(): void {
  const editor = editorState()
  if (!editor) return
  editor.line = ''
  editor.cursor = 0
}

function filteredLoginItems(): LoginPickerItem[] {
  if (!loginPicker) return []
  const query = loginPicker.query.trim().toLowerCase()
  if (!query) return loginPicker.items
  return loginPicker.items.filter((item) =>
    `${item.label} ${item.hint ?? ''} ${item.status ?? ''} ${item.profileId ?? ''} ${item.modelId ?? ''}`
      .toLowerCase()
      .includes(query)
  )
}

function loginProviderLabel(profileId: string): string {
  return loginProviderById(profileId)?.label ?? config.profileById(profileId)?.label ?? profileId
}

function providerPickerItems(): LoginPickerItem[] {
  const current = currentBinding()
  const items: LoginPickerItem[] = []
  const seen = new Set<string>()
  const add = (profileId: string, label: string): void => {
    if (seen.has(profileId)) return
    seen.add(profileId)
    const status = credentialStatus(profileId)
    items.push({
      kind: 'provider',
      profileId,
      label,
      hint: current.profileId === profileId ? '当前' : undefined,
      status: status.configured ? '已配置' : '未配置',
      tone: status.configured ? 'ok' : 'warn'
    })
  }
  for (const preset of PRESETS) add(preset.id, preset.label)
  for (const profile of config.load().profiles) add(profile.id, profile.label)
  return items
}

function openLoginProviderPicker(): boolean {
  const rows = process.stdout.rows || 24
  if (!isTTY || !process.stdin.isTTY || rows < 14 || runner.isRunning(sessionId)) return false
  const current = currentBinding()
  const items = providerPickerItems()
  const selected = Math.max(
    0,
    items.findIndex((item) => item.profileId === current.profileId)
  )
  loginPicker = { step: 'provider', items, selected, query: '' }
  clearEditorLine()
  return true
}

function openLoginAuthPicker(profileId: string): void {
  const profile = config.profileById(profileId)
  const loginProvider = loginProviderById(profileId)
  const preset = presetById(profileId)
  const oauth = Boolean(
    loginProvider?.oauth || profile?.protocol === 'responses' || preset?.protocol === 'responses'
  )
  const status = credentialStatus(profileId)
  const items: LoginPickerItem[] = []
  if (oauth) {
    items.push({
      kind: 'auth',
      profileId,
      auth: 'oauth',
      label: '账号登录',
      hint: '浏览器 OAuth',
      status: status.configured ? '已登录' : '未登录',
      tone: status.configured ? 'ok' : 'warn'
    })
  }
  if (!oauth) {
    items.push({
      kind: 'auth',
      profileId,
      auth: 'apiKey',
      label: 'API Key 登录',
      hint: status.configured ? '替换现有 Key' : '输入 API Key',
      status: status.configured ? '已配置' : '未配置',
      tone: status.configured ? 'ok' : 'warn'
    })
  }
  if (status.configured) {
    items.push({
      kind: 'auth',
      profileId,
      auth: 'existing',
      label: '使用已保存凭据并选择模型',
      hint: status.text,
      status: '可用',
      tone: 'ok'
    })
  }
  loginPicker = { step: 'auth', profileId, items, selected: 0, query: '' }
  clearEditorLine()
  replPrompt()
}

function openLoginModelPicker(profileId: string): void {
  if (runner.isRunning(sessionId)) {
    write(
      `  ${c.yellow('凭据已保存；当前任务仍在运行，任务结束后可用 /login ' + profileId + ' 选择模型。')}\n`
    )
    return
  }
  const models = providerModels(profileId)
  if (!models.length) {
    closeLoginPanel()
    loginPicker = null
    clearEditorLine()
    write(`  ${c.dim(`「${loginProviderLabel(profileId)}」暂无候选模型；可用 /login ${profileId} <模型名> 直接绑定。`)}\n`)
    replPrompt()
    return
  }
  const current = currentBinding()
  const selected = Math.max(
    0,
    models.findIndex((model) => current.profileId === profileId && current.modelId === model)
  )
  loginPicker = {
    step: 'model',
    profileId,
    items: models.map((model) => ({
      kind: 'model',
      profileId,
      modelId: model,
      label: model,
      hint: current.profileId === profileId && current.modelId === model ? '当前' : undefined,
      status: '可绑定',
      tone: current.profileId === profileId && current.modelId === model ? 'ok' : 'warn'
    })),
    selected,
    query: ''
  }
  clearEditorLine()
  replPrompt()
}

function reserveLoginPanel(): void {
  if (!rlRef) return
  suspendHistory()
  paintPanel(() => {
    write('\n'.repeat(LOGIN_MENU_ROWS))
    write(`\x1b[${LOGIN_MENU_ROWS}A\r`)
    moveToInputEnd(rlRef!.line)
  })
  loginPanelReserved = true
  loginPanelOpen = true
}

function closeLoginPanel(): void {
  if (!loginPanelOpen) {
    loginPanelReserved = false
    return
  }
  paintPanel(() => {
    write('\x1b[1B')
    for (let i = 0; i < LOGIN_MENU_ROWS; i++) {
      write('\r\x1b[2K')
      if (i < LOGIN_MENU_ROWS - 1) write('\x1b[1B')
    }
    write(`\x1b[${LOGIN_MENU_ROWS}A\r\x1b[2K`)
  })
  loginPanelOpen = false
  loginPanelReserved = false
  restoreHistory()
}

function loginItemLine(item: LoginPickerItem, selected: boolean, columns: number): string {
  const labelWidth = Math.min(34, Math.max(18, Math.floor(columns * 0.34)))
  const prefix = selected ? c.cyan('➜ ') : '  '
  const label = padDisplay(clipDisplay(item.label, labelWidth), labelWidth)
  const detailPlain = [item.hint, item.status].filter(Boolean).join(' · ')
  const detailWidth = Math.max(0, columns - labelWidth - 6)
  const detailText = clipDisplay(detailPlain, detailWidth)
  const detail =
    item.tone === 'ok' ? c.green(detailText) : item.tone === 'warn' ? c.yellow(detailText) : c.dim(detailText)
  return `${prefix}${selected ? c.cyan(label) : label}  ${detail}`
}

function paintLoginPicker(): void {
  if (!loginPicker || !rlRef || !isTTY) return
  const columns = process.stdout.columns || 100
  const rows = process.stdout.rows || 24
  if (rows < 12 || 2 + displayWidth(rlRef.line) > columns - 8) {
    // 输入折行/窗口过矮会让固定行面板坐标失效；直接取消，避免残影和光标漂移。
    loginPicker = null
    closeLoginPanel()
    clearEditorLine()
    rlRef.setPrompt(PROMPT)
    write(`  ${c.yellow('终端空间不足，登录选择器已关闭。')}\n`)
    replPrompt()
    return
  }
  const query = rlRef.line.trim()
  if (query !== loginPicker.query) {
    loginPicker.query = query
    loginPicker.selected = 0
  }
  const items = filteredLoginItems()
  loginPicker.selected = items.length
    ? ((loginPicker.selected % items.length) + items.length) % items.length
    : 0
  if (!loginPanelOpen) {
    if (!loginPanelReserved) reserveLoginPanel()
    else {
      loginPanelOpen = true
      suspendHistory()
    }
  }

  // 认证方式/模型通常少于 6 项，收紧列表，避免中间出现大片空白。
  const slots =
    loginPicker.step === 'provider'
      ? LOGIN_MENU_VISIBLE
      : Math.min(loginPicker.step === 'auth' ? 3 : LOGIN_MENU_VISIBLE, Math.max(1, items.length))
  const page = Math.floor(loginPicker.selected / slots)
  const pages = Math.max(1, Math.ceil(items.length / slots))
  const visible = items.slice(page * slots, (page + 1) * slots)
  const title =
    loginPicker.step === 'provider'
      ? '选择要配置的服务商'
      : loginPicker.step === 'auth'
        ? `选择认证方式 · ${loginProviderLabel(loginPicker.profileId ?? '')}`
        : `选择模型 · ${loginProviderLabel(loginPicker.profileId ?? '')}`
  const filterHint = loginPicker.step === 'auth' ? '' : `  ${c.dim('输入可过滤')}`
  const footerLeft = '↑↓ 选择 · Enter 确认 · Esc/Ctrl+C 取消'
  const footerRight = items.length
    ? `(${loginPicker.selected + 1}/${items.length})${pages > 1 ? ` · ${page + 1}/${pages}P` : ''}`
    : '(0/0)'

  paintPanel(() => {
    // 标题
    write(`\x1b[1B\r\x1b[2K  ${c.bold(clipDisplay(title, Math.max(10, columns - 16)))}${filterHint}`)
    // 候选
    for (let i = 0; i < slots; i++) {
      write('\x1b[1B\r\x1b[2K')
      const item = visible[i]
      if (item) {
        write(loginItemLine(item, page * slots + i === loginPicker!.selected, columns))
      } else if (i === 0 && !items.length) {
        write(`  ${c.dim('无匹配项 · 修改输入或按 Esc 取消')}`)
      }
    }
    // 操作栏
    const gap = Math.max(1, columns - 4 - displayWidth(footerLeft) - displayWidth(footerRight))
    write('\x1b[1B\r\x1b[2K')
    write(`  ${c.dim(footerLeft)}${' '.repeat(gap)}${c.dim(footerRight)}`)
    // 余下预留行清空，保持输入行位置稳定
    for (let i = slots + 2; i < LOGIN_MENU_ROWS; i++) {
      write('\x1b[1B\r\x1b[2K')
    }
    write(`\x1b[${LOGIN_MENU_ROWS}A\r`)
    moveToInputEnd(rlRef!.line)
  })
}

function moveLoginSelection(key: 'up' | 'down', originalLine: string): void {
  if (!loginPicker || !rlRef) return
  const editor = editorState()
  if (editor && editor.line !== originalLine) {
    editor.line = originalLine
    editor.cursor = originalLine.length
    paintPanel(() => write(`\r\x1b[2K${PROMPT}${originalLine}`))
  }
  loginPicker.query = originalLine.trim()
  const items = filteredLoginItems()
  if (items.length) {
    loginPicker.selected =
      key === 'up'
        ? (loginPicker.selected - 1 + items.length) % items.length
        : (loginPicker.selected + 1) % items.length
  }
  paintLoginPicker()
}

/** 任务运行期间允许继续输入排队，但不把 readline 回显混进流式输出。 */
function installRunningEchoFilter(): void {
  const rl = rlRef as unknown as MaskableReadline | null
  if (!isTTY || !rl || typeof rl._writeToOutput !== 'function') return
  const original = rl._writeToOutput
  rl._writeToOutput = function (s: string): void {
    if (runner.isRunning(sessionId) && !pendingAsk && !loginPendingKey && !loginPicker) return
    original.call(this, s)
  }
}

function enableKeyMask(): void {
  const rl = rlRef as unknown as MaskableReadline | null
  if (!rl || typeof rl._writeToOutput !== 'function') return
  maskedReadline = rl
  maskedWriteOriginal = rl._writeToOutput
  rl._writeToOutput = function (s: string): void {
    if (!loginPendingKey || !s || s.includes('\n') || s.includes('\r') || s.startsWith('\x1b')) {
      maskedWriteOriginal?.call(rl, s)
      return
    }
    const prompt = 'API Key › '
    if (s.startsWith(prompt)) {
      maskedWriteOriginal?.call(rl, prompt + '*'.repeat(displayWidth(s.slice(prompt.length))))
    } else {
      maskedWriteOriginal?.call(rl, '*'.repeat(displayWidth(s)))
    }
  }
}

function disableKeyMask(): void {
  if (!maskedReadline || !maskedWriteOriginal) return
  maskedReadline._writeToOutput = maskedWriteOriginal
  maskedReadline = null
  maskedWriteOriginal = null
}

function beginLoginKey(profileId: string): boolean {
  if (runner.isRunning(sessionId)) {
    write(`  ${c.yellow('当前任务仍在运行；为避免输出与 Key 输入交错，请任务结束后再配置 Key。')}\n`)
    return false
  }
  clearEditorLine()
  // 先输出提示，再进入 pending 状态；write 看到 pending 会主动收起输入态。
  write(`\n  ${c.dim(`输入「${loginProviderLabel(profileId)}」的 API Key；输入不回显，Esc 取消。`)}\n`)
  loginPendingKey = { profileId }
  suspendHistory()
  rlRef?.setPrompt('API Key › ')
  enableKeyMask()
  replPrompt()
  return true
}

function dismissLoginKeyInput(): void {
  if (!loginPendingKey) return
  loginPendingKey = null
  disableKeyMask()
  restoreHistory()
  rlRef?.setPrompt(PROMPT)
  clearEditorLine()
}

function dismissLoginPicker(): void {
  if (!loginPicker) return
  loginPicker = null
  closeLoginPanel()
  clearEditorLine()
}

function cancelLoginPicker(message = '已取消'): void {
  if (!loginPicker && !loginPendingKey) return
  loginPicker = null
  loginPendingKey = null
  disableKeyMask()
  restoreHistory()
  closeLoginPanel()
  clearEditorLine()
  rlRef?.setPrompt(PROMPT)
  if (message) write(`  ${c.dim(message)}\n`)
  replPrompt()
}

async function completeLoginOAuth(profileId: string): Promise<void> {
  await oauthLogin(profileId)
  if (credentialStatus(profileId).configured) openLoginModelPicker(profileId)
  else replPrompt()
}

function submitLoginKey(raw: string): void {
  const pending = loginPendingKey
  if (!pending) return
  loginPendingKey = null
  disableKeyMask()
  restoreHistory()
  rlRef?.setPrompt(PROMPT)
  clearEditorLine()
  const key = raw.trim()
  if (!key) {
    write(`  ${c.dim('未输入 Key，已取消。')}\n`)
    replPrompt()
    return
  }
  if (setLoginKey(pending.profileId, key)) openLoginModelPicker(pending.profileId)
  else replPrompt()
}

function submitLoginPicker(raw: string): void {
  if (!loginPicker) return
  const picker = loginPicker
  if (raw !== picker.query) {
    picker.query = raw
    picker.selected = 0
  }
  const items = filteredLoginItems()
  if (!items.length) {
    picker.query = ''
    picker.selected = 0
    clearEditorLine()
    replPrompt()
    return
  }
  const item = items[picker.selected]
  if (!item) return

  if (picker.step === 'provider') {
    openLoginAuthPicker(item.profileId!)
    return
  }
  if (picker.step === 'model') {
    const profileId = picker.profileId ?? item.profileId
    closeLoginPanel()
    loginPicker = null
    clearEditorLine()
    if (profileId && item.modelId) bindSessionModel(profileId, item.modelId)
    replPrompt()
    return
  }

  // auth
  if (item.auth === 'existing') {
    openLoginModelPicker(picker.profileId!)
    return
  }
  if (item.auth === 'oauth') {
    const profileId = picker.profileId!
    closeLoginPanel()
    loginPicker = null
    clearEditorLine()
    void completeLoginOAuth(profileId)
    return
  }
  if (item.auth === 'apiKey') {
    const profileId = picker.profileId!
    closeLoginPanel()
    loginPicker = null
    clearEditorLine()
    beginLoginKey(profileId)
  }
}

/** 解析 /logout 的档案参数：不传时优先 openai-codex，其次当前激活档案 */
function oauthProfileId(arg: string | undefined): string {
  if (arg) return normalizeLoginProvider(arg)
  const cfg = config.load()
  return config.profileById('openai-codex') ? 'openai-codex' : cfg.activeProfileId
}

/** 正在等待浏览器的 OAuth 登录；Ctrl+C 只取消登录，不退出 CLI。 */
let activeLogin: LoginHandle | null = null

/** OAuth 登录：授权 URL 直接打印（多数终端可点击），本地回调服务等浏览器带回 code 换 token */
async function runLogin(): Promise<{ accessToken: string; refreshToken: string; expiresAt?: number; account?: string }> {
  if (activeLogin) throw new Error('已有一次浏览器登录正在等待，先 Ctrl+C 取消或完成当前登录。')
  const login = startLogin({
    timeoutMs: 300_000,
    open: (url) => {
      write(`  ${c.cyan('请在浏览器打开并完成授权：')}\n  ${c.dim(url)}\n  ${c.dim('（本地回调端口 1455，登录成功后自动继续；Ctrl+C 取消）')}\n`)
    }
  })
  activeLogin = login
  try {
    return await login.promise
  } finally {
    if (activeLogin === login) activeLogin = null
  }
}

/**
 * ask 工具在终端里的落点：模型反问时打印问题与候选，下一行输入即为答案。
 * 桌面版由渲染层弹卡片（ipc.ts 绑定同一对投递器）；不绑定的话 ask 在 CLI 里永远返回
 * "提问通道不可用（界面未就绪）"，而系统提示词照样向模型宣传这个工具。
 */
function presentNextAsk(): void {
  if (pendingAsk || pendingElicit || quitting) return
  const index = askQueue.findIndex((ask) => ask.sessionId === sessionId)
  if (index < 0) return
  const [ask] = askQueue.splice(index, 1)
  pendingAsk = ask
  write(`\n  ${c.cyan('? ')}${terminalSafe(ask.question)}\n`)
  ask.options.forEach((o, i) => write(`    ${c.bold(String(i + 1))}. ${terminalSafe(o)}\n`))
  write(`  ${c.dim('输入编号选择，或直接输入你的回答（Ctrl+C 中止任务）')}\n`)
  rlRef?.setPrompt(c.cyan('答 › '))
  replPrompt()
}

function bindAskBridge(): void {
  bindAskDelivery(({ sessionId: askedSession, callId, question, options }) => {
    askQueue.push({ sessionId: askedSession, callId, question, options })
    if (askedSession === sessionId) presentNextAsk()
    else write(`  ${c.dim(`会话 ${askedSession} 有提问等待回答，/switch 后处理。`)}\n`)
  })
  // 超时 / 中止 / 已回答都会走到这里：只移除对应提问，不误伤其他会话。
  bindAskCloseDelivery(({ callId }) => {
    const queued = askQueue.findIndex((ask) => ask.callId === callId)
    if (queued >= 0) askQueue.splice(queued, 1)
    if (pendingAsk?.callId !== callId) return
    pendingAsk = null
    rlRef?.setPrompt(PROMPT)
    presentNextAsk()
    presentNextElicit()
    if (!pendingAsk && !pendingElicit) replPrompt()
  })
}

/** 审批类选项的常见别名：让 yes / y / 允许 / allow 这类自由文本也能被正确识别。 */
const ASK_YES_WORDS = new Set(['y', 'yes', 'allow', 'ok', '好', '是', '允许', '同意', '执行', '继续'])
const ASK_NO_WORDS = new Set(['n', 'no', 'deny', 'reject', 'cancel', '否', '不', '拒绝', '取消', '不执行', '停止'])

/** 把用户输入映射到选项下标：编号 → 原文（忽略大小写）→ yes/no 别名 → -1（按自由文本处理） */
function resolveAskOption(options: string[], text: string): number {
  const raw = text.trim()
  if (!raw) return -1
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1
  const lower = raw.toLowerCase()
  const exact = options.findIndex((option) => option.trim().toLowerCase() === lower)
  if (exact >= 0) return exact
  // yes / no 别名要先于子串匹配（否则 "y" 会先命中 "Deny"）：
  // 只认以该词开头的选项（如 "Allow once"）；选项顺序由模型任意排，不做首项=允许/末项=拒绝的猜测，
  // 猜错会把拒绝当成允许；匹配不到就返回 -1，由调用方按自由文本原样交给模型。
  const yesAlias = ASK_YES_WORDS.has(lower)
  if (yesAlias || ASK_NO_WORDS.has(lower)) {
    return options.findIndex((option) => option.trim().toLowerCase().startsWith(lower))
  }
  return options.findIndex((option) => option.toLowerCase().includes(lower))
}

/** 把一行输入当作 ask 的回答：编号 / 选项原文 / yes-no 别名 → 选编号，其余 = 自由文本 */
function answerPendingAsk(ask: CliAsk, text: string): void {
  pendingAsk = null
  rlRef?.setPrompt(PROMPT)
  const index = resolveAskOption(ask.options, text)
  if (!answerAsk(ask.callId, index, index >= 0 ? ask.options[index] ?? '' : text)) {
    write(`  ${c.dim('（该提问已失效）')}\n`)
  }
  // 同一会话可能还有并行子任务提交的提问。
  presentNextAsk()
  presentNextElicit()
  // 没有下一条提问时不 prompt：工具结果会继续本轮对话，run_end 会恢复提示符。
}

/**
 * MCP elicitation 在终端里的落点：表头 + 字段逐个提示（顺序填写，语义上仍是一次性表单）。
 * 桌面版由渲染层弹一次性表单卡片；CLI 绑定同一对投递器，两条路径共用主进程的 pending map。
 */
function presentNextElicit(): void {
  if (pendingElicit || pendingAsk || quitting) return
  const index = elicitQueue.findIndex((item) => item.sessionId === sessionId)
  if (index < 0) return
  const [req] = elicitQueue.splice(index, 1)
  pendingElicit = req
  elicitIndex = 0
  elicitValues = {}
  write(`\n  ${c.cyan('▣ ')}MCP server「${terminalSafe(req.server)}」请求补充输入\n`)
  if (req.message) write(`    ${terminalSafe(req.message)}\n`)
  presentElicitField()
}

/** 打印当前字段的提示（最后一个字段填完后由提交逻辑收尾） */
function presentElicitField(): void {
  const req = pendingElicit
  if (!req) return
  if (elicitIndex >= req.fields.length) {
    // 无字段的请求只剩确认步：回车接受，输入“取消”拒绝
    write(`  ${c.dim('回车确认继续，输入“取消”拒绝（Ctrl+C 中止任务）')}\n`)
    rlRef?.setPrompt(c.cyan('答 › '))
    replPrompt()
    return
  }
  const field = req.fields[elicitIndex]
  write(`\n  ${c.cyan('□ ')}${terminalSafe(field.name)}${field.required ? c.red('（必填）') : ''}${c.dim(` [${elicitIndex + 1}/${req.fields.length}]`)}\n`)
  if (field.description) write(`    ${c.dim(terminalSafe(field.description))}\n`)
  if (field.options?.length) {
    field.options.forEach((o, i) => write(`    ${c.bold(String(i + 1))}. ${terminalSafe(o)}\n`))
    write(`  ${c.dim('输入编号选择，或直接输入自定义值')}\n`)
  } else {
    write(`  ${c.dim(field.required ? '必填，请输入内容' : '可留空跳过；输入“取消”拒绝整个表单')}\n`)
  }
  rlRef?.setPrompt(c.cyan('填 › '))
  replPrompt()
}

/** 把一行输入记入当前字段；填完最后一个字段时统一提交整个表单 */
function answerPendingElicit(text: string): void {
  const req = pendingElicit
  if (!req) return
  const finish = (action: 'accept' | 'decline', content?: Record<string, string>): void => {
    pendingElicit = null
    rlRef?.setPrompt(PROMPT)
    if (!answerMcpElicit(req.callId, action, content)) write(`  ${c.dim('（该请求已失效）')}\n`)
    presentNextAsk()
    presentNextElicit()
    if (!pendingAsk && !pendingElicit) replPrompt()
  }
  if (text === '取消' || text === 'cancel') {
    finish('decline')
    return
  }
  // 无字段确认步：任何非空输入都按确认处理
  if (elicitIndex >= req.fields.length) {
    finish('accept', {})
    return
  }
  const field = req.fields[elicitIndex]
  let value = text
  if (field.options?.length) {
    const n = Number(text)
    if (Number.isInteger(n) && n >= 1 && n <= field.options.length) value = field.options[n - 1] ?? text
  }
  if (!value && field.required) {
    write(`  ${c.dim('必填项不能为空，请重新输入（输入“取消”可拒绝整个表单）')}\n`)
    rlRef?.setPrompt(c.cyan('填 › '))
    replPrompt()
    return
  }
  if (value) elicitValues[field.name] = value
  elicitIndex++
  if (elicitIndex < req.fields.length) {
    presentElicitField()
    return
  }
  finish('accept', elicitValues)
}

/** MCP elicitation 桥：注册反向请求 handler + 绑定终端投递器（与 ask 桥同构） */
function bindElicitBridge(): void {
  mcpHost.setElicitationHandler(async (server, params) => {
    const message = typeof params.message === 'string' ? params.message : 'MCP server 请求补充输入'
    const fields = fieldsFromSchema(params.requestedSchema)
    const answer = await elicit({ sessionId, server, message, fields })
    return answer.action === 'accept' ? { action: 'accept', content: answer.content ?? {} } : { action: 'decline' }
  })
  bindElicitDelivery(({ sessionId: askedSession, callId, server, message, fields }) => {
    elicitQueue.push({ sessionId: askedSession, callId, server, message, fields })
    if (askedSession === sessionId) presentNextElicit()
    else write(`  ${c.dim(`会话 ${askedSession} 有 MCP 表单等待填写，/switch 后处理。`)}\n`)
  })
  bindElicitCloseDelivery(({ callId }) => {
    const queued = elicitQueue.findIndex((item) => item.callId === callId)
    if (queued >= 0) elicitQueue.splice(queued, 1)
    if (pendingElicit?.callId !== callId) return
    pendingElicit = null
    rlRef?.setPrompt(PROMPT)
    presentNextAsk()
    presentNextElicit()
    if (!pendingAsk && !pendingElicit) replPrompt()
  })
}

function currentView(): { model: string; thinking: string; title: string } {
  const cfg = config.load()
  const meta = sessions.meta(sessionId)
  const profile = (meta.profileId ? config.profileById(meta.profileId) : undefined) ?? config.activeProfile()
  const model = meta.model?.trim() || cfg.model || '（未选择）'
  const thinking = meta.thinking ?? cfg.thinking
  return { model: `${profile.label} · ${model}`, thinking, title: sessions.view(sessionId).title }
}

interface ModelChoice {
  profileId: string
  profileLabel: string
  modelId: string
}

const MAX_MODEL_CHOICES = 30

function currentBinding(): { profileId: string; profileLabel: string; modelId: string } {
  const cfg = config.load()
  const meta = sessions.meta(sessionId)
  const profile = (meta.profileId ? config.profileById(meta.profileId) : undefined) ?? config.activeProfile()
  return {
    profileId: profile.id,
    profileLabel: profile.label,
    modelId: meta.model?.trim() || cfg.model || ''
  }
}

/** 重新扫描用户/项目提示模板，并同步到斜杠命令面板。项目模板只对确认过审批模式的项目加载。 */
function reloadPromptTemplates(announce = false): number {
  const cwd = sessions.meta(sessionId).cwd || ''
  const trusted = projectResourcesAllowed(cwd)
  const result = loadPromptTemplates({ userDir: getDataDir(), projectDir: trusted ? cwd : '' })
  const reserved = new Set(builtinCommandNames())
  const warnings = [...result.warnings]
  const accepted: PromptTemplate[] = []
  for (const template of result.templates) {
    if (reserved.has(templateCommandName(template))) {
      warnings.push(`模板 ${template.filePath} 与内置命令同名，已忽略`)
      continue
    }
    accepted.push(template)
  }
  promptTemplates = accepted
  promptTemplateWarnings = warnings
  setExtraCommands(
    promptTemplates.map((template) => ({
      name: templateCommandName(template),
      usage: templateUsage(template),
      desc: `${short(template.description, 60)}（模板）`
    }))
  )
  if (announce) {
    write(`  ${c.green('提示模板已重载')} · ${promptTemplates.length} 个\n`)
    for (const warning of promptTemplateWarnings) write(`  ${c.yellow('!')} ${terminalSafe(warning)}\n`)
  }
  return promptTemplates.length
}

function modelChoices(): ModelChoice[] {
  const cfg = config.load()
  const current = currentBinding()
  const out: ModelChoice[] = []
  const seen = new Set<string>()
  const add = (profileId: string, profileLabel: string, modelId: string): void => {
    const key = `${profileId}/${modelId}`
    if (!modelId || seen.has(key) || out.length >= MAX_MODEL_CHOICES) return
    seen.add(key)
    out.push({ profileId, profileLabel, modelId })
  }

  // 当前模型排第一：即使不在缓存的模型目录里，也能立即看到并重新选择。
  add(current.profileId, current.profileLabel, current.modelId)
  // 首次使用的 CLI 还没有 /models 缓存，内置候选保证 z.ai / DeepSeek 可直接选。
  for (const provider of LOGIN_PROVIDER_PRESETS) {
    if (provider.oauth) continue
    for (const modelId of provider.models) add(provider.profileId, provider.label, modelId)
  }
  for (const profile of cfg.profiles) {
    for (const model of profile.models ?? []) add(profile.id, profile.label, model.id)
  }
  return out
}

/** 选中内置服务商时按需创建档案；已有档案（含 Key）保持不变。 */
function ensureLoginProfile(profileId: string): StoredProfile | undefined {
  const existing = config.profileById(profileId)
  if (existing) return existing
  const provider = loginProviderById(profileId)
  const preset = presetById(profileId)
  if (!provider && !preset) return undefined
  try {
    config.patch({
      profiles: [
        {
          id: profileId,
          models: (provider?.models ?? []).map((id) => ({ id }))
        }
      ]
    })
  } catch (err) {
    write(`${c.red('创建档案失败：' + (err as Error).message)}\n`)
    return undefined
  }
  return config.profileById(profileId)
}

function credentialStatus(profileId: string): { configured: boolean; text: string } {
  const profile = config.profileById(profileId)
  if (!profile) return { configured: false, text: '未配置凭据' }
  if (config.oauthFor(profileId)) return { configured: true, text: 'OAuth 已登录' }
  const key = config.apiKeyFor(profileId)
  if (key.key) return { configured: true, text: key.source === 'env' ? '环境变量 Key' : 'Key 已配置' }
  return { configured: false, text: '未配置凭据' }
}

function providerModels(profileId: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (modelId: string): void => {
    if (!modelId || seen.has(modelId)) return
    seen.add(modelId)
    out.push(modelId)
  }
  for (const modelId of loginProviderById(profileId)?.models ?? []) add(modelId)
  for (const model of config.profileById(profileId)?.models ?? []) add(model.id)
  const current = currentBinding()
  if (current.profileId === profileId) add(current.modelId)
  return out
}

function bindSessionModel(profileId: string, rawModel: string): boolean {
  const profile = ensureLoginProfile(profileId)
  if (!profile) {
    write(`${c.red('档案不存在：' + profileId)}（/login 查看可用服务商）\n`)
    return false
  }
  const model = rawModel.trim()
  if (!model) {
    write('用法：/login model <档案id> <模型名>\n')
    return false
  }
  try {
    sessions.setModel(sessionId, profile.id, model)
    write(`${c.green('本会话模型已绑定为')} ${currentView().model}\n`)
    const status = credentialStatus(profile.id)
    if (!status.configured) {
      write(`${c.yellow('提示：')}${profile.label} 尚未配置凭据，调用模型前请执行 /login ${profile.id} key <API Key>，或在桌面端设置。\n`)
    }
    return true
  } catch (err) {
    write(`${c.red((err as Error).message)}\n`)
    return false
  }
}

function scrubSecretFromHistory(secret: string): void {
  const scrub = (): void => {
    const editor = editorState()
    if (!editor || !Array.isArray(editor.history)) return
    let changed = false
    for (let i = editor.history.length - 1; i >= 0; i--) {
      const value = editor.history[i]
      if (!value?.includes(secret)) continue
      editor.history.splice(i, 1)
      changed = true
    }
    if (changed) editor.historyIndex = -1
  }
  scrub()
  setImmediate(scrub)
}

function setLoginKey(profileId: string, rawKey: string): boolean {
  const key = rawKey.trim()
  if (!key) {
    write(`用法：/login ${profileId} key <API Key>\n`)
    return false
  }
  const profile = ensureLoginProfile(profileId)
  if (!profile) {
    write(`${c.red('档案不存在：' + profileId)}\n`)
    return false
  }
  try {
    // 覆盖前先看存档里原本是什么：桌面版写的是 enc: 密文，终端版这一写就会把它替换掉
    const previousCipher = config.profileById(profile.id)?.apiKey ?? ''
    config.patch({ profiles: [{ id: profile.id, apiKey: key }] })
    scrubSecretFromHistory(key)
    write(`${c.green('已保存凭据')}：${profile.label}\n`)
    // keyProtected 由 store 的 SecretBox 能力决定：终端版（fallbackSecretBox）恒为 false
    const protectedByStore = config.profileById(profile.id)?.keyProtected === true
    if (protectedByStore) {
      write(c.dim('Key 已加密保存在本机档案（系统密钥链保护）；终端历史中的敏感输入已尝试清除。\n'))
    } else {
      write(
        c.dim('Key 已保存到本机档案（终端版仅本地混淆，建议在桌面版重填以获得系统密钥链保护）；终端历史中的敏感输入已尝试清除。\n')
      )
      if (previousCipher.startsWith('enc:')) write(c.yellow('注意：原桌面密文已被替换，桌面版需要重新填写该档案的 Key。\n'))
    }
    return true
  } catch (err) {
    write(`${c.red('保存 Key 失败：' + (err as Error).message)}\n`)
    return false
  }
}

interface LoginChoice {
  kind: 'oauth' | 'model'
  profileId: string
  profileLabel: string
  modelId?: string
}

function loginChoices(): LoginChoice[] {
  const oauthPreset = loginProviderById('openai-codex')
  const out: LoginChoice[] = [
    {
      kind: 'oauth',
      profileId: 'openai-codex',
      profileLabel: oauthPreset?.label ?? 'OpenAI Codex（ChatGPT 登录）'
    }
  ]
  for (const choice of modelChoices()) {
    if (choice.profileId === 'openai-codex') continue
    out.push({ kind: 'model', ...choice })
  }
  return out
}

function showLoginOverview(): void {
  const current = currentBinding()
  const choices = loginChoices()
  write(
    `${c.bold('登录与模型')} ${c.dim(`当前：${current.modelId ? `${current.profileLabel} · ${current.modelId}` : '未选择'}`)}\n`
  )
  choices.forEach((choice, index) => {
    const status = credentialStatus(choice.profileId)
    const active =
      (choice.kind === 'oauth' && current.profileId === choice.profileId) ||
      (choice.kind === 'model' && current.profileId === choice.profileId && current.modelId === choice.modelId)
    const detail =
      choice.kind === 'oauth'
        ? `${choice.profileLabel} · OAuth 登录 · ${status.configured ? '已登录' : '需要登录'}`
        : `${choice.profileLabel} · ${choice.modelId} · ${status.text}`
    write(`  ${active ? c.green('●') : ' '} ${String(index + 1).padStart(2)}. ${detail}\n`)
  })
  write(c.dim('选择：/login <编号> · 按服务商：/login zai、/login zai-coding、/login deepseek · 更多：/login model\n'))
}

async function oauthLogin(profileId: string): Promise<void> {
  const profile = ensureLoginProfile(profileId)
  if (!profile) {
    write(`${c.red('档案不存在：' + profileId)}\n`)
    return
  }
  write(`${c.dim('发起 OpenAI OAuth 登录…在浏览器完成授权后回到这里。')}\n`)
  try {
    const tokens = await runLogin()
    config.setOAuth(profile.id, tokens)
    write(`${c.green('已登录')}「${profile.label}」${tokens.account ? c.dim(` · ${tokens.account}`) : ''}\n`)
    write(c.dim(`选择模型：/login model，或 /login ${profile.id} <模型名>。\n`))
  } catch (err) {
    write(`${c.red('登录失败：' + (err as Error).message)}\n`)
  }
}

function showLoginProvider(profileId: string): void {
  const provider = loginProviderById(profileId)
  const profile = config.profileById(profileId)
  const label = provider?.label ?? profile?.label ?? profileId
  const status = credentialStatus(profileId)
  const current = currentBinding()
  const models = providerModels(profileId)
  write(`${c.bold(label)} ${c.dim(`(${profileId})`)}\n`)
  write(`  凭据：${status.configured ? c.green(status.text) : c.yellow(status.text)}\n`)
  if (provider?.note) write(`  ${c.dim(provider.note)}\n`)
  if (!models.length) {
    write(c.dim('  没有候选模型，可直接绑定：/login ' + profileId + ' <模型名>\n'))
  } else {
    write(`  ${c.bold('模型')} ${c.dim('（● 当前）')}\n`)
    models.forEach((modelId, index) => {
      const active = current.profileId === profileId && current.modelId === modelId
      write(`    ${active ? c.green('●') : ' '} ${String(index + 1).padStart(2)}. ${modelId}\n`)
    })
    write(c.dim(`  设置：/login ${profileId} <编号> · 或 /login ${profileId} <模型名>\n`))
  }
  if (!status.configured) {
    write(c.dim(`  凭据：/login ${profileId} key <API Key>（执行后尝试从终端历史清除）\n`))
  }
}

async function handleLoginProvider(providerId: string, args: string[]): Promise<void> {
  const profile = config.profileById(providerId)
  const provider = loginProviderById(providerId)
  if (!provider && !profile) {
    write(`${c.red('未知服务商：' + providerId)}\n`)
    showLoginOverview()
    return
  }
  if (provider?.oauth || profile?.protocol === 'responses') {
    // OAuth 最长可等浏览器 5 分钟；不能阻塞命令队列，也不能让后续命令在退出竞态中被截断。
    void completeLoginOAuth(providerId)
    return
  }

  if (args[0] === 'key') {
    if (setLoginKey(providerId, args.slice(1).join(' '))) showLoginProvider(providerId)
    return
  }

  let rest = args
  if (rest[0] === 'model' || rest[0] === 'models') rest = rest.slice(1)
  if (!rest.length) {
    showLoginProvider(providerId)
    return
  }

  const models = providerModels(providerId)
  if (rest.length === 1 && /^\d+$/.test(rest[0])) {
    const model = models[Number(rest[0]) - 1]
    if (!model) {
      write(`${c.red('没有这个模型编号：' + rest[0])}（先执行 /login ${providerId} 查看列表）\n`)
      return
    }
    bindSessionModel(providerId, model)
    return
  }
  bindSessionModel(providerId, rest.join(' '))
}

async function handleLoginCommand(args: string[]): Promise<void> {
  if (!args.length) {
    // TTY 下进入交互选择器；管道/脚本保留完整文本列表。任务运行中避免面板与流式输出交错。
    if (openLoginProviderPicker()) return
    if (isTTY && process.stdin.isTTY && runner.isRunning(sessionId)) {
      write(`  ${c.yellow('当前任务仍在运行；登录选择器已暂停，任务结束后再执行 /login。')}\n`)
    }
    showLoginOverview()
    return
  }
  const first = args[0].toLowerCase()
  if (first === 'model' || first === 'models') {
    handleLoginModel(args.slice(1))
    return
  }
  if (/^\d+$/.test(first)) {
    const choice = loginChoices()[Number(first) - 1]
    if (!choice) {
      write(`${c.red('没有这个编号：' + first)}\n`)
      showLoginOverview()
      return
    }
    if (choice.kind === 'oauth') void completeLoginOAuth(choice.profileId)
    else bindSessionModel(choice.profileId, choice.modelId ?? '')
    return
  }
  const providerId = normalizeLoginProvider(first)
  await handleLoginProvider(providerId, args.slice(1))
}

/** /login model：模型设置统一入口。不带参数列出候选，按编号或“档案id + 模型名”绑定。 */
function handleLoginModel(args: string[]): void {
  const current = currentBinding()
  write(`当前模型：${c.bold(current.modelId ? `${current.profileLabel} · ${current.modelId}` : '（未选择）')}\n`)

  if (args.length >= 2) {
    bindSessionModel(args[0], args.slice(1).join(' '))
    return
  }
  if (args.length === 1 && !/^\d+$/.test(args[0])) {
    write('用法：/login model <编号>，或 /login model <档案id> <模型名>\n')
    return
  }

  const choices = modelChoices()
  if (args.length === 1) {
    const index = Number(args[0]) - 1
    const choice = choices[index]
    if (!choice) {
      write(`${c.red('没有这个模型编号：' + args[0])}（先执行 /login model 查看列表）\n`)
      return
    }
    bindSessionModel(choice.profileId, choice.modelId)
    return
  }

  if (!choices.length) {
    write(c.dim('没有缓存的模型列表。可直接绑定：/login model <档案id> <模型名>\n'))
    for (const profile of config.load().profiles) {
      write(`  ${profile.id} ${c.dim(`(${profile.protocol} · ${profile.label})`)}\n`)
    }
    return
  }

  write(`${c.bold('可用模型')} ${c.dim('（● 当前）')}\n`)
  choices.forEach((choice, index) => {
    const active = choice.profileId === current.profileId && choice.modelId === current.modelId
    write(
      `  ${active ? c.green('●') : ' '} ${String(index + 1).padStart(2)}. ${choice.profileId}/${choice.modelId} ${c.dim(`· ${choice.profileLabel}`)}\n`
    )
  })
  if (choices.length >= MAX_MODEL_CHOICES) {
    write(c.dim(`  …仅显示前 ${MAX_MODEL_CHOICES} 个；完整模型可用直接绑定方式。\n`))
  }
  write(c.dim('设置：/login model <编号> · 或 /login model <档案id> <模型名>\n'))
}

/** 命令队列：保证多条命令按到达顺序逐个执行，不互相拦截 */
const commandQueue: string[] = []
let draining = false
/**
 * /compact 期间抑制 run_end 的提示符恢复。
 * 压缩故意复用了 run_start / run_end（这样界面上它才是"运行中"、Ctrl+C 也能中止），
 * 但命令本身还在 await 中，drainCommands 收尾会再 prompt 一次——不抑制就会打印两个提示符。
 */
let compacting = false

async function drainCommands(): Promise<void> {
  if (draining) return
  draining = true
  while (commandQueue.length && !quitting) {
    const cmd = commandQueue.shift()!
    try {
      await handleCommand(cmd)
    } catch (err) {
      write(`${c.red((err as Error).message)}\n`)
    }
  }
  draining = false
  if (!quitting) replPrompt()
}

async function handleCommand(line: string): Promise<boolean> {
  const [rawCmd, ...rest] = line.slice(1).trim().split(/\s+/)
  const cmd = (rawCmd ?? '').toLowerCase()
  const arg = rest.join(' ')

  // 提示模板：Markdown 文件扩展出的命令，在进入内置 switch 前展开成普通用户消息。
  const template = promptTemplates.find((item) => item.name === cmd)
  if (template) {
    const attachments = pendingAttachments
    pendingAttachments = undefined
    const expanded = expandPromptTemplate(line, promptTemplates)
    if (!expanded.trim()) {
      pendingAttachments = attachments
      write(`${c.red('模板展开后是空消息：' + templateCommandName(template))}\n`)
      return true
    }
    submitUserTask(expanded, attachments)
    return true
  }

  switch (cmd) {
    case '':
      write(`${helpText()}\n`)
      return true
    case 'help': {
      if (!arg) {
        write(`${helpText()}\n`)
        return true
      }
      const command = findCommand(arg)
      if (command) {
        write(`  ${c.cyan(command.usage)}\n  ${c.dim(command.desc)}\n`)
      } else {
        write(`${c.red('没有这个命令：' + arg)}\n`)
        writeCommandSuggestions(arg)
      }
      return true
    }
    case 'new': {
      if (isRunning()) write(`  ${c.yellow('注意：上一个任务仍在后台运行，Esc 只中止当前会话，Ctrl+C 中止全部会话。')}\n`)
      // 与启动默认一致：不带目录就在当前 shell 目录开会话，不再懒建临时项目目录
      const dir = arg ? resolve(arg) : resolve(process.cwd())
      if (arg) {
        // /new 指定的目录必须真实存在：建出指向空目录的会话，要到第一次运行才报错
        let isDir = false
        try {
          isDir = statSync(dir).isDirectory()
        } catch {
          isDir = false
        }
        if (!isDir) {
          write(`${c.red('目录不存在：' + dir)}\n`)
          return true
        }
      }
      const meta = sessions.create(dir, { profileId: config.load().activeProfileId, model: config.load().model })
      sessionId = meta.id
      config.setLastSession(meta.id)
      pendingAttachments = undefined
      resetRunRenderState()
      reloadPromptTemplates(false)
      write(`${c.green('已创建会话')} ${meta.id}${`（目录 ${dir}）`}\n`)
      return true
    }
    case 'sessions': {
      const list = sessions.list()
      if (!list.length) write('还没有会话。\n')
      list.forEach((s, i) => {
        const mark = s.id === sessionId ? c.green('›') : ' '
        write(`${mark} ${i + 1}. ${terminalSafe(s.title || '未命名会话')} ${c.dim(`(${s.id} · ${s.messageCount} 条${s.pinned ? ' · 置顶' : ''})`)}\n`)
      })
      return true
    }
    case 'switch': {
      if (!arg) {
        write('用法：/switch <编号|id>，先 /sessions 看编号。\n')
        return true
      }
      const list = sessions.list()
      const target = /^\d+$/.test(arg) ? list[Number(arg) - 1] : list.find((s) => s.id === arg)
      if (!target) {
        write(`${c.red('没有这个会话：' + arg)}\n`)
        return true
      }
      if (target.id !== sessionId && runningIds.has(sessionId)) {
        write(`  ${c.yellow('注意：原会话的任务仍在后台运行，事件不再显示；Esc 只中止当前会话，Ctrl+C 中止全部会话。')}\n`)
      }
      sessionId = target.id
      config.setLastSession(target.id)
      // 附件暂存与旧会话绑定，切换时清掉，避免带到新会话
      pendingAttachments = undefined
      resetRunRenderState()
      reloadPromptTemplates(false)
      write(`${c.green('已切换')}：${terminalSafe(target.title || target.id)}\n`)
      presentNextAsk()
      presentNextElicit()
      return true
    }
    case 'login':
      await handleLoginCommand(rest)
      return true
    case 'logout': {
      const id = oauthProfileId(rest[0])
      if (!config.oauthFor(id)) {
        write(`${c.dim('该档案没有存过 OAuth 登录。')}\n`)
        return true
      }
      config.clearOAuth(id)
      write(`${c.green('已退出登录')}：${id}\n`)
      return true
    }
    case 'model':
      // 兼容旧输入，但不再作为入口：统一引导到 /login model。
      write(`${c.yellow('模型设置入口已统一到 /login model')}\n`)
      write(c.dim('查看：/login model · 绑定：/login model <编号> 或 /login model <档案id> <模型名>\n'))
      return true
    case 'thinking': {
      const level = rest[0]
      if (!['low', 'high', 'max', 'reset'].includes(level)) {
        write('用法：/thinking low|high|max|reset\n')
        return true
      }
      sessions.setThinking(sessionId, level === 'reset' ? undefined : (level as 'low' | 'high' | 'max'))
      write(`${c.green('思考强度')}：${currentView().thinking}\n`)
      return true
    }
    case 'attach': {
      if (!arg) {
        write('用法：/attach <文件路径>\n')
        return true
      }
      if ((pendingAttachments?.length ?? 0) >= MAX_ATTACHMENTS) {
        write(`${c.red(`一条消息最多 ${MAX_ATTACHMENTS} 个附件，先发送或减少附件。`)}\n`)
        return true
      }
      // 相对路径同样按会话工作目录解析（见 fileRefRoot 的说明）
      const file = resolve(fileRefRoot(), arg)
      if (!existsSync(file)) {
        write(`${c.red('文件不存在：' + file)}\n`)
        return true
      }
      const name = basename(file)
      const mime = pickMime(name)
      let limit
      try {
        limit = attachmentLimit(name, mime)
      } catch (err) {
        write(`${c.red(`不支持附件类型「${name}」：${(err as Error).message}`)}\n`)
        return true
      }
      let info
      try {
        info = statSync(file)
      } catch (err) {
        write(`${c.red(`无法读取文件信息：${(err as Error).message}`)}\n`)
        return true
      }
      if (!info.isFile()) {
        write(`${c.red(`「${name}」不是普通文件`)}\n`)
        return true
      }
      if (info.size === 0) {
        write(`${c.red(`「${name}」是空文件`)}\n`)
        return true
      }
      if (info.size > limit) {
        write(`${c.red(`「${name}」超过 ${limit === MAX_IMAGE_BYTES ? '10MB' : '256KB'} 上限`)}\n`)
        return true
      }
      const bytes = readFileSync(file)
      if (bytes.byteLength > limit) {
        write(`${c.red(`「${name}」超过 ${limit === MAX_IMAGE_BYTES ? '10MB' : '256KB'} 上限`)}\n`)
        return true
      }
      const att = stageAttachment(sessionId, name, mime, new Uint8Array(bytes))
      pendingAttachments = [...(pendingAttachments ?? []), att]
      write(`${c.green('已添加附件')}：${name}（${pendingAttachments.length}/${MAX_ATTACHMENTS}，发送时随下一条消息带上）\n`)
      return true
    }
    case 'copy': {
      const view = sessions.view(sessionId)
      const last = [...view.messages]
        .reverse()
        .find((message): message is AssistantMessage => message.role === 'assistant' && assistantText(message).trim().length > 0)
      if (!last) {
        write(`${c.dim('当前会话还没有可复制的助手回答。')}\n`)
        return true
      }
      const text = assistantText(last)
      if (copyToClipboard(text)) {
        write(`${c.green('已复制最后一条回答')} ${c.dim(`（${text.length} 字符）`)}\n`)
      } else {
        write(`${c.yellow('系统剪贴板不可用；回答如下：')}\n${terminalSafe(text)}\n`)
      }
      return true
    }
    case 'export': {
      const format = rest[0] === 'json' ? 'json' : 'md'
      const traj = buildTrajectory(sessions, sessionId)
      const safeTitle = terminalSafe(traj.title || 'session').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50)
      let out = join(process.cwd(), `trajectory-${safeTitle}.${format}`)
      // 同名文件不直接覆盖：追加毫秒时间戳，避免误删之前的导出
      if (existsSync(out)) out = join(process.cwd(), `trajectory-${safeTitle}-${Date.now()}.${format}`)
      writeFileSync(out, format === 'json' ? JSON.stringify(traj, null, 2) : trajectoryToMarkdown(traj), 'utf8')
      write(`${c.green('轨迹已导出')}：${out}\n`)
      return true
    }
    case 'compact': {
      if ((rest[0] ?? '').toLowerCase() === 'auto') {
        const mode = (rest[1] ?? '').toLowerCase()
        if (mode === 'on' || mode === 'off') {
          config.patch({ autoCompact: mode === 'on' })
          write(`${c.green(`自动压缩已${mode === 'on' ? '开启' : '关闭'}`)}。\n`)
        } else {
          const enabled = config.load().autoCompact !== false
          write(`自动压缩：${enabled ? c.green('开启') : c.yellow('关闭')}\n`)
          write(c.dim('切换：/compact auto on · /compact auto off\n'))
        }
        return true
      }
      // 只看当前会话：别的会话在后台跑不该拦住这个会话的压缩
      if (runningIds.has(sessionId)) {
        write(`${c.yellow('当前会话的任务还在运行，请等结束后再压缩。')}\n`)
        return true
      }
      // 进度提示由 runner 的 notice 事件给出，这里不再重复打一行
      compacting = true
      try {
        await runner.compact(sessionId)
      } catch (err) {
        write(`${c.red('压缩失败：' + (err as Error).message)}\n`)
      } finally {
        compacting = false
        const queued = queuedCount(sessionId)
        if (queued && !quitting) {
          write(
            `  ${c.yellow(`待提交队列还有 ${queued} 条。`)}${c.dim('执行 /queue run 继续，或 /queue clear 清空。')}\n`
          )
        }
      }
      return true
    }
    case 'retry': {
      if (runningIds.has(sessionId)) {
        write(`${c.yellow('当前会话的任务还在运行，请先停止再重试。')}\n`)
        return true
      }
      try {
        runner.retry(sessionId)
        write(c.dim('正在重试上一步（回退一格重新生成，失败的那次留成兄弟分支）…\n'))
      } catch (err) {
        write(`${c.red('无法重试：' + (err as Error).message)}\n`)
      }
      return true
    }
    case 'queue': {
      const action = (rest[0] ?? '').toLowerCase()
      if (action === 'clear') {
        const cleared = runner.clearFollowUps(sessionId)
        updateTerminalTitle()
        write(`${c.green('队列已清空')}${cleared ? `（${cleared} 条）` : ''}。\n`)
        return true
      }
      if (action === 'run') {
        if (runner.isRunning(sessionId)) {
          write(`${c.yellow('当前任务仍在运行；结束后会自动提交队列。')}\n`)
          return true
        }
        if (startNextQueued(sessionId, 'manual')) return true
        write(`${c.dim('待提交队列为空。')}\n`)
        return true
      }
      if (action && action !== 'list') {
        write('用法：/queue [run|clear]\n')
        return true
      }
      const queue = runner.followUpItems(sessionId)
      if (!queue.length) {
        write(`${c.dim('待提交队列为空。运行中按 Alt+Enter 可把消息排到任务结束后提交。')}\n`)
        return true
      }
      write(`${c.bold(`待提交队列（${queue.length} 条）`)}\n`)
      queue.forEach((task, index) => {
        const attachments = task.attachments?.length ? c.dim(` · 附件 ${task.attachments.length}`) : ''
        write(`  ${String(index + 1).padStart(2)}. ${short(task.text, 68)}${attachments}\n`)
      })
      write(c.dim('提交：/queue run · 清空：/queue clear · 当前任务结束后会自动提交下一条\n'))
      return true
    }
    case 'memory':
      write(`${c.dim('记忆文件：' + paths.memory())}\n${c.dim('内容由模型通过 memory 工具维护；图谱与全息元数据在同目录 JSON 里。')}\n`)
      return true
    case 'tools': {
      const { toolSpecs } = await import('../main/agent/tools')
      write(`可用工具：${toolSpecs().map((t) => t.name).join(', ')}\n`)
      // 终端版没有插件开关入口：已安装但停用的插件在这里提示一句，避免用户以为插件没生效是 bug
      const disabledPlugins = pluginHost.list().filter((p) => !p.enabled).length
      if (disabledPlugins) {
        write(`  ${c.dim(`有 ${disabledPlugins} 个插件已安装但停用（在桌面版设置 → 插件中启用）`)}\n`)
      }
      return true
    }
    case 'prompts': {
      if ((rest[0] ?? '').toLowerCase() === 'reload') {
        reloadPromptTemplates(true)
        return true
      }
      if (!promptTemplates.length) {
        const projectCwd = sessions.meta(sessionId).cwd
        write(`${c.dim('还没有提示模板。')}\n`)
        write(`${c.dim(`用户模板：${join(getDataDir(), 'prompts', '<name>.md')}`)}\n`)
        write(
          projectCwd
            ? `${c.dim(`项目模板：${join(projectCwd, '.metis', 'prompts', '<name>.md')}（覆盖同名用户模板）`)}\n`
            : `${c.dim('项目模板：会话目录首次运行时确定后自动加载 .metis/prompts/')}\n`
        )
        for (const warning of promptTemplateWarnings) write(`  ${c.yellow('!')} ${terminalSafe(warning)}\n`)
        return true
      }
      write(`${c.bold(`提示模板（${promptTemplates.length} 个）`)}\n`)
      for (const item of promptTemplates) {
        const hint = item.argumentHint ? c.dim(` ${short(item.argumentHint, 30)}`) : ''
        write(`  ${c.cyan(templateCommandName(item))}${hint}  ${short(item.description, 60)} ${c.dim(`· ${item.scope}`)}\n`)
      }
      write(c.dim('重载：/prompts reload 或 /reload\n'))
      for (const warning of promptTemplateWarnings) write(`  ${c.yellow('!')} ${terminalSafe(warning)}\n`)
      return true
    }
    case 'trust': {
      const cwd = sessions.meta(sessionId).cwd
      if (!cwd) {
        write(`${c.yellow('会话目录尚未确定；首次运行后再设置项目审批模式。')}\n`)
        return true
      }
      const raw = (rest[0] ?? '').toLowerCase()
      // 兼容旧参数：allow / deny 都映射到手动审批（最接近旧的“仍逐条确认”语义）
      const action = raw === 'allow' || raw === 'deny' ? 'manual' : raw
      const label =
        action === 'manual' ? '手动审批' : action === 'auto' ? '自动审批' : action === 'full' ? '完全访问' : action
      if (action === 'manual' || action === 'auto' || action === 'full') {
        setProjectApproval(cwd, action)
        reloadPromptTemplates(false)
        void mcpHost.reload(cwd, true, sessionId)
        const compat = raw !== action ? c.dim(`（${raw} 已按 ${action} 处理）`) : ''
        write(`${c.green(`审批模式：${label}`)} ${terminalSafe(cwd)}${compat}\n`)
        return true
      }
      if (action === 'reset') {
        clearProjectApproval(cwd)
        reloadPromptTemplates(false)
        void mcpHost.reload(cwd, false)
        write(`${c.dim('已恢复默认审批模式：完全访问。项目级资源会在下次运行时重新确认。')}\n`)
        return true
      }
      if (action) {
        write('用法：/trust [manual|auto|full|reset]\n')
        return true
      }
      const mode = getProjectApproval(cwd)
      const current =
        mode === 'manual' ? '手动审批' : mode === 'auto' ? '自动审批' : '完全访问'
      write(`${c.bold('项目审批模式')}：${c.green(current)}\n`)
      write(`  ${c.dim('目录')} ${terminalSafe(cwd)}\n`)
      const resources = hasProjectResources(cwd)
      const resourceState = !resources
        ? '未发现'
        : projectResourcesAllowed(cwd)
          ? '存在（已确认加载）'
          : '存在（未确认，首次运行时会询问）'
      write(`  ${c.dim('项目资源')} ${resourceState}\n`)
      write(c.dim('设置：/trust manual · /trust auto · /trust full · /trust reset\n'))
      return true
    }
    case 'branch': {
      const view = sessions.view(sessionId)
      if (!rest.length) {
        const points = Object.entries(view.branch)
        if (!points.length) {
          write(`${c.dim('当前分支没有可选兄弟分支。')}\n`)
          return true
        }
        write(`${c.bold('分支点')}\n`)
        for (const [id, info] of points) {
          const index = view.messages.findIndex((message) => message.id === id)
          write(`  ${c.cyan(id)} ${c.dim(`第 ${index + 1} 条 · 分支 ${info.index + 1}/${info.count}`)}\n`)
        }
        write(c.dim('切换：/branch <id> prev|next（会先总结被放弃的路径）\n'))
        return true
      }
      const direction = (rest[1] ?? '').toLowerCase()
      if (direction !== 'prev' && direction !== 'next') {
        write('用法：/branch <id> prev|next\n')
        return true
      }
      try {
        await runner.switchBranchWithSummary(sessionId, rest[0], direction === 'prev' ? -1 : 1)
        resetRunRenderState()
        write(`${c.green('已切换分支')} ${c.dim('（被放弃路径已总结到新分支）')}\n`)
      } catch (err) {
        write(`${c.red('切换分支失败：' + (err as Error).message)}\n`)
      }
      return true
    }
    case 'clone': {
      if (runner.isRunning(sessionId)) {
        write(`${c.yellow('任务运行中，请先停止再克隆会话。')}\n`)
        return true
      }
      try {
        const cloned = sessions.clone(sessionId)
        sessionId = cloned.id
        config.setLastSession(sessionId)
        resetRunRenderState()
        write(`${c.green('已克隆为独立会话')}：${c.cyan(cloned.id)}\n`)
        write(`  ${c.dim(`${terminalSafe(cloned.title)} · 原会话仍保留`)}\n`)
      } catch (err) {
        write(`${c.red('克隆会话失败：' + (err as Error).message)}\n`)
      }
      return true
    }
    case 'label': {
      const leaf = sessions.meta(sessionId).leafId
      if (!leaf) {
        write(`${c.dim('当前会话还没有消息。')}\n`)
        return true
      }
      sessions.setLabel(sessionId, leaf, rest.join(' '))
      write(`${c.green(rest.length ? '标签已保存' : '标签已清除')} ${c.dim(leaf)}\n`)
      return true
    }
    case 'session': {
      const view = sessions.view(sessionId)
      const meta = sessions.meta(sessionId)
      const messages = view.messages.length
      const assistantMessages = view.messages.filter((message) => message.role === 'assistant')
      const steps = assistantMessages.filter((message) => message.stopReason !== 'toolUse').length
      let input = 0
      let output = 0
      for (const message of assistantMessages) {
        input += message.usage?.input ?? 0
        output += message.usage?.output ?? 0
      }
      const profile = config.profileById(view.profileId ?? config.load().activeProfileId)
      const price = profile?.models?.find((item) => item.id === view.model)?.pricing
      const cost = price ? (input * price.input + output * price.output) / 1_000_000 : 0
      const costText =
        cost > 0
          ? ` ≈$${cost < 0.01 ? cost.toFixed(4) : cost < 1 ? cost.toFixed(3) : cost.toFixed(2)}`
          : price
            ? ''
            : '（无价格元数据）'
      const labels = Object.entries(view.labels ?? {})
      const jsonl = join(paths.sessions(), `${sessionId}.jsonl`)
      const file = existsSync(jsonl) ? statSync(jsonl).size : 0
      write(`${c.bold('会话信息')}\n`)
      write(`  ${c.dim('ID')}       ${c.cyan(sessionId)}\n`)
      write(`  ${c.dim('标题')}     ${terminalSafe(view.title || '未命名会话')}\n`)
      write(`  ${c.dim('目录')}     ${terminalSafe(meta.cwd || '未创建')}\n`)
      write(`  ${c.dim('文件')}     ${terminalSafe(jsonl)} ${c.dim(`${file} 字节`)}\n`)
      write(`  ${c.dim('模型')}     ${terminalSafe(view.model || '未选择')}${meta.parentSession ? c.dim(' · 克隆自 ' + meta.parentSession) : ''}\n`)
      write(`  ${c.dim('思考')}     ${terminalSafe(view.thinking || config.load().thinking)}\n`)
      write(`  ${c.dim('消息')}     ${messages} ${c.dim(`· 回合 ${steps} · 分支点 ${Object.keys(view.branch).length}`)}\n`)
      write(`  ${c.dim('Token')}    ↑${tokenText(input)} ↓${tokenText(output)}${costText}\n`)
      write(
        `  ${c.dim('标签')}     ${labels.length ? labels.map(([id, label]) => `${id}#${terminalSafe(label)}`).join('、') : '无'}\n`
      )
      return true
    }
    case 'labels': {
      const labels = sessions.labels(sessionId)
      const entries = Object.entries(labels)
      if (!entries.length) {
        write(`${c.dim('还没有标签。用 /label <名称> 给当前消息做书签。')}\n`)
        return true
      }
      write(`${c.bold(`会话标签（${entries.length}）`)}\n`)
      for (const [id, label] of entries) write(`  ${c.cyan(id)} ${terminalSafe(label)}\n`)
      return true
    }
    case 'reload':
      reloadPromptTemplates(true)
      // 插件启用状态由桌面设置页维护：重载后提示仍停用的数量，避免「装了却看不到工具」
      pluginHost.reload()
      {
        const off = pluginHost.list().filter((p) => !p.enabled).length
        write(
          `  ${c.dim(`已重新加载插件${off ? `（${off} 个已安装但停用，请在桌面版设置 → 插件中启用）` : ''}`)}\n`
        )
      }
      return true
    case 'quit':
    case 'exit':
      write(c.dim('再见。\n'))
      // 退出前停掉所有任务，避免留下失联的 bash 子进程
      runner.abortAll()
      exitSoon(0)
      return true
    default:
      write(`${c.red('未知命令：/' + cmd)}\n`)
      writeCommandSuggestions(cmd)
      return true
  }
}

/* ---------------- 无界面接口（print / JSON） ---------------- */

function assistantText(message: AssistantMessage): string {
  return message.blocks
    .filter((block): block is Extract<AssistantMessage['blocks'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

/**
 * pi 式接口分层：TUI/print/JSON 共用同一个 AgentRunner 和会话存储，
 * 这里只负责选择事件输出格式，不复制代理循环或工具逻辑。
 */
async function runHeadless(prompt: string, json: boolean): Promise<number> {
  return new Promise<number>((resolve) => {
    let finalText = ''
    let errorText = ''
    let settled = false

    const finish = (code: number): void => {
      if (settled) return
      settled = true
      headlessSink = null
      resolve(code)
    }

    headlessSink = (event) => {
      if (json) process.stdout.write(`${JSON.stringify(event)}\n`)
      if (event.type === 'assistant_end') {
        if (event.message.stopReason === 'error') {
          errorText = event.message.error ?? '模型请求失败'
        } else if (event.message.stopReason !== 'toolUse') {
          const text = assistantText(event.message)
          if (text) finalText = text
        }
      }
      if (event.type === 'notice' && event.level === 'error') errorText = event.text
      // --print 只输出最终回答：warn 级提示（如「项目资源未确认、本次未加载」）不能就此消失
      if (event.type === 'notice' && event.level === 'warn' && !json) process.stderr.write(`metis: ${event.text}\n`)
      if (event.type !== 'run_end') return
      if (!json) {
        if (event.status === 'done' && finalText) {
          process.stdout.write(finalText.endsWith('\n') ? finalText : `${finalText}\n`)
        } else if (event.status !== 'done') {
          process.stderr.write(`metis: ${errorText || (event.status === 'aborted' ? '运行已中止' : '运行失败')}\n`)
        }
      }
      finish(event.status === 'done' ? 0 : 1)
    }

    try {
      // 与交互模式一致：无头提示词里的 `@路径` 也按会话工作目录展开成附件
      // （脚本里 `metis --print "看看 @src/a.ts"` 不该和交互式输入得到不同结果）
      let attachments: Attachment[] | undefined
      if (/@/.test(prompt)) {
        const refs = collectFileRefs(prompt)
        attachments = refs.attachments
        if (refs.failed.length && !json) {
          process.stderr.write(
            `metis: 未作为附件（不存在、非普通文件、空文件或超过大小限制）：${refs.failed.join('、')}\n`
          )
        }
      }
      runner.send(sessionId, prompt, attachments)
    } catch (err) {
      if (json) process.stdout.write(`${JSON.stringify({ type: 'error', message: (err as Error).message })}\n`)
      else process.stderr.write(`metis: ${(err as Error).message}\n`)
      finish(1)
    }
  })
}

/* ---------------- 常驻 RPC ---------------- */

function rpcWrite(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/** JSONL RPC：stdin 一行一个命令，stdout 一行一个响应或事件。 */
function runRpc(): void {
  headlessSink = (event) => rpcWrite({ type: 'event', event })
  const rl = readline.createInterface({ input: process.stdin, terminal: false })
  const done = (): void => {
    rl.close()
    headlessSink = null
    // 先中止运行中的任务再退：否则 detached 的 bash 子进程成孤儿，
    // 且收尾事件在 headlessSink 置空后会以纯文本污染本应一行一个 JSON 的 stdout
    runner.abortAll()
    exitSoon(0)
  }
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    let request: { id?: string | number; method?: string; params?: Record<string, unknown> }
    try {
      request = JSON.parse(text)
    } catch {
      rpcWrite({ type: 'error', error: 'invalid JSON' })
      return
    }
    // `null`、数组、标量都是合法 JSON：不先挡掉，下面的属性访问会把整个 RPC 进程带崩
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      rpcWrite({ type: 'error', error: 'invalid request: 需要一个 JSON 对象' })
      return
    }
    const id = request.id
    const params =
      request.params && typeof request.params === 'object' && !Array.isArray(request.params) ? request.params : {}
    const target = typeof params.sessionId === 'string' ? params.sessionId : sessionId
    const body = typeof params.text === 'string' ? params.text : ''
    try {
      switch (request.method) {
        case 'ping':
          rpcWrite({ id, result: { pong: true } })
          break
        case 'prompt':
        case 'steer':
          rpcWrite({ id, result: runner.send(target, body) })
          break
        case 'follow_up':
          rpcWrite({ id, result: { queued: true, item: runner.enqueueFollowUp(target, body) } })
          break
        case 'abort':
          runner.abort(target)
          rpcWrite({ id, result: { aborted: true } })
          break
        case 'queue':
          rpcWrite({ id, result: { items: runner.followUpItems(target) } })
          break
        case 'take_queue':
          rpcWrite({ id, result: { items: runner.takeFollowUps(target) } })
          break
        case 'shutdown':
          rpcWrite({ id, result: { shutdown: true } })
          done()
          break
        default:
          rpcWrite({ id, type: 'error', error: `unknown method: ${String(request.method)}` })
      }
    } catch (err) {
      rpcWrite({ id, type: 'error', error: (err as Error).message })
    }
  })
  rl.on('close', done)
}

/* ---------------- REPL ---------------- */

/**
 * readline 管不到的两条退出路径：
 * - EPIPE：下游关闭了管道（metis --json | head），再写 stdout 会抛未捕获异常；
 * - 信号：stdin 不是 TTY（管道 / 重定向）时 Ctrl+C 不产生按键事件，只会收到 SIGINT / SIGTERM。
 * 两条都要走中止逻辑，否则子进程成孤儿、日志与 MCP 连接不收尾。
 */
function installHardExitPaths(): void {
  const hardExit = (code: number): void => {
    // 收尾过程中再写已关闭的管道会再次触发 EPIPE：退出流程已经在走，直接落地
    if (quitting) {
      process.exit(code)
      return
    }
    runner?.abortAll()
    bangAbort?.abort()
    exitSoon(code)
  }
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      // 已经在退出流程里（exitSoon 设过非零码）就沿用它，不把失败退出变成 0
      if (err.code === 'EPIPE') hardExit(typeof process.exitCode === 'number' ? process.exitCode : 0)
    })
  }
  process.on('SIGINT', () => {
    // 交互式 REPL 里 Ctrl+C 是按键事件，由 readline 的 SIGINT 分支处理（要区分「中止任务」和「退出」）；
    // --print / --json 没有 readline，Ctrl+C 必须在这里硬退出，否则会被这个监听器吞掉
    if (rlRef && process.stdin.isTTY) return
    hardExit(130)
  })
  process.on('SIGTERM', () => hardExit(143))
}

/** 恢复会话选择器：列出候选后读一行编号，回车取消（只在 TTY 下调用）。 */
async function pickSession(pool: SessionSummary[]): Promise<SessionSummary | null> {
  write(`  ${c.bold('恢复会话')} ${c.dim(`（${pool.length} 条，回车取消）`)}\n`)
  pool.slice(0, 20).forEach((item, index) => {
    const when = new Date(item.updatedAt).toLocaleString()
    write(
      `  ${String(index + 1).padStart(2)}. ${terminalSafe(item.title || '未命名会话')} ${c.dim(
        `· ${item.messageCount} 条 · ${when} · ${item.id}`
      )}\n`
    )
  })
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise<string>((resolveP) => {
      // Ctrl+C：readline 关闭接口但不回调 question，没有兜底 Promise 会永远挂起。
      rl.on('SIGINT', () => resolveP(''))
      rl.on('close', () => resolveP(''))
      rl.question('  编号 › ', resolveP)
    })
    const index = Number(answer.trim()) - 1
    if (!Number.isInteger(index) || index < 0 || index >= Math.min(pool.length, 20)) return null
    return pool[index]
  } finally {
    rl.close()
  }
}

/** 交互式 REPL / 无头模式 / RPC 的统一入口；--help 与 --version 由入口层先行处理。 */
export async function run(args: string[] = process.argv.slice(2)): Promise<void> {
  installHardExitPaths()
  // 取参数值：缺值或后面紧跟另一个 flag 时视为没给——
  // 否则 `metis --home --print x` 会在当前目录建一个名为 `--print` 的数据目录
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    if (i < 0) return undefined
    const value = args[i + 1]
    return value && !value.startsWith('-') ? value : undefined
  }
  // 认不出的启动参数直接点名，避免拼错时被静默忽略；裸位置参数（如 metis hello）同样没有对应用法
  const KNOWN_FLAGS = new Set([
    '--new',
    '--session',
    '--dir',
    '--home',
    '--help',
    '-h',
    '--version',
    '-v',
    '--print',
    '--json',
    '--rpc',
    '--continue',
    '-c',
    '--resume',
    '-r',
    '--all'
  ])
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (KNOWN_FLAGS.has(a)) {
      // 带值的参数：跳过后面的值（--resume 的值可选，只有非 - 开头才算）
      if (a === '--session' || a === '--dir' || a === '--home' || a === '--print') i++
      else if ((a === '--resume' || a === '-r') && args[i + 1] && !args[i + 1].startsWith('-')) i++
      continue
    }
    write(`${c.yellow(`忽略未知参数：${a}（--help 查看用法）`)}\n`)
  }
  const printIndex = args.indexOf('--print')
  // 带值的参数缺值时报错退出：静默回落到默认值会让用户以为参数生效了
  for (const flag of ['--session', '--dir', '--home']) {
    if (args.includes(flag) && !get(flag)) {
      process.stderr.write(`用法错误：${flag} 需要一个值（--help 查看用法）\n`)
      process.exitCode = 2
      return
    }
  }
  const nextAfterPrint = printIndex >= 0 ? args[printIndex + 1] : undefined
  const inlinePrint = nextAfterPrint && !nextAfterPrint.startsWith('--') ? nextAfterPrint : undefined
  const jsonMode = args.includes('--json')
  const rpcMode = args.includes('--rpc')
  // --rpc 本身就是 JSONL 协议：和 --print / --json 同时给时不能静默挑一条路走
  if (rpcMode && (printIndex >= 0 || jsonMode)) {
    process.stderr.write('用法错误：--rpc 不能与 --print / --json 同时使用\n')
    process.exitCode = 2
    return
  }
  const printMode = printIndex >= 0 || jsonMode
  let headlessPrompt = inlinePrint
  if (printMode && headlessPrompt === undefined && !process.stdin.isTTY) {
    headlessPrompt = readFileSync(0, 'utf8')
  }
  if (printMode && !headlessPrompt?.trim()) {
    process.stderr.write('用法：metis --print <任务> [--json]（或从 stdin 管道输入任务）\n')
    process.exitCode = 2
    return
  }
  initPaths(get('--home') || undefined)
  // 终端版没有 Electron 的 safeStorage，直接用本地混淆保底
  config = new ConfigStore(fallbackSecretBox, paths.config())
  sessions = new SessionStore(paths.sessions())

  pluginHost.reload()
  runner = new AgentRunner(sessions, config, logger, (e) => {
    if (headlessSink) headlessSink(e)
    else if (!quitting) renderEvent(e)
    // quitting 之后（RPC shutdown / 退出中）不再往 stdout 写非 JSONL 文本
  })

  // 启动默认值对齐主流 CLI（Claude Code / Codex / pi / ZCode）：
  //   无参数              → 在当前目录新建会话
  //   -c / --continue     → 恢复当前目录最近一条会话
  //   -r / --resume [n|id] → 会话选择器（默认只看当前目录，--all 放开）
  //   --session <id>      → 直接恢复指定会话（可跨目录）
  //   --dir <目录>        → 本次目录（同时是 -c / -r 的筛选范围）
  const cfg = config.load()
  // 无头 / RPC 模式下 stdout 必须只有结果或 JSONL：会话选择相关的提示直接静默
  const quiet = printMode || rpcMode
  const note = (text: string): void => {
    if (!quiet) write(text)
  }
  const list = sessions.list()
  const scopeDir = get('--dir') ? resolve(get('--dir')!) : resolve(process.cwd())
  const sameDir = (dir: string): boolean => {
    // 旧会话可能没有目录（更早的懒创建版本）；空目录不参与按目录恢复
    if (!dir) return false
    const abs = resolve(dir)
    return process.platform === 'win32' ? abs.toLowerCase() === scopeDir.toLowerCase() : abs === scopeDir
  }
  const recent = list.filter((item) => sameDir(item.cwd)).sort((a, b) => b.updatedAt - a.updatedAt)
  const wanted = get('--session')
  // 指定了不存在的会话时要说出来：静默回落到"其它会话"会让人以为参数没生效
  if (wanted && !sessions.exists(wanted)) {
    note(`${c.red('找不到会话：' + wanted)}${c.dim('（/sessions 可列出全部；本次忽略该参数）')}\n`)
  }
  const createHere = (): string => {
    const meta = sessions.create(scopeDir, { profileId: cfg.activeProfileId, model: cfg.model })
    note(`  ${c.green('新会话')} ${meta.id} ${c.dim(`· 目录 ${scopeDir}`)}\n`)
    return meta.id
  }
  const resumeIndex = args.findIndex((a) => a === '--resume' || a === '-r')
  const resumeArg = resumeIndex >= 0 ? args[resumeIndex + 1] : undefined
  const resumePick = resumeArg && !resumeArg.startsWith('-') ? resumeArg : undefined
  const wantsContinue = args.includes('--continue') || args.includes('-c')
  const includeAll = args.includes('--all')

  if (args.includes('--new')) {
    sessionId = createHere()
  } else if (wanted && sessions.exists(wanted)) {
    sessionId = wanted
  } else if (wantsContinue) {
    const latest = recent[0]
    if (latest) {
      sessionId = latest.id
      note(`  ${c.dim('继续')} ${terminalSafe(latest.title || latest.id)} ${c.dim(`· ${latest.id}`)}\n`)
    } else {
      note(`  ${c.yellow('当前目录还没有会话，已新建一条。')} ${c.dim('（--all 可看其它目录的会话）')}\n`)
      sessionId = createHere()
    }
  } else if (resumeIndex >= 0) {
    const pool = includeAll ? [...list].sort((a, b) => b.updatedAt - a.updatedAt) : recent
    if (!pool.length) {
      note(`  ${c.yellow('没有可恢复的会话，已新建一条。')}\n`)
      sessionId = createHere()
    } else if (resumePick) {
      const picked = /^\d+$/.test(resumePick)
        ? pool[Number(resumePick) - 1]
        : pool.find((item) => item.id === resumePick)
      if (!picked) {
        write(`${c.red('没有这个会话：' + resumePick)}\n`)
        exitSoon(1)
        return
      }
      sessionId = picked.id
      note(`  ${c.dim('继续')} ${terminalSafe(picked.title || picked.id)} ${c.dim(`· ${picked.id}`)}\n`)
    } else if (!process.stdin.isTTY) {
      // 用法错误要让人看见，但只在没有 JSONL 消费者时才写 stdout
      process.stderr.write(`  ${c.dim('非交互环境请用 --resume <编号|id>；当前目录的会话：')}\n`)
      pool.slice(0, 20).forEach((item, index) => {
        process.stderr.write(
          `  ${String(index + 1).padStart(2)}. ${terminalSafe(item.title || item.id)} · ${item.id}\n`
        )
      })
      exitSoon(2)
      return
    } else {
      const picked = await pickSession(pool)
      if (!picked) {
        note(`  ${c.dim('已取消，使用新会话。')}\n`)
        sessionId = createHere()
      } else {
        sessionId = picked.id
        note(`  ${c.dim('继续')} ${terminalSafe(picked.title || picked.id)} ${c.dim(`· ${picked.id}`)}\n`)
      }
    }
  } else {
    sessionId = createHere()
  }
  config.setLastSession(sessionId)
  {
    const cwd = sessions.meta(sessionId).cwd
    // 项目级 MCP 只对确认过审批模式的项目加载；首次确认由 runner 在第一次运行时发起
    await mcpHost.reload(cwd, projectResourcesAllowed(cwd))
  }

  if (printMode && headlessPrompt) {
    const code = await runHeadless(headlessPrompt, jsonMode)
    exitSoon(code)
    return
  }
  if (rpcMode) {
    runRpc()
    return
  }

  const templateCount = reloadPromptTemplates(false)

  const view = currentView()
  const sessionMeta = sessions.meta(sessionId)
  const columns = process.stdout.columns || 100
  write('\n')
  write(`  ${c.cyan('▌')} ${c.bold('metis')} ${c.dim(`终端版 v${pkg.version}`)}\n`)
  write(`  ${c.dim('常用操作')}  直接输入任务 · / 命令菜单 · /login 模型 · /sessions 会话\n`)
  write(`  ${' '.repeat(10)}Ctrl+C 中止全部会话 · Ctrl+D 退出 · 运行中 Enter 插话 / Alt+Enter 排队\n`)
  write(`  ${' '.repeat(10)}Ctrl+J 换行 · @文件 引用（Tab 补全）· Esc 关闭面板 / 中止当前会话\n`)
  if (templateCount) write(`  ${c.dim('模板')}      ${templateCount} 个 · /prompts 查看 · /reload 重载\n`)
  write(`  ${c.dim('模型')}      ${terminalSafe(view.model)} ${c.dim(`· 思考 ${view.thinking}`)}\n`)
  write(
    `  ${c.dim('会话')}      ${terminalSafe(view.title || sessionId)} ${c.dim('· 目录')} ${terminalSafe(
      sessionMeta.cwd || '首次运行时自动创建'
    )}\n`
  )
  write(`  ${c.dim('数据')}      ${getDataDir()}\n`)
  write(`  ${c.dim('─'.repeat(Math.max(10, columns - 4)))}\n\n`)

  // Windows 控制台本身支持 ANSI，但 readline 看到 TERM=dumb 会换成不处理退格 / 方向键 / 补全的
  // _ttyWriteDumb，并且 prompt() 只写提示符、不重画输入缓冲（IDE 任务终端就是带着 TERM=dumb 启动的）。
  // Windows 上 TERM 本来就没有实际含义，交互式会话里直接去掉，别让它影响 readline 的每个入口。
  if (process.platform === 'win32' && process.stdout.isTTY && process.env.TERM === 'dumb') delete process.env.TERM
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: PROMPT,
    // Esc 取消后不要长时间把下一次输入当成未知转义序列吃掉。
    escapeCodeTimeout: 100,
    // 菜单打开时 Tab 由按键钩子自行补全，completer 返回空避免 readline 二次 Tab 时把当前行列成候选。
    // 命令名阶段走命令补全；带参数或普通消息里的行尾 @路径 走文件补全。
    completer: (line: string): [string[], string] => {
      if (slashMenuOpen) return [[], line]
      if (line.startsWith('/') && !/\s/.test(line)) return slashCompleter(line)
      return fileRefCompleter(line)
    }
  })
  rlRef = rl
  installRunningEchoFilter()
  bindAskBridge()
  bindElicitBridge()
  replPrompt()

  process.stdout.on('resize', () => {
    // 尺寸变化后旧面板坐标不再可靠；关闭并丢弃预留空间，下一次输入时重建。
    closeSlashMenu()
    slashPanelReserved = false
    if (loginPicker || loginPendingKey) {
      loginPicker = null
      loginPendingKey = null
      disableKeyMask()
      loginPanelOpen = false
      loginPanelReserved = false
      // 登录态是带着 suspendHistory() 进去的：这里清场必须把历史还回去，
      // 否则 suspendHistory 因残留标记永久早退，↑↓ 会把历史行拉进命令面板
      restoreHistory()
      rlRef?.setPrompt(PROMPT)
      clearEditorLine()
      replPrompt()
    }
  })

  /** 上一次 return 的时刻：\r\n 成对出现时后面的 \n 只是换行符的一半（readline 自己会忽略），不能当 Ctrl+J。 */
  let lastReturnAt = 0
  process.stdin.prependListener('keypress', (_str, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
    if (quitting || !rlRef) return
    const name = key?.name

    if (loginPendingKey) {
      if (name === 'escape') {
        setImmediate(() => cancelLoginPicker('已取消输入'))
      }
      return
    }

    if (loginPicker) {
      if (name === 'up' || name === 'down') {
        const line = rlRef.line
        setImmediate(() => moveLoginSelection(name, line))
        return
      }
      if (name === 'escape' || (key.ctrl && name === 'l')) {
        setImmediate(() => cancelLoginPicker())
        return
      }
      if (name === 'return' || name === 'enter') return
      setImmediate(paintLoginPicker)
      return
    }

    if (slashMenuOpen && (name === 'up' || name === 'down')) {
      // 先记下原输入；readline 会把它当成历史导航，下一拍再恢复并移动选择。
      const line = rlRef.line
      setImmediate(() => moveSlashSelection(name, line))
      return
    }
    if (slashMenuOpen && name === 'tab') {
      // 自定义补全：避免 readline 在命令面板下方另起候选行。
      setImmediate(completeSlashSelection)
      return
    }
    if (key.ctrl && name === 'l') {
      // Ctrl+L 清屏后面板空间失效，让下一次按键重新开辟。
      closeSlashMenu()
      slashPanelReserved = false
    }
    // Ctrl+J（\n）：多行输入。Node 24 的 readline 把 \n 解析成 name:'enter' 并照常 emit line，
    // 这里只记下目标内容并置 suppressNextLine，由 handleSubmittedLine 恢复编辑状态、不提交。
    // 管道输入（脚本 / 测试）的每行都以 \n 结尾，必须照常提交，不做多行。
    if (name === 'enter' && !key.meta && process.stdin.isTTY) {
      if (!pasteLines && Date.now() - lastReturnAt > 500) {
        const editor = editorState()
        if (editor) {
          multilineRestore = {
            line: editor.line.slice(0, editor.cursor) + '\n' + editor.line.slice(editor.cursor),
            cursor: editor.cursor + 1,
            historyLength: editor.history.length
          }
          suppressNextLine = true
        }
      }
      return
    }
    // Alt+Enter = 排队跟进。readline 把 ESC+CR 解析成 return+meta 后，meta 分支里没有 return，
    // 既不 emit line 也不改缓冲，只能在这里自己取草稿提交（否则按了没有任何反应）。
    if ((name === 'return' || name === 'enter') && key.meta) {
      const editor = editorState()
      if (!editor) return
      const draft = editor.line
      if (!draft.trim()) return
      editor.line = ''
      editor.cursor = 0
      editor.historyIndex = -1
      nextSubmitFollowUp = true
      setImmediate(() => handleSubmittedLine(draft))
      return
    }
    if (name === 'return' || name === 'enter') {
      if (name === 'return') lastReturnAt = Date.now()
      // 普通 Enter = 运行中插话 / 空闲直接发送，统一交给 handleSubmittedLine。
      acceptSlashSelection()
      return
    }
    setImmediate(updateSlashMenu)
  })

  // readline 有输入内容时可能把单独 ESC 当 meta 前缀而不发 keypress；
  // 原始字节里长度恰为 1 的 ESC 才按取消处理，并留 30ms 给可能被拆包的箭头序列。
  let loginEscTimer: NodeJS.Timeout | null = null
  let slashEscTimer: NodeJS.Timeout | null = null
  process.stdin.prependListener('data', (chunk: Buffer | string) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const escapeAlone = bytes.length === 1 && bytes[0] === 0x1b

    if (slashMenuOpen && escapeAlone) {
      if (slashEscTimer) clearTimeout(slashEscTimer)
      // 预留 30ms：慢链路可能把 ↑/↓ 的 ESC 序列拆包，不能把前缀 ESC 当取消。
      slashEscTimer = setTimeout(() => {
        slashEscTimer = null
        // 只关面板、保留已输入的内容（与 Codex / Claude Code / pi 一致），光标回到行尾。
        // 记下这一行：readline 随后还会把这次 Esc 报成 keypress，不记住就会立刻重新弹出面板。
        // 不释放预留的 6 行：那些行还在光标下方，重开面板直接复用，否则每按一次 Esc 就多留一块空白。
        slashMenuDismissedLine = rlRef?.line ?? null
        closeSlashMenu()
      }, 30)
      slashEscTimer.unref?.()
      return
    }
    if (slashEscTimer) {
      clearTimeout(slashEscTimer)
      slashEscTimer = null
    }

    // 粘贴多行：readline 把每个换行都当成一次回车、拆成多次 line emit。开一个批次，
    // 这批行在 handleSubmittedLine 里只攒不提交；stdin 安静 50ms 后合并回一条多行草稿（Codex / pi 的做法）。
    // 只对交互式终端生效：管道输入（脚本 / 测试）整段到达时要逐行执行。
    if (process.stdin.isTTY && !loginPicker && !loginPendingKey && isPasteChunk(bytes)) {
      if (!pasteLines) {
        pasteLines = []
        pasteRows = 0
        pasteHistoryLength = editorState()?.history.length ?? -1
      }
      if (pasteTimer) clearTimeout(pasteTimer)
      pasteTimer = setTimeout(finishPaste, 50)
      pasteTimer.unref?.()
    }

    // Esc 的三家标准语义（面板之外）：
    //   ask 等待 → 等同拒绝本次提问；elicitation 填写 → 拒绝；运行中 → 中止本轮（队列保留）。
    if (escapeAlone && !loginPicker && !loginPendingKey) {
      setTimeout(() => {
        if (pendingAsk) {
          write(`  ${c.dim('（已拒绝本次提问）')}\n`)
          answerPendingAsk(pendingAsk, '')
        } else if (pendingElicit) {
          write(`  ${c.dim('（已拒绝本次补充输入）')}\n`)
          answerMcpElicit(pendingElicit.callId, 'decline')
          pendingElicit = null
          rlRef?.setPrompt(PROMPT)
          presentNextAsk()
          presentNextElicit()
          if (!pendingAsk && !pendingElicit) replPrompt()
        } else if (runner.isRunning(sessionId)) {
          write(`  ${c.dim('已中止本轮（待提交队列已保留）')}\n`)
          // 只中止当前会话，后台会话不受误伤；Ctrl+C 的 abortAll 保持不变
          runner.abort(sessionId)
        } else if (runningIds.size > 0) {
          // 当前会话空闲但后台还在跑：Esc 不能静默无反应，得告诉用户怎么停掉正在跑的任务
          if (isTTY && promptVisible && rlRef) {
            paintPanel(() => clearInputEcho(rlRef!.line, promptWidthForMode(promptMode || 'normal')))
            // readline 记的行数已因上面的清行失效：归零后下一次 prompt 才会从新行重画（同 restoreDraft）
            ;(rlRef as unknown as { prevRows?: number }).prevRows = 0
          }
          write(`  ${c.dim('当前会话没有运行中的任务；后台仍在运行：Ctrl+C 中止全部，或 /switch 切过去再按 Esc')}\n`)
          replPrompt()
        }
      }, 30).unref?.()
      return
    }

    if (!loginPicker && !loginPendingKey) return
    if (loginEscTimer) {
      clearTimeout(loginEscTimer)
      loginEscTimer = null
    }
    if (escapeAlone) {
      loginEscTimer = setTimeout(() => {
        loginEscTimer = null
        cancelLoginPicker('已取消')
      }, 30)
      loginEscTimer.unref?.()
    }
  })

  const handleSubmittedLine = (rawLine: string): void => {
    // Node 24 实测：多行缓冲提交的 line 事件恒为正序、以 \r 分隔（如 abc\rdef）；反序只出现在
    // 历史条目的存储里，而 ↑ 召回时 readline 已把缓冲还原成含 \n 的正序内容。
    // 因此这里只需把 \r 换回 \n，无需任何反转分支。
    const line = rawLine.includes('\r') ? rawLine.split('\r').join('\n') : rawLine
    // 运行中的排队输入没有回显；不能再按“输入行仍在终端上”的假设向上清行。
    const editorEchoHidden = runner.isRunning(sessionId) && !pendingAsk && !pendingElicit && !loginPendingKey && !loginPicker
    // 清掉已打印的提示符/输入行，让输出从行首开始（管道输出时是 no-op）
    const promptWidth = loginPendingKey ? 10 : loginPicker ? 2 : pendingAsk || pendingElicit ? 5 : 2
    if (suppressNextLine) {
      // 两种情况都只恢复输入行、不提交：面板把 /th 补成了 /thinking␠（停在参数位）；
      // Ctrl+J 插入换行（readline 照常 emit 了换行前的整行内容）。
      suppressNextLine = false
      nextSubmitFollowUp = false
      const editor = editorState()
      const restore = multilineRestore
      multilineRestore = null
      let next = line
      if (restore) {
        next = restore.line
        // readline 把换行前的内容当一条历史加进去了：按键后历史确实变长才撤回，避免误删同名旧记录
        if (editor && editor.history.length > restore.historyLength && editor.history[0] === rawLine) editor.history.shift()
        if (isTTY && !editorEchoHidden) paintPanel(() => clearInputEcho(line, promptWidth))
      }
      if (editor) {
        editor.historyIndex = -1
        restoreDraft(next, restore ? restore.cursor : next.length)
      }
      promptVisible = true
      promptMode = currentPromptMode()
      return
    }
    if (pasteLines) {
      // 粘贴拆出来的一行：只攒不提交，撤回 readline 刚加的历史；整批结束后由 finishPaste 合并回草稿。
      const editor = editorState()
      // 历史确实因本批变长才撤回，避免误删同名旧记录（与 Ctrl+J 分支同一守卫）
      if (editor && editor.history.length > pasteHistoryLength && editor.history[0] === rawLine) editor.history.shift()
      pasteLines.push(line)
      // 首行带着提示符回显；后续行由 readline 顶格回显
      pasteRows += inputLineRows(line, pasteLines.length === 1 ? promptWidth : 0)
      return
    }
    closeSlashMenu()
    // Alt+Enter 的标记只对这一次提交有效；命令 / 提问分支会直接丢弃它
    const submitMode: 'steer' | 'followUp' = nextSubmitFollowUp ? 'followUp' : 'steer'
    nextSubmitFollowUp = false
    const text = line.trim()
    if (isTTY && !editorEchoHidden) {
      paintPanel(() => clearInputEcho(line, promptWidth))
      promptVisible = false
      promptMode = ''
    }
    if (loginPendingKey) {
      submitLoginKey(line)
      return
    }
    if (loginPicker) {
      submitLoginPicker(text)
      return
    }
    // 先于空行判断：挂起的提问要把（哪怕是空的）输入当成答案，而不是再弹一个提示符
    if (pendingAsk) {
      answerPendingAsk(pendingAsk, text)
      return
    }
    if (pendingElicit) {
      answerPendingElicit(text)
      return
    }
    if (!text) {
      replPrompt()
      return
    }
    if (text.startsWith('!')) {
      void runShellShortcut(text)
      return
    }
    if (text.startsWith('/')) {
      // 运行中的命令输入没有回显；先换行，保证命令输出不粘在流式正文后面。
      if (editorEchoHidden) write('\n')
      // 同一批 stdin 里可能连续到达多条命令（readline 同步逐行 emit）：
      // 不能用 busy 丢弃，否则后面的命令凭空消失——入队逐个执行
      commandQueue.push(text)
      void drainCommands()
      return
    }

    let attachments = pendingAttachments
    pendingAttachments = undefined
    if (/@/.test(text)) {
      const refs = collectFileRefs(text, attachments)
      attachments = refs.attachments
      if (refs.failed.length) {
        write(`  ${c.dim(`未作为附件（不存在、非普通文件、空文件或超过大小限制）：${refs.failed.join('、')}`)}\n`)
      }
    }
    submitUserTask(text, attachments, submitMode)
    // run 结束后由 run_end 事件恢复提示符；这里不阻塞读行
  }
  rl.on('line', handleSubmittedLine)

  rl.on('SIGINT', () => {
    closeSlashMenu()
    // /quit 之后、进程真正退出前（80ms 窗口）再按 Ctrl+C 不必再走一遍
    if (quitting) return
    if (loginPicker || loginPendingKey) {
      cancelLoginPicker('已取消')
      return
    }
    if (activeLogin) {
      activeLogin.cancel('用户取消登录')
      activeLogin = null
      return
    }
    if (bangAbort) {
      bangAbort.abort()
      write(c.dim('\n已中止这条命令。\n'))
      return
    }
    if (isRunning()) {
      // 第二次 Ctrl+C 强制退出：防止 provider 挂起（idle 看门狗）时永远退不出去
      if (sigintPending) {
        write(c.dim('\n强制退出。\n'))
        exitSoon(130)
        return
      }
      sigintPending = true
      // 可能已经 /switch 到别的会话：中止全部，保证没有失联的 run
      runner.abortAll()
      write(`  ${c.yellow('正在中止运行中的任务…（再按一次 Ctrl+C 强制退出）')}\n`)
      return
    }
    // 空闲状态：第一次清空输入并提示，2 秒内再按一次才退出（与 Claude Code / Codex / pi 一致）
    if (sigintPending) {
      write(c.dim('\n再见。\n'))
      runner.abortAll()
      exitSoon(0)
      return
    }
    sigintPending = true
    clearEditorLine()
    paintPanel(() => write('\r\x1b[2K'))
    promptVisible = false
    promptMode = ''
    write(`${c.yellow('再按一次 Ctrl+C 退出；输入 /help 查看命令。')}\n`)
    replPrompt()
    // 2 秒后自动撤销确认状态
    setTimeout(() => {
      sigintPending = false
    }, 2_000).unref?.()
  })

  rl.on('close', () => {
    closeSlashMenu()
    loginPicker = null
    loginPendingKey = null
    disableKeyMask()
    loginPanelOpen = false
    loginPanelReserved = false
    // /quit 已经决定退出：管道输入关闭会紧跟着触发 close，别再打一遍"再见"
    if (quitting) return
    if (isRunning()) {
      // Ctrl+D / 输入流关闭：任务还在跑，记下状态等它收尾后按结果退出（run_end 里处理）
      stdinClosed = true
      write(c.dim('\n（输入流已关闭；任务仍在运行，结束后自动退出）\n'))
      return
    }
    write(c.dim('\n再见。\n'))
    runner.abortAll()
    exitSoon(0)
  })
}
