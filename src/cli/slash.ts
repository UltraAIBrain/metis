export interface SlashCommand {
  name: string
  usage: string
  desc: string
  aliases?: string[]
  /** 必须带参数：菜单里补全后停在参数位，而不是直接执行。 */
  argsRequired?: boolean
}

/** 单一命令元数据：同时驱动 /、/help、未知命令建议、Tab 补全与自动提示。 */
export const COMMANDS: SlashCommand[] = [
  { name: '/help', usage: '/help [命令]', desc: '显示全部命令，或查看单条命令说明' },
  { name: '/new', usage: '/new [目录]', desc: '新建会话；不传目录时首次运行自动创建' },
  { name: '/sessions', usage: '/sessions', desc: '列出全部会话' },
  { name: '/switch', usage: '/switch <编号|id>', desc: '切换会话', argsRequired: true },
  { name: '/login', usage: '/login [编号|服务商|model]', desc: '登录与模型设置（OpenAI OAuth、Z.ai、DeepSeek 等）' },
  { name: '/thinking', usage: '/thinking <low|high|max|reset>', desc: '设置当前会话思考强度', argsRequired: true },
  { name: '/compact', usage: '/compact [auto on|off]', desc: '压缩上下文；可开关自动压缩' },
  { name: '/retry', usage: '/retry', desc: '重试最后一步失败的回复' },
  { name: '/queue', usage: '/queue [run|clear]', desc: '查看、继续或清空待提交队列' },
  { name: '/logout', usage: '/logout [档案id]', desc: '清除 OAuth 登录' },
  { name: '/attach', usage: '/attach <文件>', desc: '给下一条消息添加附件（图片 ≤10MB，文本 ≤256KB）', argsRequired: true },
  { name: '/export', usage: '/export [md|json]', desc: '导出当前会话运行轨迹' },
  { name: '/copy', usage: '/copy', desc: '复制最后一条助手回答到系统剪贴板' },
  { name: '/session', usage: '/session', desc: '显示当前会话统计、文件位置和标签' },
  { name: '/memory', usage: '/memory', desc: '显示记忆文件位置' },
  { name: '/tools', usage: '/tools', desc: '列出可用工具' },
  { name: '/prompts', usage: '/prompts [reload]', desc: '查看或重载 Markdown 提示模板' },
  { name: '/trust', usage: '/trust [manual|auto|full|reset]', desc: '设置当前项目的审批模式' },
  { name: '/branch', usage: '/branch [id prev|next]', desc: '查看或切换兄弟分支（自动总结被放弃路径）' },
  { name: '/clone', usage: '/clone', desc: '把当前会话克隆为独立会话' },
  { name: '/label', usage: '/label [名称]', desc: '给当前消息加标签或书签' },
  { name: '/labels', usage: '/labels', desc: '列出当前会话标签' },
  { name: '/reload', usage: '/reload', desc: '重新加载提示模板' },
  { name: '/quit', usage: '/quit', desc: '退出（Ctrl+D 同效）', aliases: ['/exit'] }
]

/** 由提示模板等资源动态追加的命令；不能覆盖内置命令。 */
let extraCommands: SlashCommand[] = []

export function setExtraCommands(commands: SlashCommand[]): void {
  const reserved = new Set(COMMANDS.flatMap((command) => [command.name, ...(command.aliases ?? [])]))
  const seen = new Set<string>()
  extraCommands = commands.filter((command) => {
    if (!command.name.startsWith('/') || reserved.has(command.name) || seen.has(command.name)) return false
    seen.add(command.name)
    return true
  })
}

export function builtinCommandNames(): string[] {
  return [...new Set(COMMANDS.flatMap((command) => [command.name, ...(command.aliases ?? [])]))]
}

export function getCommands(): SlashCommand[] {
  return extraCommands.length ? [...COMMANDS, ...extraCommands] : COMMANDS
}

/** 终端显示宽度：CJK/全角字符占两列，避免帮助文本右列参差。 */
export function displayWidth(value: string): number {
  let width = 0
  for (const char of value) width += charWidth(char)
  return width
}

function charWidth(char: string): number {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(
    char
  )
    ? 2
    : 1
}

export function padDisplay(value: string, width: number): string {
  return value + ' '.repeat(Math.max(0, width - displayWidth(value)))
}

export function clipDisplay(value: string, width: number): string {
  let out = ''
  let used = 0
  for (const char of value) {
    const next = charWidth(char)
    if (used + next > width) return `${out}…`
    out += char
    used += next
  }
  return out
}

