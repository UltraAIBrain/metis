import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ProjectApprovalMode } from '@shared/types'
import { atomicWriteFile } from '../../atomic-write'
import { paths } from '../../paths'
import type { ToolResult } from './types'

/**
 * bash 命令的前置静态筛查——判定与强制分离（借鉴 Codex execpolicy 的分层思想）：
 * 判定层只回答「直接执行 / 先问用户」，绝不放行或拦截本身；
 * 真正的门是用户确认。判定层被打穿最多多一次确认，而不是一次事故。
 *
 * 它是黑名单启发式而不是沙箱：没列到的破坏性命令不会被发现，
 * 文件形式的解释器执行（python x.py）也刻意不询问。
 */

/** 包装器解包深度封顶，超限按未解包处理 */
const MAX_UNWRAP_DEPTH = 8
/**
 * 永不写入 allowlist 的入口：解释器 / 提权 / 删除原语 / 任意代码执行器——
 * 记住它们等于把整个工具面交给模型
 */
export const RED_LINE = new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'python',
  'py',
  'node',
  'perl',
  'ruby',
  'php',
  'sudo',
  'doas',
  'su',
  'rm',
  'powershell',
  'pwsh',
  'cmd',
  'iex',
  'invoke-expression',
  'wsl',
  'npx',
  'eval',
  'flock',
  'osascript'
])
/** 敏感文件名模式：read / edit / write 与 HTML 预览默认拒绝（可按配置放行） */
const SENSITIVE_NAME =
  /(^|[\\/])(\.env[^\\/]*|[^\\/]*credential[^\\/]*|\.git-credentials|id_rsa[^\\/]*|id_ed25519[^\\/]*|id_ecdsa[^\\/]*|.*\.pem)$/i
/** 内联执行入口：带 -c / -Command / /c 之类开关时等价于任意命令 */
const INLINE_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd'])
const INLINE_LANGS = new Set(['python', 'py', 'node', 'perl', 'ruby', 'php', 'lua'])
/**
 * 包装器：真实命令在它们后面，中间隔着选项和位置参数（timeout 的时长、flock 的锁文件）。
 * 解包后拿不到真实命令时它们也不能被「记住」
 */
const WRAPPERS = new Set([
  'env',
  'command',
  'nohup',
  'nice',
  'time',
  'exec',
  'xargs',
  'watch',
  'timeout',
  'setsid',
  'flock',
  'strace',
  'busybox',
  'start',
  'call',
  'parallel'
])
const NEVER_REMEMBER = new Set([...RED_LINE, ...WRAPPERS])
/** 各命令里「后面跟一个值」的选项（一律小写比较：解包后的参数是小写的） */
const VALUE_OPTIONS: Record<string, string[]> = {
  bash: ['-o', '--rcfile', '--init-file', '--options'],
  sh: ['-o', '--rcfile'],
  zsh: ['-o'],
  dash: ['-o'],
  ksh: ['-o'],
  python: ['-w', '-x', '--warn'],
  py: ['-w', '-x', '--warn'],
  node: [
    '-r',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--conditions',
    '--title',
    '--redirect-warnings',
    '--openssl-config',
    '--experimental-default-type',
    '--trace-event-dir',
    '--watch-path'
  ],
  perl: ['-m', '-i', '-f'],
  ruby: ['-r', '-i', '-c', '-k', '--require', '--include', '--encoding'],
  powershell: [
    '-executionpolicy',
    '-windowstyle',
    '-workingdirectory',
    '-inputformat',
    '-outputformat',
    '-psconsolefile',
    '-settingsfile',
    '-custompipename',
    '-version',
    '-configurationname'
  ]
}
VALUE_OPTIONS.pwsh = VALUE_OPTIONS.powershell as string[]
/** 包装器自己的值选项（短选项与值是分开的两个 token） */
const WRAPPER_VALUE_OPTIONS: Record<string, RegExp> = {
  env: /^-(u|C)$/,
  nice: /^(-n|--adjustment)$/,
  time: /^(-o|-f|--output|--format)$/,
  timeout: /^(-k|-s|--kill-after|--signal)$/,
  xargs: /^-(I|n|P|s|L|d|E|a|f|J)$/,
  watch: /^(-n|--interval)$/,
  strace: /^-(o|e|p|s|b|D|E)$/,
  flock: /^(-w|-o|-E)$/
}
const INLINE_REASON = '解释器内联执行（等价于任意命令）'

