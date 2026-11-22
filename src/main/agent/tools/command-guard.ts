import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFile } from '../../atomic-write'

/**
 * bash 命令的前置静态筛查——判定与强制分离（借鉴 Codex execpolicy 的分层思想）：
 * 判定层只回答「直接执行 / 先问用户」，绝不放行或拦截本身；
 * 真正的门是用户确认。判定层被打穿最多多一次确认，而不是一次事故。
 *
 * 没有内核级沙箱时，这是唯一诚实的防线：让危险命令极少被批准、
 * 执行前必经显式同意、事后 100% 可审计（ask 卡片即审计记录）。
 */

/** 包装器解包深度封顶：sudo env VAR=x bash -c ... 递归解包，超限按不可判定处理 */
const MAX_UNWRAP_DEPTH = 8
/** 永不写入 allowlist 的解释器/危险入口——记住它们等于把整个工具面交给模型 */
export const RED_LINE = new Set([
  'bash',
  'sh',
  'zsh',
  'fish',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'sudo',
  'doas',
  'su',
  'rm',
  'powershell',
  'pwsh',
  'cmd'
])
/** 敏感文件名模式：read 工具默认拒绝（可按配置放行） */
const SENSITIVE_NAME = /(^|[\\/])(\.env[^\\/]*|credentials*|\.git-credentials|id_rsa[^\\/]*|id_ed25519[^\\/]*|id_ecdsa[^\\/]*|.*\.pem)$/i

export interface CommandScan {
  /** 每个顶层段解包包装器后的首 token（小写）；opaque 时只有整条命令的首 token */
  firstTokens: string[]
  /** 含括号/重定向/命令替换/换行——无法安全拆解，整体按不可判定单元处理 */
  opaque: boolean
  /** 命中的危险模式描述；null 表示未见已知危险模式 */
  dangerous: string | null
}