function commandTable(commands: SlashCommand[]): string {
  const width = Math.max(...commands.map((command) => displayWidth(command.usage)))
  return commands.map((command) => `  ${padDisplay(command.usage, width)}  ${command.desc}`).join('\n')
}

/** 动态帮助：包含当前加载的提示模板命令。 */
export function helpText(): string {
  const commands = getCommands()
  return `斜杠命令：\n${commandTable(commands)}\n\n提示：输入 / 自动弹出命令菜单；↑/↓ 选择，Enter 执行，Tab 自动补全。\n输入：Ctrl+J 换行；@文件 引用文件（Tab 补全）；运行中 Enter 插话、Alt+Enter 排队；Esc 关闭面板 / 中止运行。\n登录与模型：/login（总入口）、/login zai、/login zai-coding、/login deepseek、/login model。`
}

export function findCommand(raw: string): SlashCommand | undefined {
  const name = raw.trim().toLowerCase()
  const normalized = name.startsWith('/') ? name : `/${name}`
  return getCommands().find((command) => command.name === normalized || command.aliases?.includes(normalized))
}

function matchCommands(prefix: string): SlashCommand[] {
  const token = prefix.trim().toLowerCase().replace(/^\//, '')
  if (!token) return []
  return getCommands().filter(
    (command) =>
      command.name.slice(1).startsWith(token) ||
      (command.aliases ?? []).some((alias) => alias.slice(1).startsWith(token))
  )
}

export function suggestCommands(prefix: string): SlashCommand[] {
  return matchCommands(prefix).slice(0, 4)
}

/** readline Tab 补全：只对尚未输入空格的命令名做补全，避免误改参数；没有匹配时不动输入行。 */
export function slashCompleter(line: string): [string[], string] {
  if (!line.startsWith('/') || /\s/.test(line)) return [[], line]
  const prefix = line.toLowerCase()
  const names = [...new Set(getCommands().flatMap((command) => [command.name, ...(command.aliases ?? [])]))]
  return [names.filter((name) => name.startsWith(prefix)).sort(), line]
}

export const SLASH_MENU_PAGE_SIZE = 5

export interface SlashMenuRow {
  name: string
  label: string
  desc: string
  selected: boolean
}

export interface SlashMenu {
  rows: SlashMenuRow[]
  total: number
  selected: number
  selectedName?: string
  /** 选中命令必须带参数：补全后停在参数位，不直接执行。 */
  selectedArgsRequired: boolean
  page: number
  pages: number
  labelWidth: number
}

/** 构造命令面板的一页；selected 为全部匹配中的绝对下标。 */
export function buildSlashMenu(line: string, selected: number, columns: number): SlashMenu | null {
  if (!line.startsWith('/') || /\s/.test(line)) return null
  const matches = line === '/' ? getCommands() : matchCommands(line)
  const total = matches.length
  const safe = total ? Math.min(total - 1, Math.max(0, Math.floor(selected))) : 0
  const page = total ? Math.floor(safe / SLASH_MENU_PAGE_SIZE) : 0
  const pages = total ? Math.ceil(total / SLASH_MENU_PAGE_SIZE) : 0
  // 列宽贴着本页最长命令名（加 2 列呼吸感），描述区拿到更多空间；窄终端下留 10 列下限。
  const widest = Math.max(0, ...matches.slice(page * SLASH_MENU_PAGE_SIZE, (page + 1) * SLASH_MENU_PAGE_SIZE).map((c) => displayWidth(c.name.slice(1))))
  const labelWidth = Math.min(20, Math.max(10, widest + 2))
  // 2 列选择标记 + labelWidth + 2 列间隔 + 至少 2 列余量，避免写满整行触发折行。
  const descWidth = Math.max(0, columns - labelWidth - 6)
  const start = page * SLASH_MENU_PAGE_SIZE
  const rows = matches.slice(start, start + SLASH_MENU_PAGE_SIZE).map((command, index) => {
    const args = command.usage.slice(command.name.length).trim()
    return {
      name: command.name,
      label: clipDisplay(command.name.slice(1), labelWidth),
      desc: clipDisplay(args ? `${args}  ${command.desc}` : command.desc, descWidth),
      selected: start + index === safe
    }
  })
  return {
    rows,
    total,
    selected: safe,
    selectedName: total ? matches[safe]?.name : undefined,
    selectedArgsRequired: Boolean(total && matches[safe]?.argsRequired),
    page,
    pages,
    labelWidth
  }
}