export interface CommandScan {
  /** 每个顶层段解包后的真实命令头，外加包装器名与后缀扫描命中的命令头 */
  firstTokens: string[]
  /**
   * 无法安全拆解（含括号/重定向/命令替换/换行，或引号没有闭合）：
   * 整条命令逐个后缀做危险扫描，不做部分信任
   */
  opaque: boolean
  /** 命中的危险模式描述；null 表示未见已知危险模式 */
  dangerous: string | null
  /** 触发危险判定的真实命令头；「允许并记住」记的是它，而不是包装器 */
  dangerousHead: string | null
}

interface Danger {
  head: string
  reason: string
}

interface QuoteStyle {
  /** 单引号是否算引号（cmd.exe 里 ' 是普通字符） */
  singleQuote: boolean
  /** 转义字符；null = 没有 */
  escape: string | null
  /** 双引号内转义是否生效（cmd 的 ^ 在引号内是普通字符） */
  escapeInDouble: boolean
}

/**
 * 三种 shell 的引号约定。筛查不知道命令最终跑在哪个 shell 里（auto / 用户可切换），
 * 所以对三者各解析一遍取并集：按某种约定藏得住的分隔符，在另一种约定下会暴露出来
 * （`echo it's & del …` 在 cmd 里是两条命令，在 bash 里只是一段字符串）。
 */
const QUOTE_STYLES: QuoteStyle[] = [
  { singleQuote: true, escape: '\\', escapeInDouble: true },
  { singleQuote: true, escape: '`', escapeInDouble: true },
  { singleQuote: false, escape: '^', escapeInDouble: false }
]

interface Parsed {
  segments: string[][]
  /** 引号是否全部闭合；未闭合时切段位置不可信 */
  balanced: boolean
}

/** 按一种引号约定分词；split 为真时在引号外的 ; | & && || 处切成顶层段 */
function parse(command: string, style: QuoteStyle, split: boolean): Parsed {
  const segments: string[][] = []
  let tokens: string[] = []
  let cur = ''
  let quote: string | null = null
  const cut = (): void => {
    if (cur) tokens.push(cur)
    cur = ''
    segments.push(tokens)
    tokens = []
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (style.escape && ch === style.escape && quote === '"' && style.escapeInDouble) cur += command[++i] ?? ''
      else cur += ch
      continue
    }
    if (ch === '"' || (style.singleQuote && ch === "'")) quote = ch
    else if (style.escape && ch === style.escape) cur += command[++i] ?? ''
    else if (split && (ch === ';' || ch === '|' || ch === '&')) {
      if (command[i + 1] === ch) i++
      cut()
    } else if (/\s/.test(ch)) {
      if (cur) tokens.push(cur)
      cur = ''
    } else cur += ch
  }
  cut()
  return { segments, balanced: quote === null }
}

/**
 * 命令名归一：取路径末段、去掉 .exe / .cmd / .bat、带版本号的 python 归到 python。
 * `C:\Windows\System32\cmd.exe /c` 与 `cmd /c` 是同一件事
 */
function normalizeName(raw: string): string {
  let name = raw.toLowerCase()
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  if (cut >= 0) name = name.slice(cut + 1)
  name = name.replace(/\.(exe|cmd|bat|com)$/, '')
  if (/^python(\d+(\.\d+)*)?$/.test(name)) return 'python'
  return name
}

/** 包装器自己的选项、值与位置参数要跳过多少个 token，后面才是真实命令 */
function wrapperOffset(name: string, tokens: string[], start: number): number {
  let i = start
  const takes = WRAPPER_VALUE_OPTIONS[name]
  const isOption = (t: string): boolean => t.startsWith('-') || ((name === 'start' || name === 'call') && t.startsWith('/'))
  while (i < tokens.length && isOption(tokens[i])) i += takes && takes.test(tokens[i]) ? 2 : 1
  // timeout 的时长、flock 的锁文件是位置参数；nice 的 -10 / +5 是紧贴的调整值
  if (name === 'timeout' || name === 'flock') {
    if (i < tokens.length && !isOption(tokens[i])) i++
  } else if (name === 'nice' && i < tokens.length && /^[-+]\d+$/.test(tokens[i])) {
    i++
  }
  return i - start
}

