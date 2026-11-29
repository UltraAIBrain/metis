import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentTool, ToolResult } from './types'
import { asOptionalNumber, asString, relPath, resolveInside } from './util'
import { isSensitiveFileName, sensitiveFileDenied } from './command-guard'

const DEFAULT_LIMIT = 2000
const MAX_LIMIT = 5000
/** 单次读取的总字符上限：行数上限挡不住超长行（minified 文件一行就能到 MB 级） */
const MAX_RESULT_CHARS = 256 * 1024

export const readTool: AgentTool = {
  spec: {
    name: 'read',
    description:
      '读取工作目录内文件的内容，返回带行号的文本。' +
      '大文件用 offset/limit 分段读取（offset 从 1 开始的行号，limit 为行数，默认 2000 行，最大 5000 行）。' +
      '单次返回还有 256KB 字符上限：超出时会截断并在结果末尾说明（超长单行无法用 offset 续读，请改用 bash 分段）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的文件路径' },
        offset: { type: 'number', description: '起始行号（1 基），可选' },
        limit: { type: 'number', description: '读取行数，可选，默认 2000，最大 5000' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },

  async run(input, ctx): Promise<ToolResult> {
    const raw = asString(input, 'path', { required: true })
    const abs = resolveInside(ctx.workspace, raw)
    const rel = relPath(ctx.workspace, abs)
    // deny-read 红线（借鉴 Codex「deny-read 是唯一不能升级获得的东西」）：
    // .env / 密钥 / 凭据类文件默认拒绝读取，防止模型把凭据带进上下文
    if ((ctx.sensitiveFiles ?? 'block') === 'block' && isSensitiveFileName(rel)) {
      return sensitiveFileDenied(rel, '读取')
    }

    let stat
    try {
      stat = statSync(abs)
    } catch {
      return { content: `Error: 文件不存在：${raw}`, isError: true }
    }
    if (stat.isDirectory()) {
      return { content: `Error: ${raw} 是目录，请用 bash 列出目录内容（例如 ls 或 dir）`, isError: true }
    }

    const fd = openSync(abs, 'r')
    const head = Buffer.alloc(8192)
    let headBytes = 0
    try {
      headBytes = readSync(fd, head, 0, head.length, 0)
    } finally {
      closeSync(fd)
    }
    if (head.subarray(0, headBytes).includes(0)) {
      return { content: `Error: ${raw} 看起来是二进制文件，无法按文本读取`, isError: true }
    }

    const offset = Math.max(1, Math.floor(asOptionalNumber(input, 'offset') ?? 1))
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(asOptionalNumber(input, 'limit') ?? DEFAULT_LIMIT)))
    const slice: string[] = []
    let totalLines = 0
    let collectedChars = 0
    let charClipped = false
    /** 字符截断发生在单行上的行号（0 表示没有）：该行剩余部分无法用 offset 取回 */
    let clippedLineNo = 0
    const lines = createInterface({ input: createReadStream(abs, { encoding: 'utf8' }), crlfDelay: Infinity })
    for await (const line of lines) {
      // 用户中止时提前退出；跳出 for-await 会触发迭代器 return，readline 自动关闭底层流
      if (ctx.signal.aborted) return { content: '已中止', isError: true }
      totalLines++
      if (totalLines < offset || slice.length >= limit) continue
      if (collectedChars + line.length + 1 > MAX_RESULT_CHARS) {
        // 总字符超限：首个收集行就超限时截取该行前缀保证至少有内容可看，否则整行丢弃并停止读取
        if (!slice.length) {
          slice.push(line.slice(0, MAX_RESULT_CHARS))
          clippedLineNo = totalLines
        }
        charClipped = true
        break
      }
      collectedChars += line.length + 1
      slice.push(line)
    }

    const start = offset - 1
    if (start >= totalLines) {
      return { content: `Error: offset ${offset} 超出文件行数（共 ${totalLines} 行）`, isError: true }
    }
    const endLine = start + slice.length
    const truncated = charClipped || endLine < totalLines

    const body = slice.map((line, i) => `${String(start + i + 1).padStart(5, ' ')}| ${line}`).join('\n')
    let footer = ''
    if (clippedLineNo) {
      // 截断发生在单行内部：剩余内容没有任何 offset 能取回，不能建议「传 offset 续读」
      footer =
        `\n\n… 已截断：第 ${clippedLineNo} 行过长，只返回该行前 ${MAX_RESULT_CHARS / 1024}KB；` +
        `该行剩余内容无法用 offset 取回，可改用 bash 分段读取（如 sed / cut / head -c）。`
    } else if (charClipped) {
      // 字符超限时读到的行数不完整，不能声称「共 N 行」；溢出的那行是完整丢弃的，offset 续读有效
      footer = `\n\n… 已截断：输出超过 ${MAX_RESULT_CHARS / 1024}KB 字符上限（读到第 ${endLine} 行）。需要后续内容请传 offset=${endLine + 1}。`
    } else if (truncated) {
      footer = `\n\n… 已截断：显示第 ${offset}-${endLine} 行，共 ${totalLines} 行。需要后续内容请传 offset=${endLine + 1}。`
    }

    ctx.log('tool.read', { path: abs, lines: slice.length, total: totalLines })
    return {
      content: body + footer,
      isError: false,
      meta: {
        kind: 'read',
        path: relPath(ctx.workspace, abs),
        startLine: offset,
        endLine,
        totalLines,
        truncated
      }
    }
  }
}
