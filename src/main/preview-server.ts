import { createServer, type Server } from 'node:http'
import { realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { resolveInside } from './agent/tools/util'
import { isSensitiveFileName } from './agent/tools/command-guard'
import { logger } from './logger'

/**
 * 面板文件预览的本地静态服务器：HTML 文件需要真实渲染（含相对路径的 CSS/JS/图片），
 * iframe 会受渲染层 CSP 限制，所以由主进程起一个仅绑定 127.0.0.1 的静态服务，
 * 预览用 <webview> 加载该地址（webview 守卫只放行 http(s)，权限默认全拒）。
 *
 * URL 形如 /{sign}/{sessionId}/{相对路径}：
 * - 首段 sign = HMAC-SHA256(启动期随机密钥, sessionId) 的会话级签名。密钥本身只留在主进程，
 *   不会通过接口外发；拿着 A 会话的地址无法拼出/枚举 B 会话的合法地址，防止跨项目读文件；
 * - 会话 → 工作目录由绑定方解析（ipc.ts 注入 SessionStore），路径必须落在该项目目录内。
 */

const MAX_BYTES = 20 * 1024 * 1024

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  map: 'application/json; charset=utf-8',
  wasm: 'application/wasm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf'
}

function contentTypeOf(file: string): string {
  const dot = file.lastIndexOf('.')
  const ext = dot >= 0 ? file.slice(dot + 1).toLowerCase() : ''
  return MIME[ext] ?? 'application/octet-stream'
}

function tokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** 不对预览页面开放的目录：版本库、工具配置、凭据目录 */
const CLOSED_DIRS = new Set(['.git', '.metis', '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker'])

/**
 * 被预览的页面能从自己的 URL 读到会话签名，进而同源请求本项目里的其它文件。
 * 隐藏文件（.env、.npmrc…）、凭据类文件名与上面这些目录一律不提供；
 * 项目里的普通文件仍是可读的——预览不可信的 HTML 之前先想清楚这一点。
 */
function closedForPreview(rel: string): boolean {
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean)
  if (!parts.length) return false
  return (
    isSensitiveFileName(rel) ||
    (parts[parts.length - 1] as string).startsWith('.') ||
    parts.slice(0, -1).some((part) => CLOSED_DIRS.has(part.toLowerCase()))
  )
}

export interface PreviewServer {
  port: number
  /** 合法地址只能用这里生成：URL 首段是会话级 HMAC 签名，签名能力不外发 */
  url(sessionId: string, rel: string): string
  close(): Promise<void>
}

let cwdOf: (sessionId: string) => string | undefined = () => undefined
let instance: Promise<PreviewServer> | null = null

/** 由 ipc.ts 注入：会话 id → 该项目的工作目录。 */
export function bindPreviewCwdResolver(fn: (sessionId: string) => string | undefined): void {
  cwdOf = fn
}

async function serveFile(abs: string, res: import('node:http').ServerResponse): Promise<void> {
  const st = await stat(abs)
  const file = st.isDirectory() ? join(abs, 'index.html') : abs
  const fst = await stat(file).catch(() => null)
  if (!fst || !fst.isFile()) throw new Error('not found')
  if (fst.size > MAX_BYTES) throw new Error('too large')
  const body = await readFile(file)
  res.writeHead(200, { 'content-type': contentTypeOf(file), 'cache-control': 'no-store' })
  res.end(body)
}

function start(): Promise<PreviewServer> {
  return new Promise((resolveServer, rejectServer) => {
    // 每次启动重新生成 HMAC 密钥（不外发）：URL 首段是对 sessionId 的签名
    const secret = randomBytes(32)
    const sign = (sessionId: string): string => createHmac('sha256', secret).update(sessionId).digest('hex')
    const server: Server = createServer((req, res) => {
      const fail = (): void => {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405)
        res.end()
        return
      }
      // 解析 /{sign}/{sessionId}/{相对路径}；逐段 decode，%2e%2e 之类的编码逃逸交给 resolveInside 拦
      let raw: string
      try {
        raw = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
      } catch {
        fail()
        return
      }
      const parts = raw.split('/').filter(Boolean)
      // parts = [签名, sessionId, ...rel]；签名按请求里的 sessionId 现算现比（时序安全）
      if (parts.length < 2) {
        fail()
        return
      }
      const sessionId = parts[1] as string
      if (!tokenEquals(parts[0] ?? '', sign(sessionId))) {
        fail()
        return
      }
      const rel = parts.slice(2).join('/')
      const cwd = cwdOf(sessionId)
      if (!cwd || closedForPreview(rel)) {
        fail()
        return
      }
      let abs: string
      try {
        // 目录请求落到 index.html；文件路径必须在工作目录内（含符号链接校验）
        abs = resolveInside(cwd, rel === '' ? '.' : rel)
        // 再按解析后的真实路径判一次：%5C 反斜杠、Windows 8.3 短名（ENV~1）、项目内的 junction
        // 都能把隐藏文件伪装成普通路径，而 resolveInside 会把它们还原成真实的长路径
        if (closedForPreview(relative(realpathSync.native(cwd), abs).split(sep).join('/'))) {
          fail()
          return
        }
      } catch {
        fail()
        return
      }
      serveFile(abs, res).catch(fail)
    })
    server.on('error', (err) => {
      instance = null
      logger.error('preview.server_failed', err)
      rejectServer(err)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (!port) {
        server.close()
        rejectServer(new Error('预览服务器未获得端口'))
        return
      }
      const srv: PreviewServer = {
        port,
        // 相对路径逐段编码：文件名里的 # ? % 不能被当成 fragment / 查询串 / 转义
        url: (sessionId, rel) =>
          `http://127.0.0.1:${port}/${sign(sessionId)}/${sessionId}/${rel
            .split('/')
            .map((part) => encodeURIComponent(part))
            .join('/')}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done())
            server.closeAllConnections?.()
          })
      }
      logger.info('preview.server_started', { port })
      resolveServer(srv)
    })
  })
}

/** 懒启动并复用同一个预览服务器。 */
export function previewServer(): Promise<PreviewServer> {
  if (!instance) {
    instance = start().catch((err) => {
      instance = null
      throw err
    })
  }
  return instance
}

/** 面板预览地址；服务器启动失败或路径非法时返回 null（UI 回退为源码文本）。 */
export async function previewUrlFor(sessionId: string, rel: string): Promise<string | null> {
  try {
    const srv = await previewServer()
    return srv.url(sessionId, rel)
  } catch {
    return null
  }
}

export function closePreviewServer(): void {
  if (!instance) return
  void instance.then((srv) => srv.close()).catch(() => {})
  instance = null
}
