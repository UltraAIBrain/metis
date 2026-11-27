/**
 * 终端输出的纯格式化工具：颜色、控制字符清洗、显示宽度与截断。
 * 这里不持有任何运行时状态，入口与 REPL 共用（启动快路径只依赖它，不加载内核）。
 */
import type { ToolMessage } from '../shared/types'
import { displayWidth } from './slash'

/** 管道 / 重定向输出时自动去色、关掉光标控制 */
export const isTTY = Boolean(process.stdout.isTTY)

export const c = {
  dim: (s: string): string => (isTTY ? `\x1b[2m${s}\x1b[0m` : s),
  cyan: (s: string): string => (isTTY ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string): string => (isTTY ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s: string): string => (isTTY ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string): string => (isTTY ? `\x1b[33m${s}\x1b[0m` : s),
  bold: (s: string): string => (isTTY ? `\x1b[1m${s}\x1b[0m` : s),
  italic: (s: string): string => (isTTY ? `\x1b[3m${s}\x1b[0m` : s)
}

/** 模型/仓库/工具输出是不可信文本：剥掉 ANSI、OSC 与其余控制字符，保留换行和制表。 */
export function terminalSafe(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
}

/** 单行摘要：清洗 + 折叠空白 + 按字符数截断 */
export function short(s: string, n = 88): string {
  const one = terminalSafe(s).replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n)}…` : one
}

/** 工具结果的一行附加信息（退出码 / 子任务统计） */
export function metaLine(m: ToolMessage): string {
  const meta = m.meta
  if (!meta) return ''
  if (meta.kind === 'bash') return `exit ${meta.exitCode ?? '—'}${meta.timedOut ? ' · 超时' : ''}${meta.truncated ? ' · 截断' : ''}`
  if (meta.kind === 'task')
    return `子任务 ${meta.steps} 步 · in ${meta.inputTokens} / out ${meta.outputTokens}${
      meta.durationMs ? ` · ${(meta.durationMs / 1000).toFixed(1)}s` : ''
    }`
  return ''
}

/** 按终端显示宽度折行（中文按两列计） */
export function wrapDisplay(text: string, width: number): string[] {
  const out: string[] = []
  for (const paragraph of text.split('\n')) {
    if (!paragraph) {
      out.push('')
      continue
    }
    let line = ''
    let used = 0
    for (const char of paragraph) {
      const w = displayWidth(char)
      if (used + w > width && line) {
        out.push(line)
        line = ''
        used = 0
      }
      line += char
      used += w
    }
    out.push(line)
  }
  return out.length ? out : ['']
}

/** token 数量的紧凑写法（1234 → 1.2k） */
export function tokenText(n: number): string {
  if (n <= 0) return '0'
  if (n >= 1_000_000) {
    const millions = n / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  // k 分支会四舍五入：999_500 以上 Math.round 已进位成 1000，先转成 M，避免输出 "1000k"
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) {
    const thousands = n / 1000
    return `${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}k`
  }
  return String(n)
}