/** 引号感知的空白分词 */
function tokenize(segment: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** 顶层切分：引号外的 && || ; | 才是分隔符。 */
function splitTopLevel(command: string): string[] {
  const parts: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      cur += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      // && 与 ||：吃掉第二个字符
      if (i + 1 < command.length && command[i + 1] === ch) {
        parts.push(cur)
        cur = ''
        i++
        continue
      }
      if (ch === '&' || ch === '|') {
        parts.push(cur)
        cur = ''
        continue
      }
      parts.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  parts.push(cur)
  return parts
}

/** 解包 sudo / env VAR=x / nohup 等前缀，拿真实命令名 */
function unwrapFirst(tokens: string[]): string {
  let i = 0
  let depth = 0
  while (i < tokens.length && depth < MAX_UNWRAP_DEPTH) {
    const t = tokens[i].toLowerCase()
    if (t === 'sudo' || t === 'doas' || t === 'su') {
      i++
      depth++
      // su - user cmd 形态：跳过选项与用户名（非 flag 的一个词）
      while (i < tokens.length && tokens[i].startsWith('-')) i++
      if (t === 'su' && i < tokens.length && !tokens[i].startsWith('-')) i++
      continue
    }
    if (t === 'env' || t === 'command' || t === 'nohup' || t === 'nice' || t === 'time') {
      i++
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
      depth++
      continue
    }
    break
  }
  return (tokens[i] ?? '').toLowerCase()
}

/** 危险模式判定：返回人可读的原因，无命中返回 null */
function dangerousReason(tokens: string[]): string | null {
  const lowered = tokens.map((t) => t.toLowerCase())
  // 提权先按原始 token 判：unwrap 会把 sudo 解掉，等看到 head 时命令已经换成了内层的
  if (lowered.includes('sudo') || lowered.includes('doas')) return '提权执行（sudo/doas）'
  const head = unwrapFirst(tokens)
  if (!head) return null
  const rest = lowered.slice(lowered.indexOf(head) + 1)
  const flags = rest.filter((t) => t.startsWith('-'))
  if (
    (head === 'sh' || head === 'bash' || head === 'zsh' || head === 'python' || head === 'python3' || head === 'perl' || head === 'node') &&
    rest.length === 0
  )
    return '解释器无参数执行（大概率在吃管道输入的脚本）'
  if (head === 'rm') {
    const aggressive = flags.some(
      (f) => f === '--force' || f === '--recursive' || (f.startsWith('-') && !f.startsWith('--') && /[rf]/.test(f.slice(1)))
    )
    if (aggressive || rest.length === 0) return 'rm 强制/递归删除'
  }
  if (head === 'chmod' && rest.some((t) => /^7{3}$/.test(t))) return 'chmod 777 全开放权限'
  if (head === 'git' && rest.includes('push') && rest.some((t) => t === '--force' || t === '-f'))
    return 'git push --force 强推'
  if (head === 'git' && rest.includes('reset') && rest.includes('--hard')) return 'git reset --hard 丢弃改动'
  if (head === 'mkfs' || head.startsWith('mkfs.')) return 'mkfs 格式化文件系统'
  if (head === 'dd' && rest.some((t) => t.startsWith('of=') || t === 'of=/dev/')) return 'dd 裸写设备'
  if (head === 'shutdown' || head === 'reboot' || head === 'halt') return '关机/重启命令'
  if (head === 'reg' && rest[0] === 'add') return 'reg add 写注册表'
  if ((head === 'del' || head === 'rd' || head === 'rmdir') && rest.some((t) => t === '/s' || t === '/q'))
    return 'del/rd 递归删除（Windows）'
  if (head === 'remove-item' && rest.some((t) => t === '-recurse') && rest.some((t) => t === '-force'))
    return 'Remove-Item -Recurse -Force'
  if (head === 'format' || head === 'format-volume') return 'format 格式化'
  return null
}

/** 主入口：拆解 + 解包 + 危险判定。 */
export function scanCommand(command: string): CommandScan {
  const metaChars = /[()<>`$\n\r]/
  if (metaChars.test(command)) {
    // 不可拆：整条按一个单元做危险扫描（保守——重定向/替换里的东西不假装看得懂）
    const tokens = tokenize(command)
    return { firstTokens: [unwrapFirst(tokens)], opaque: true, dangerous: dangerousReason(tokens) }
  }
  const segments = splitTopLevel(command)
    .map((s) => s.trim())
    .filter(Boolean)
  const firstTokens: string[] = []
  let dangerous: string | null = null
  for (const segment of segments) {
    const tokens = tokenize(segment)
    if (!tokens.length) continue
    firstTokens.push(unwrapFirst(tokens))
    const reason = dangerousReason(tokens)
    if (reason && !dangerous) dangerous = reason
  }
  return { firstTokens, opaque: false, dangerous }
}

/** 项目级 allowlist：<cwd>/.metis/allowlist.json，值为用户确认过「允许并记住」的首 token。 */
export function readAllowlist(workspace: string): Set<string> {
  const file = join(workspace, '.metis', 'allowlist.json')
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { allowed?: unknown }
    const list = Array.isArray(raw.allowed) ? raw.allowed : []
    return new Set(list.filter((item): item is string => typeof item === 'string' && !RED_LINE.has(item.toLowerCase())))
  } catch {
    return new Set()
  }
}

export function addAllowlistEntry(workspace: string, token: string): void {
  const clean = token.toLowerCase().trim()
  if (!clean || RED_LINE.has(clean)) return
  const allowed = readAllowlist(workspace)
  if (allowed.has(clean)) return
  allowed.add(clean)
  const file = join(workspace, '.metis', 'allowlist.json')
  atomicWriteFile(file, `${JSON.stringify({ version: 1, allowed: [...allowed].sort() }, null, 2)}\n`)
}

/** read 工具的敏感文件名判定（.env / 密钥 / 凭据类）。 */
export function isSensitiveFileName(relPath: string): boolean {
  return SENSITIVE_NAME.test(relPath)
}