interface Unwrapped {
  head: string
  /** 小写参数：规则按小写比较 */
  rest: string[]
  /** 原始大小写的参数：区分大小写的开关（git branch -D）用 */
  raw: string[]
}

/**
 * 解包包装器前缀，拿到真实命令与其后的参数。
 * sudo / doas 是终点（head 保持 sudo / doas）：提权本身就是拦截对象，不能越过它去「记住」内层命令。
 */
function unwrap(tokens: string[]): Unwrapped {
  const lowered = tokens.map((t) => t.toLowerCase())
  let i = 0
  let depth = 0
  while (i < tokens.length && depth < MAX_UNWRAP_DEPTH) {
    const name = normalizeName(tokens[i])
    const stop = (head: string): Unwrapped => ({ head, rest: lowered.slice(i + 1), raw: tokens.slice(i + 1) })
    if (name === 'sudo' || name === 'doas') return stop(name)
    if (name === 'su') {
      const tail = lowered.slice(i + 1)
      if (tail.includes('-c') || tail.some((t) => t.startsWith('--command'))) return stop('su')
      i++
      while (i < tokens.length && tokens[i].startsWith('-')) i++
      if (i < tokens.length && !tokens[i].startsWith('-')) i++
      depth++
      continue
    }
    // flock -c "…" 把命令交给 -c；其余形态的第一个位置参数是锁文件
    if (name === 'flock' && lowered.slice(i + 1).includes('-c')) return stop('flock')
    if (!WRAPPERS.has(name)) break
    i++
    i += wrapperOffset(name, tokens, i)
    depth++
  }
  return { head: normalizeName(tokens[i] ?? ''), rest: lowered.slice(i + 1), raw: tokens.slice(i + 1) }
}

/** 内联开关：命令名与第一个非选项参数之间，这类开关之后跟的才是脚本 */
function isInlineFlag(head: string, t: string): boolean {
  if (INLINE_SHELLS.has(head)) {
    return (
      (t.length <= 5 && /^-[a-z]+$/.test(t) && t.includes('c')) ||
      t.startsWith('-command') ||
      t.startsWith('-encodedcommand') ||
      t === '-enc' ||
      t === '/c' ||
      t === '/k'
    )
  }
  if (head === 'node') return ['-e', '--eval', '-p', '--print', '-pe'].includes(t)
  if (head === 'python' || head === 'py') return t === '-c'
  if (head === 'perl') return /^-[a-z]*[eE]$/.test(t)
  if (head === 'ruby' || head === 'lua') return t === '-e'
  if (head === 'php') return t === '-r'
  return false
}

/** 这个选项后面跟一个值：下一个 token 不是脚本，不能在内联开关扫描里停下 */
function takesValue(head: string, t: string): boolean {
  const options = VALUE_OPTIONS[head]
  if (options) {
    // 长选项按前缀匹配（PowerShell 的 -Exec Bypass 就是 -ExecutionPolicy Bypass）
    if (options.some((o) => o.startsWith('--') && t.startsWith(o) && t.length >= 4)) return true
    if (options.includes(t)) return true
  }
  // shell 的合并短选项以 o / O 结尾时后面跟值：-euo pipefail
  return INLINE_SHELLS.has(head) && t.length > 2 && /^-[a-z]*[oO]$/.test(t)
}

function inlineOptions(head: string, rest: string[]): boolean {
  if (head === 'iex' || head === 'invoke-expression' || head === 'eval') return true
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (!t.startsWith('-') && !(head === 'cmd' && t.startsWith('/'))) break
    if (isInlineFlag(head, t)) return true
    if (takesValue(head, t)) i++
  }
  return false
}

