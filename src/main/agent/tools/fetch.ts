import { lookup } from 'node:dns'
import type { AgentTool, ToolContext, ToolResult } from './types'
import { asString, ToolError } from './util'

/**
 * fetch：给 agent 用的极简网页阅读工具 —— GET 一个 http(s) 地址，HTML 剥成正文文本。
 * 只读、无 cookie、无 POST；正文与输出都有上限，超时 20s。
 * （agent 侧的"看文档/看报错页"用；给人用的浏览在面板里。）
 */

const TIMEOUT_MS = 20_000
const MAX_BODY_BYTES = 400_000
const MAX_OUT_CHARS = 30_000
const MAX_REDIRECTS = 5

/** IPv4/IPv6 私网、回环、链路本地、保留段的判定——fetch 只面向公网文档。 */
function isPrivateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const lower = ip.toLowerCase()
    if (lower === '::1' || lower === '::') return true
    if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7))
    // fc00::/7（唯一本地）、fe80::/10（链路本地）
    const [h1] = lower.split(':')
    const first = Number.parseInt(h1, 16)
    if ((first & 0xfe00) === 0xfc00) return true
    if ((first & 0xffc0) === 0xfe80) return true
    return false
  }
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true
  const [a, b] = parts as [number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true // 云 metadata 服务在 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  return false
}

/** URL.hostname 对 IPv6 字面量带方括号（如 [::1]），交给 dns.lookup 前要先去掉，否则必 ENOTFOUND 误拒 */
function dnsHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/** DNS 解析目标主机并拒绝私网地址（lookup all:true 校验全部返回地址）；DNS 失败按拒绝处理（fail-closed）。 */
async function assertPublicHost(hostname: string): Promise<void> {
  let addresses: { address: string }[]
  try {
    addresses = await new Promise<{ address: string }[]>((resolve, reject) => {
      lookup(hostname, { all: true }, (err, list) => (err ? reject(err) : resolve(list)))
    })
  } catch {
    throw new ToolError(`无法解析主机：${hostname}（DNS 查询失败按拒绝处理）`)
  }
  if (!addresses.length) throw new ToolError(`主机没有任何解析结果：${hostname}`)
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new ToolError(`拒绝访问内网地址：${hostname} → ${address}（fetch 只允许公网目标）`)
    }
  }
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' '
}

function decodeEntities(s: string): string {
  return s
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16))
      } catch {
        return ''
      }
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      try {
        return String.fromCodePoint(Number(dec))
      } catch {
        return ''
      }
    })
}

/** HTML → 文本：去 script/style/head 噪音，标签换空格，压缩空行；顺带取 <title> */
export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').trim()
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|footer|header|aside)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|pre|blockquote|section|article)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(stripped)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}

export const fetchTool: AgentTool = {
  spec: {
    name: 'fetch',
    description:
      'Fetch an http(s) URL and return its content as plain text (HTML tags stripped, title extracted). ' +
      'Use it to read documentation pages, changelogs, error explanations or raw text/JSON files. ' +
      'Read-only GET, no cookies, 20s timeout, output capped — not a browser; for anything needing interaction use bash curl.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to GET.' }
      },
      required: ['url'],
      additionalProperties: false
    }
  },

  async run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const url = asString(input, 'url', { required: true }).trim()
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ToolError(`无效的 URL：${url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ToolError('只支持 http(s) 地址。')
    }

    const abortMessage = (): string =>
      ctx.signal.aborted ? `请求已中止：${url}` : `请求超时（${TIMEOUT_MS / 1000}s）：${url}`
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)])

    // 手动跟随重定向：每一跳都重新做 DNS/私网判定（重定向是 SSRF 绕过私网校验的经典通道）
    let res: Response | undefined
    try {
      let target = parsed.toString()
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const hopUrl = new URL(target)
        await assertPublicHost(dnsHostname(hopUrl.hostname))
        const current = await fetch(target, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; MetisAgent/1.0)' }
        })
        // DNS rebinding 第二道校验：请求前与响应头到达之间主机可能已被切到私网，
        // 重新 lookup 一次，一旦出现私网地址立即中止响应体，不读取任何内容
        try {
          await assertPublicHost(dnsHostname(new URL(current.url || target).hostname))
        } catch (err) {
          try {
            await current.body?.cancel()
          } catch {
            /* 连接已断开 */
          }
          throw err
        }
        const location = current.headers.get('location')
        if (hop < MAX_REDIRECTS && current.status >= 300 && current.status < 400 && location) {
          target = new URL(location, target).toString()
          continue
        }
        res = current
        break
      }
      if (!res) throw new ToolError(`重定向次数超过 ${MAX_REDIRECTS}，已中止。`)
    } catch (err) {
      if (err instanceof ToolError) throw err
      const name = (err as Error).name
      if (name === 'TimeoutError' || name === 'AbortError') throw new ToolError(abortMessage())
      throw new ToolError(`请求失败：${(err as Error).message}`)
    }
    parsed = new URL(res.url || parsed.toString())

    if (!res.ok) {
      let snippet = ''
      try {
        snippet = (await res.text()).slice(0, 300)
      } catch {
        /* 忽略 */
      }
      return { content: `HTTP ${res.status} ${res.statusText}\n${snippet}`, isError: true }
    }

    // 限额读取：Content-Length 超限直接拒绝；流式读也封顶，防无长度声明的大响应
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > MAX_BODY_BYTES) {
      return { content: `响应体 ${declared} 字节，超过 ${MAX_BODY_BYTES} 上限；改用 bash 下载到文件再处理。`, isError: true }
    }
    const reader = res.body?.getReader()
    let raw = ''
    try {
      if (reader) {
        const decoder = new TextDecoder('utf-8', { fatal: false })
        let received = 0
        const chunks: string[] = []
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          received += value.byteLength
          if (received > MAX_BODY_BYTES) {
            await reader.cancel()
            return { content: `响应体超过 ${MAX_BODY_BYTES} 字节上限；改用 bash 下载到文件再处理。`, isError: true }
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        raw = chunks.join('')
      } else {
        raw = await res.text()
      }
    } catch (err) {
      const name = (err as Error).name
      if (name === 'TimeoutError' || name === 'AbortError') throw new ToolError(abortMessage())
      throw new ToolError(`读取响应失败：${(err as Error).message}`)
    }

    const ctype = (res.headers.get('content-type') ?? '').toLowerCase()
    let text: string
    let title = ''
    if (ctype.includes('html') || (!ctype && raw.trimStart().startsWith('<'))) {
      const out = htmlToText(raw)
      title = out.title
      text = out.text
    } else if (ctype.includes('json') || ctype.includes('javascript') || ctype.includes('text') || !ctype) {
      text = raw
    } else {
      return { content: `不支持的响应类型：${ctype || '未知'}。二进制内容请用 bash 下载。`, isError: true }
    }

    if (!text.trim()) return { content: '响应正文为空。', isError: false }
    const clipped = text.length > MAX_OUT_CHARS ? `${text.slice(0, MAX_OUT_CHARS)}\n…（已截断，全文 ${text.length} 字符）` : text
    ctx.log('tool.fetch', { url: parsed.toString(), status: res.status, chars: text.length })
    return {
      content: `${title ? `标题：${title}\n` : ''}${clipped}`,
      isError: false
    }
  }
}