/** 对每个后缀做一次头部判定：重定向、管道、包装器选项后面的命令都藏不住 */
function suffixDanger(tokens: string[]): Danger | null {
  for (let i = 1; i < tokens.length; i++) {
    const danger = dangerousReason(tokens.slice(i))
    if (danger) return danger
  }
  return null
}

const positionalOf = (rest: string[]): string[] => rest.filter((t) => !t.startsWith('-'))
/** git 的全局值选项：其后跟一个独立 token 作为值（小写比较），取子命令前要先跳过 */
const GIT_VALUE_OPTIONS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
  '--attr-source',
  '--super-prefix'
])
/**
 * 已知 git 子命令：只用于「拿不到可信子命令」时的兜底判断。
 * 别名（`git co main`）不在此列，因此兜底只看破坏性 token，不因为名字不认识就直接判危险。
 * 名单不全的代价只是多一次确认，不会漏掉破坏性参数。
 */
const GIT_SUBCOMMANDS = new Set(
  (
    'add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore ' +
    'check-mailmap check-ref-format checkout cherry cherry-pick citool clean clone column commit ' +
    'commit-graph commit-tree config count-objects describe diff diff-files diff-index diff-tree ' +
    'difftool fast-export fast-import fetch filter-branch for-each-ref format-patch fsck gc grep ' +
    'gui hash-object help init instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo ' +
    'mailsplit maintenance merge merge-base merge-file merge-index merge-tree mergetool mktag ' +
    'mktree multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune prune-packed ' +
    'pull push range-diff read-tree rebase reflog remote repack replace request-pull rerere reset ' +
    'restore rev-list rev-parse revert rm send-email shortlog show show-branch show-index show-ref ' +
    'sparse-checkout stash status stripspace submodule switch symbolic-ref tag unpack-objects ' +
    'update-index update-ref update-server-info var verify-commit verify-pack verify-tag version ' +
    'whatchanged worktree lfs svn scalar'
  ).split(' ')
)
/**
 * 破坏性 token：子命令不可信时（被不认识的全局值选项吃掉，或是不在名单里的别名），
 * 只要参数里出现这些就仍按危险处理——宁可误报一次，不可漏放强推 / 丢弃改动。
 */
const GIT_DESTRUCTIVE_TOKENS = new Set(['-f', '-d', '--force', '--mirror', '--delete', '--hard'])
const gitDestructive = (rest: string[]): boolean =>
  rest.some((t) => GIT_DESTRUCTIVE_TOKENS.has(t) || t.startsWith('--force=') || t.startsWith('+'))

/**
 * 解包 git 的全局值选项（-C ../other、-c key=value、--git-dir x 等）后返回 [子命令, 之后的参数]。
 * 不解包时 `git -C ../other push -f` 的子命令会被解成路径，全部 git 危险规则落空。
 */
const gitSubcommand = (rest: string[]): { sub: string; after: string[] } => {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    // 等号形式（--git-dir=x、--exec-path=x）的值在同一条 token 里，不能再多跳一个 token
    if (/^--[^=]+=/.test(t)) continue
    if (GIT_VALUE_OPTIONS.has(t)) {
      i++ // 连同它的值一起跳过
      continue
    }
    if (t.startsWith('-')) continue
    return { sub: t, after: rest.slice(i + 1) }
  }
  return { sub: '', after: [] }
}

/**
 * git 全局选项区里的 -c 是否等价于内联执行：值里带 ! 时 git 会交给 shell 跑；
 * core.pager 的值带 shell 元字符同样会执行命令。纯别名映射到普通子命令（alias.co=checkout）没有这个风险。
 * 只扫子命令之前的全局区：`git commit -m "…"` 里子命令自己的参数不参与判定。
 */
const gitInlineConfig = (rest: string[]): boolean => {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (!t.startsWith('-')) return false // 走到子命令，全局区结束
    if (t === '--') return false
    // 只认小写 -c：`-C <目录>` 是切目录，不执行任何东西（rest 用原始大小写传入）
    if (t === '-c' || (t.startsWith('-c') && t.length > 2)) {
      const value = t === '-c' ? (rest[i + 1] ?? '') : t.slice(2)
      if (value.includes('!')) return true
      if (value.startsWith('core.pager') && /[;|&$`()<>]/.test(value)) return true
      if (t === '-c') i++
      continue
    }
    if (GIT_VALUE_OPTIONS.has(t)) i++
  }
  return false
}

/** 危险模式判定（以解包后的命令头为命令名）：返回原因与真实命令头，无命中返回 null */
function dangerousReason(tokens: string[]): Danger | null {
  const { head, rest, raw } = unwrap(tokens)
  if (!head) return null
  // 提权只看命令位置：grep sudo / git commit -m "sudo" 不算
  if (head === 'sudo' || head === 'doas') return { head, reason: '提权执行（sudo/doas）' }
  const shell = INLINE_SHELLS.has(head)
  const lang = INLINE_LANGS.has(head)
  if ((shell || lang) && rest.length === 0) {
    return { head, reason: '解释器无参数执行（大概率在吃管道输入的脚本）' }
  }
  const positional = positionalOf(rest)
  if (head === 'su' && (rest.includes('-c') || rest.some((t) => t.startsWith('--command')))) return { head, reason: INLINE_REASON }
  if (head === 'flock' && rest.includes('-c')) return { head, reason: INLINE_REASON }
  if (head === 'osascript' && rest.includes('-e')) return { head, reason: INLINE_REASON }
  if (head === 'npx' && rest.includes('-c')) return { head, reason: INLINE_REASON }
  if (head === 'npm' && ['exec', 'x'].includes(rest[0] ?? '') && rest.includes('-c')) return { head, reason: INLINE_REASON }
  // wsl 不带 -e 时把其余参数直接交给 Linux 侧的 shell：等价于任意命令
  if (head === 'wsl' && (positional.length > 0 || rest.includes('-e') || rest.includes('--exec') || rest.includes('--'))) {
    return { head, reason: '通过 wsl 在 Linux 侧执行命令' }
  }
  if (inlineOptions(head, rest)) return { head, reason: INLINE_REASON }
  if (head === 'rm') {
    const aggressive = rest.some(
      (f) => f === '--force' || f === '--recursive' || (f.startsWith('-') && !f.startsWith('--') && /[rf]/.test(f.slice(1)))
    )
    if (aggressive || rest.length === 0) return { head, reason: 'rm 强制/递归删除' }
  }
  if (head === 'chmod' && rest.some((t) => /^0?7{3}$/.test(t))) return { head, reason: 'chmod 777 全开放权限' }
  if (head === 'git') {
    // -c 的值带 ! / core.pager 带 shell 元字符等价于内联执行，对齐 npx -c 的拦截方式；
    // 纯别名映射到普通子命令（git -c alias.co=checkout co main）不再误判成内联。
    // 用原始大小写的参数判定：-C（切目录）与 -c（配置）在 lower 化后无法区分
    if (gitInlineConfig(raw)) return { head, reason: INLINE_REASON }
    const { sub, after } = gitSubcommand(rest)
    // 兜底：全局值选项没被识别时 sub 会解成那个值（git --super-prefix x push -f 的 sub 是 x），
    // 整段 git 规则都会落空。子命令不可信就只做最保守的破坏性 token 检查，宁可误报不可漏报。
    if (!GIT_SUBCOMMANDS.has(sub) && gitDestructive(rest)) {
      return { head, reason: 'git 子命令无法识别但带破坏性参数' }
    }
    const gitPositional = positionalOf(after)
    // --force-with-lease 是安全推法不算强推；只有裸 --force（或 --force=x）才算
    const forcePush =
      rest.some(
        (t) =>
          t === '-f' || t === '-d' || t === '--force' || t.startsWith('--force=') || t === '--mirror' || t === '--delete'
      ) || gitPositional.some((t) => t.startsWith('+'))
    if (sub === 'push' && forcePush) return { head, reason: 'git push 强推 / 删除远端分支' }
    if (sub === 'reset' && rest.includes('--hard')) return { head, reason: 'git reset --hard 丢弃改动' }
    if (sub === 'clean' && (rest.includes('--force') || rest.some((t) => /^-[a-z]*f[a-z]*$/.test(t) && !t.includes('n')))) {
      return { head, reason: 'git clean 强制删除未跟踪文件' }
    }
    if (sub === 'checkout' && (rest.includes('--') || gitPositional.includes('.') || gitPositional.includes(':/'))) {
      return { head, reason: 'git checkout 丢弃未提交改动' }
    }
    if (sub === 'restore' && !rest.includes('--staged')) return { head, reason: 'git restore 丢弃未提交改动' }
    if (sub === 'stash' && ['drop', 'clear'].includes(gitPositional[0] ?? '')) return { head, reason: 'git stash drop/clear 丢弃储藏' }
    if (sub === 'branch' && (raw.includes('-D') || (rest.includes('--delete') && rest.includes('--force')))) {
      return { head, reason: 'git branch -D 强制删除分支' }
    }
  }
  if (head === 'mkfs' || head.startsWith('mkfs.')) return { head, reason: 'mkfs 格式化文件系统' }
  // 写镜像文件（of=disk.img）是常规操作，只有裸写设备才危险
  if (head === 'dd' && rest.some((t) => t.startsWith('of=/dev/') || /^of=\\\\\.\\physicaldrive/i.test(t))) {
    return { head, reason: 'dd 裸写设备' }
  }
  if (['shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer', 'restart-computer'].includes(head)) {
    return { head, reason: '关机 / 重启命令' }
  }
  if (head === 'reg' && ['add', 'delete', 'import'].includes(rest[0] ?? '')) return { head, reason: 'reg 写注册表' }
  if (['del', 'erase', 'rd', 'rmdir'].includes(head) && rest.some((t) => t === '/s' || t === '/q' || t.startsWith('-r'))) {
    return { head, reason: 'del/rd 递归删除（Windows）' }
  }
  // Remove-Item 及其别名：-Recurse 可以缩写成 -r / -Rec，不要求同时带 -Force
  if (['remove-item', 'ri'].includes(head) && rest.some((t) => t === '-r' || t.startsWith('-rec'))) {
    return { head, reason: 'Remove-Item 递归删除' }
  }
  if (head === 'find') {
    if (rest.includes('-delete')) return { head, reason: 'find -delete 批量删除' }
    if (rest.some((t) => t === '-exec' || t === '-execdir') && rest.some((t) => ['rm', 'del', 'erase', 'rd', 'rmdir'].includes(t))) {
      return { head, reason: 'find -exec 执行删除' }
    }
  }
  if (head === 'format' || head === 'format-volume') return { head, reason: 'format 格式化' }
  // 包装器解不下去（选项不认识）时，对其余部分逐个后缀再判一次
  if (WRAPPERS.has(head) && tokens.length > 1) return suffixDanger(tokens.slice(1))
  return null
}

/** 不可拆解命令的危险判定：整条的头部 + 每个后缀（重定向/替换后面的东西不假装看得懂，全部按命令起点看一遍） */
function opaqueDanger(tokens: string[]): Danger | null {
  return dangerousReason(tokens) ?? suffixDanger(tokens)
}

/** 主入口：三种引号约定各解析一遍 → 解包 → 危险判定，结果取并集。 */
export function scanCommand(command: string): CommandScan {
  const meta = /[()<>`$\n\r]/.test(command)
  const split = QUOTE_STYLES.map((style) => parse(command, style, true))
  // cmd.exe 的 %VAR% 会被环境变量展开：判定看到的是字面量，执行的却是展开后的值，
  // 含 % 的段按不可拆解处理（→ ask）。% 在 POSIX shell 下少见（多半出现在字符串里），
  // 误伤只是多一次用户确认，可接受。
  const opaque =
    meta ||
    split.some((parsed) => !parsed.balanced) ||
    split.some((parsed) => parsed.segments.some((tokens) => tokens.some((t) => t.includes('%'))))
  const parsedAll = opaque ? QUOTE_STYLES.map((style) => parse(command, style, false)) : split

  const firstTokens: string[] = []
  let dangerous: string | null = null
  let dangerousHead: string | null = null
  const note = (tokens: string[], danger: Danger | null): void => {
    // 段首解包出的命令头 + 命中危险的那个命令头（可能藏在后缀里）都要进 firstTokens，
    // 否则 `xargs sudo rm` 的红线检查看到的是 xargs
    for (const item of [unwrap(tokens).head, danger?.head]) {
      if (item && !firstTokens.includes(item)) firstTokens.push(item)
    }
    if (danger && !dangerous) {
      dangerous = danger.reason
      dangerousHead = danger.head || null
    }
  }
  for (const { segments } of parsedAll) {
    for (const tokens of segments) {
      if (!tokens.length) continue
      note(tokens, opaque ? opaqueDanger(tokens) : dangerousReason(tokens))
    }
  }
  return { firstTokens, opaque, dangerous, dangerousHead }
}

/**
 * 审批模式的纯判定（便于测试）：只回答「直接执行 / 先问用户」，不执行也不拦截。
 * - full：不经审批直接运行，包括红线与不可判定命令；
 * - 未命中危险模式：直接运行（本来就不会弹卡片）；
 * - opaque：无法安全拆解，不能部分信任，也不能记忆；
 * - 任一命令头是红线（rm / sudo / 解释器…）：询问，避免混合段被整体放行；
 * - auto：其余可判定的危险命令直接放行；
 * - manual：用户「允许并记住」过的命令头直接放行，否则询问。
 */
export function approvalDecision(
  mode: ProjectApprovalMode,
  scan: CommandScan,
  remembered: boolean
): 'run' | 'ask' {
  if (!scan.dangerous) return 'run'
  if (mode === 'full') return 'run'
  if (scan.opaque) return 'ask'
  if (!scan.firstTokens.length || scan.firstTokens.some((token) => RED_LINE.has(token))) return 'ask'
  if (mode === 'auto') return 'run'
  return remembered ? 'run' : 'ask'
}

interface AllowlistFile {
  version: 1
  /** canonical cwd → 允许的命令头 */
  projects: Record<string, string[]>
}

function canonical(dir: string): string {
  const abs = resolve(dir)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function readAllowlistFile(): AllowlistFile {
  try {
    const raw = JSON.parse(readFileSync(paths.allowlist(), 'utf8')) as Partial<AllowlistFile>
    if (raw.projects && typeof raw.projects === 'object') return { version: 1, projects: raw.projects }
  } catch {
    /* 缺失或损坏按空处理 */
  }
  return { version: 1, projects: {} }
}

/**
 * 项目级 allowlist：`<数据目录>/allowlist.json` 里按项目目录分组，值为用户确认过
 * 「允许并记住」的命令头。不放在工作目录里——那里模型自己写得进去。
 */
export function readAllowlist(workspace: string): Set<string> {
  const list = readAllowlistFile().projects[canonical(workspace)]
  return new Set(
    Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string' && !NEVER_REMEMBER.has(item.toLowerCase())) : []
  )
}

export function addAllowlistEntry(workspace: string, token: string): void {
  const clean = normalizeName(token)
  if (!clean || NEVER_REMEMBER.has(clean)) return
  const file = readAllowlistFile()
  const key = canonical(workspace)
  const allowed = new Set(Array.isArray(file.projects[key]) ? file.projects[key] : [])
  if (allowed.has(clean)) return
  allowed.add(clean)
  file.projects[key] = [...allowed].sort()
  atomicWriteFile(paths.allowlist(), `${JSON.stringify(file, null, 2)}\n`)
}

/** read / edit / write 工具的敏感文件名判定（.env / 密钥 / 凭据类）。 */
export function isSensitiveFileName(relPath: string): boolean {
  return SENSITIVE_NAME.test(relPath)
}

/**
 * 敏感文件的统一拒绝结果。edit 的 diff 回显同样会把内容带进上下文，
 * write 则会静默覆盖——三者必须与 read 同一策略，否则 deny-read 形同虚设。
 */
export function sensitiveFileDenied(rel: string, verb: string): ToolResult {
  return {
    content:
      `Error: 已按敏感文件策略拒绝${verb}：${rel}（.env / 密钥 / 凭据类文件）。` +
      '如确需操作，可在 设置 → 运行 调整敏感文件策略。',
    isError: true
  }
}
