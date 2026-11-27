import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentTool } from './agent/tools/types'
import type { McpServerStatus, ToolSpec } from '@shared/types'
import { getDataDir } from './paths'
import { logger } from './logger'
import { atomicWriteFile } from './atomic-write'

interface StoredOAuthToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  /** 授权服务器的 token endpoint；刷新必需（非密钥，明文保存） */
  tokenEndpoint?: string
}

function tokenFile(): string {
  return join(getDataDir(), 'mcp-tokens.json')
}

function secretBox(): {
  encrypt: (value: string) => string
  decrypt: (value: string) => string
} {
  try {
    if (process.versions.electron) {
      const { safeStorage } = require('electron') as typeof import('electron')
      if (safeStorage.isEncryptionAvailable()) {
        return {
          encrypt: (value) => `enc:${safeStorage.encryptString(value).toString('base64')}`,
          decrypt: (value) => {
            if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
            // 终端版（没有 safeStorage）写入的 plain: 值要能读：原样返回会变成一个无效的 Bearer
            if (value.startsWith('plain:')) return Buffer.from(value.slice(6), 'base64').toString('utf8')
            return ''
          }
        }
      }
    }
  } catch {
    /* 回退到本地混淆 */
  }
  return {
    encrypt: (value) => `plain:${Buffer.from(value, 'utf8').toString('base64')}`,
    // 桌面端用 safeStorage 加的密在这里解不开：按「没有 token」处理（重新授权），不能把密文当 token 用
    decrypt: (value) => (value.startsWith('plain:') ? Buffer.from(value.slice(6), 'base64').toString('utf8') : '')
  }
}

function readTokens(): Record<string, StoredOAuthToken> {
  const out: Record<string, StoredOAuthToken> = {}
  try {
    const raw = JSON.parse(readFileSync(tokenFile(), 'utf8')) as Record<
      string,
      { accessToken?: string; refreshToken?: string; expiresAt?: number; tokenEndpoint?: string }
    >
    const box = secretBox()
    for (const [url, token] of Object.entries(raw)) {
      if (!token?.accessToken) continue
      try {
        const accessToken = box.decrypt(token.accessToken)
        // 解不开的条目只跳过它自己：整体当作空会让下一次保存清掉其它 server 的 token
        if (!accessToken) continue
        out[url] = {
          accessToken,
          refreshToken: token.refreshToken ? box.decrypt(token.refreshToken) : undefined,
          expiresAt: token.expiresAt,
          tokenEndpoint: token.tokenEndpoint
        }
      } catch {
        /* 这一条解密失败，不影响其余 */
      }
    }
  } catch {
    /* 文件缺失或损坏按空处理 */
  }
  return out
}

/**
 * 只替换 url 自己的条目，其余原样保留：另一端（桌面 / 终端版）用别的方式加密的条目这里解不开，
 * 按解密结果重建整个文件会把它们从磁盘上抹掉。
 */
export function withStoredToken(raw: unknown, url: string, entry: StoredOAuthToken): Record<string, StoredOAuthToken> {
  const out: Record<string, StoredOAuthToken> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) Object.assign(out, raw)
  out[url] = entry
  return out
}

function saveToken(url: string, token: StoredOAuthToken): void {
  try {
    const box = secretBox()
    let raw: unknown = null
    try {
      raw = JSON.parse(readFileSync(tokenFile(), 'utf8'))
    } catch {
      /* 文件缺失或损坏：从空开始 */
    }
    const next = withStoredToken(raw, url, {
      accessToken: box.encrypt(token.accessToken),
      refreshToken: token.refreshToken ? box.encrypt(token.refreshToken) : undefined,
      expiresAt: token.expiresAt,
      tokenEndpoint: token.tokenEndpoint
    })
    atomicWriteFile(tokenFile(), JSON.stringify(next, null, 2))
  } catch (err) {
    logger.warn('mcp.oauth_token_save_failed', { message: (err as Error).message })
  }
}

async function openExternal(url: string): Promise<void> {
  try {
    // 只放行 http(s)：url 来自服务器控制的授权元数据，其它协议一律不开
    const proto = new URL(url).protocol
    if (proto !== 'http:' && proto !== 'https:') {
      logger.warn('mcp.oauth_open_blocked', { protocol: proto })
      return
    }
    if (process.versions.electron) {
      const electron = require('electron') as typeof import('electron')
      await electron.shell.openExternal(url)
      return
    }
    // 非 Electron（CLI）：不起任何打开器进程——URL 已通过 errors/status 展示给用户，
    // 由用户自行点击，避免把服务器可控的 URL 交给本机程序。
    logger.info('mcp.oauth_auth_url', { url })
  } catch (err) {
    logger.warn('mcp.oauth_open_failed', { message: (err as Error).message })
  }
}

interface McpServerConfig {
  command?: string
  args?: string[]
  env?: Record<string, string>
  /** Streamable HTTP / SSE endpoint */
  url?: string
  /** 默认 http；显式 sse 使用旧版 GET 事件流 + POST endpoint 传输 */
  transport?: 'http' | 'sse'
  headers?: Record<string, string>
  oauth?: {
    accessToken?: string
    refreshToken?: string
    tokenEndpoint?: string
    clientId?: string
    clientSecret?: string
    expiresAt?: number
  }
}

interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

interface McpResource {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

interface McpPrompt {
  name: string
  description?: string
  arguments?: { name: string; description?: string; required?: boolean }[]
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface Connection {
  name: string
  /** 发起本次连接的会话：sampling/elicitation 反向请求按它投递，不再猜 runningIds[0] */
  ownerSessionId?: string
  child?: ChildProcessWithoutNullStreams
  http?: {
    url: string
    mode: 'http' | 'sse'
    endpoint?: string
    headers: Record<string, string>
    sessionId?: string
    oauth?: McpServerConfig['oauth']
    streamAbort?: AbortController
  }
  pending: Map<number, Pending>
  nextId: number
  tools: McpTool[]
  resources: McpResource[]
  prompts: McpPrompt[]
}

function readConfig(file: string): Record<string, McpServerConfig> {
  try {
    if (!existsSync(file)) return {}
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, McpServerConfig> }
    return raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : {}
  } catch (err) {
    logger.warn('mcp.config_failed', { file, message: (err as Error).message })
    return {}
  }
}

function toolName(server: string, tool: string): string {
  return `mcp__${server.replace(/[^a-zA-Z0-9_]/g, '_')}__${tool.replace(/[^a-zA-Z0-9_]/g, '_')}`
}

/** MCP 子进程环境：剔除凭据特征变量（与 bash 工具同规则），再叠加配置显式声明项。 */
function childEnv(config: McpServerConfig): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k)) continue
    env[k] = v as string
  }
  Object.assign(env, config.env ?? {})
  return env
}

/**
 * Windows 上 npx/uvx 等实为 .cmd 脚本，CreateProcess 只解析 .exe。
 * 纯 fs 探测 PATH：命中 .cmd 而无同名 .exe 时给出明确修复指引，
 * 而不是让 spawn 报一个莫名的 ENOENT。
 */
function windowsCmdHint(command: string): string | null {
  if (process.platform !== 'win32' || /\.(exe|cmd|bat|com)$/i.test(command)) return null
  const pathDirs = (process.env.PATH ?? '').split(';').filter(Boolean)
  const foundCmd = pathDirs.some((dir) => existsSync(join(dir, `${command}.cmd`)))
  const foundExe = pathDirs.some((dir) => existsSync(join(dir, `${command}.exe`)))
  return foundCmd && !foundExe
    ? `Windows 上 ${command} 是 .cmd 脚本，直接启动会 ENOENT；请在 mcp.json 里把 command 写成 ${command}.cmd`
    : null
}

/**
 * 终止 stdio server 的整棵进程树。npx / uvx 这类包装器把真正的 server 作为孙进程拉起，
 * 只 kill 包装器等于每次重载、退出都留下一个孤儿。
 */
function killTree(child: ChildProcessWithoutNullStreams | undefined): void {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    killer.once('error', () => {
      try {
        child.kill()
      } catch {
        /* 已退出 */
      }
    })
    return
  }
  // server 以独立进程组启动：负 pid 才会连同包装器拉起的子进程一起终止
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
}

/** 401 且无法自动恢复时抛出：不阻塞请求路径，UI 拿 authUrl 引导用户显式授权。 */
class McpAuthRequiredError extends Error {
  readonly authUrl: string
  constructor(serverName: string, authUrl: string) {
    super(`MCP server「${serverName}」需要 OAuth 授权：请在设置 → MCP 完成授权`)
    this.authUrl = authUrl
  }
}

class McpHost {
  private connections = new Map<string, Connection>()
  private errors = new Map<string, { message: string; authUrl?: string }>()
  private loadedKey = ''
  /** reload 串行化：5 个调用方（启动/每 run/ipc/cli）可能并发，交错会互相覆盖连接 */
  private reloadChain: Promise<void> = Promise.resolve()
  /** 每个 URL 至多一个进行中的交互式授权会话 */
  private authSessions = new Map<
    string,
    { authUrl: string; complete: Promise<void>; cancel: (err: Error) => void }
  >()
  /** server 名 → URL：UI 按名字发起授权 */
  private authSessionNames = new Map<string, string>()
  /** token 每次落库 +1：连接注册表据此识别陈旧连接（对齐 Codex 的 auth generation） */
  private authGeneration = 0

  reload(cwd: string | undefined, trusted: boolean, ownerSessionId?: string): Promise<void> {
    const run = this.reloadChain.then(() => this.doReload(cwd, trusted, ownerSessionId))
    this.reloadChain = run.catch(() => {})
    return run
  }

  private async doReload(cwd: string | undefined, trusted: boolean, ownerSessionId?: string): Promise<void> {
    const user = readConfig(join(getDataDir(), 'mcp.json'))
    const project = trusted && cwd ? readConfig(join(cwd, '.metis', 'mcp.json')) : {}
    const servers = { ...user, ...project }
    const key = JSON.stringify(servers)
    if (key === this.loadedKey && this.connections.size) {
      // 配置没变也要刷新归属：sampling/elicitation 的反向请求按它投递会话
      if (ownerSessionId) for (const conn of this.connections.values()) conn.ownerSessionId = ownerSessionId
      return
    }
    this.loadedKey = key
    this.closeAll()
    this.errors.clear()
    for (const [name, config] of Object.entries(servers)) {
      try {
        const conn = config.command
          ? await this.connect(name, config, cwd ?? process.cwd())
          : config.url
            ? config.transport === 'sse'
              ? await this.connectSse(name, config)
              : await this.connectHttp(name, config)
            : null
        if (!conn) {
          this.errors.set(name, { message: '配置无效：需要 command（stdio）或 url（HTTP/SSE）' })
          continue
        }
        conn.ownerSessionId = ownerSessionId
        this.connections.set(name, conn)
        logger.info('mcp.connected', {
          server: name,
          transport: conn.http?.mode === 'sse' ? 'sse' : conn.http ? 'http' : 'stdio',
          tools: conn.tools.length,
          resources: conn.resources.length,
          prompts: conn.prompts.length
        })
      } catch (err) {
        const message = (err as Error).message
        this.errors.set(name, { message, authUrl: (err as Error & { authUrl?: string }).authUrl })
        logger.warn('mcp.connect_failed', { server: name, message })
      }
    }
  }

  status(): McpServerStatus[] {
    const out: McpServerStatus[] = []
    for (const [name, conn] of this.connections) {
      out.push({
        name,
        tools: conn.tools.map((tool) => tool.name),
        resources: conn.resources.length,
        prompts: conn.prompts.length,
        transport: conn.http?.mode === 'sse' ? 'sse' : conn.http ? 'http' : 'stdio'
      })
    }
    for (const [name, error] of this.errors) {
      out.push({
        name,
        tools: [],
        resources: 0,
        prompts: 0,
        transport: 'stdio',
        error: error.message,
        authUrl: error.authUrl
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  private connect(name: string, config: McpServerConfig, cwd: string): Promise<Connection> {
    const command = config.command
    if (!command) return Promise.reject(new Error('stdio 配置缺少 command'))
    const cmdHint = windowsCmdHint(command)
    if (cmdHint) return Promise.reject(new Error(cmdHint))
    return new Promise((resolve, reject) => {
      const child = spawn(command, config.args ?? [], {
        cwd,
        env: childEnv(config),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // 独立进程组：closeAll 时才能整棵树一起终止（见 killTree）
        detached: process.platform !== 'win32'
      })
      const pending = new Map<number, Pending>()
      const conn: Connection = { name, child, pending, nextId: 0, tools: [], resources: [], prompts: [] }
      const rl = createInterface({ input: child.stdout, terminal: false })
      const onMessage = (raw: string): void => {
        try {
          const msg = JSON.parse(raw) as {
            id?: number
            method?: string
            params?: Record<string, unknown>
            result?: unknown
            error?: { message?: string }
          }
          if (msg.method && typeof msg.id === 'number') {
            void this.handleServerRequest(conn, msg)
            return
          }
          if (typeof msg.id !== 'number') return
          const waiter = pending.get(msg.id)
          if (!waiter) return
          pending.delete(msg.id)
          clearTimeout(waiter.timer)
          if (msg.error) waiter.reject(new Error(msg.error.message ?? 'MCP error'))
          else waiter.resolve(msg.result)
        } catch {
          /* 非 JSON 行忽略 */
        }
      }

      const send = (method: string, params: unknown, id?: number, timeoutMs = 120_000): Promise<unknown> => {
        const requestId = id ?? ++conn.nextId
        const payload = { jsonrpc: '2.0', method, params }
        if (requestId >= 0) (payload as Record<string, unknown>).id = requestId
        child.stdin.write(`${JSON.stringify(payload)}\n`)
        if (requestId < 0) return Promise.resolve(undefined)
        return new Promise((resolveP, rejectP) => {
          const timer = setTimeout(() => {
            pending.delete(requestId)
            rejectP(new Error(`MCP ${name} 请求超时：${method}`))
          }, timeoutMs)
          pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
        })
      }

      rl.on('line', onMessage)
      child.stderr.on('data', (b: Buffer) => logger.debug('mcp.stderr', { server: name, text: b.toString().slice(0, 500) }))
      // server 先退出的在途写入不炸主进程（与 term.ts 同防线）
      child.stdin.on('error', () => {})
      const failAll = (err: Error): void => {
        for (const waiter of pending.values()) {
          clearTimeout(waiter.timer)
          waiter.reject(err)
        }
        pending.clear()
      }
      let settled = false
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        // 握手失败也要杀掉子进程：此连接不会进入 connections，closeAll 够不到它
        killTree(child)
        failAll(err)
        reject(err)
      }
      child.on('exit', (code) => {
        logger.warn('mcp.exited', { server: name, code })
        failAll(new Error(`MCP ${name} 已退出`))
        if (this.connections.get(name) === conn) this.connections.delete(name)
        if (!settled) fail(new Error(`MCP ${name} 握手期间退出（code ${code ?? '?'}）`))
      })
      child.on('error', (err) => fail(err))

      send('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: { sampling: {}, elicitation: {} },
        clientInfo: { name: 'metis', version: '1.0.0' }
      })
        .then(() => {
          void send('notifications/initialized', {}, -1)
          return this.listTools(send)
        })
        .then(async (tools) => {
          conn.tools = tools
          conn.resources = await this.listResources(send)
          conn.prompts = await this.listPrompts(send)
          if (!settled) {
            settled = true
            resolve(conn)
          }
        })
        .catch(fail)
    })
  }

  private async connectSse(name: string, config: McpServerConfig): Promise<Connection> {
    const conn: Connection = {
      name,
      pending: new Map(),
      nextId: 0,
      tools: [],
      resources: [],
      prompts: [],
      http: {
        url: config.url as string,
        mode: 'sse',
        headers: { ...(config.headers ?? {}) },
        oauth: { ...(readTokens()[config.url as string] ?? {}), ...(config.oauth ?? {}) }
      }
    }
    const http = conn.http!
    http.streamAbort = new AbortController()
    try {
      let headers: Record<string, string> = {
        accept: 'text/event-stream',
        ...(await this.httpHeaders(http))
      }
      let res = await fetch(http.url, { headers, signal: http.streamAbort.signal })
      if (res.status === 401) {
        await this.recoverFrom401(http, name, res.headers.get('www-authenticate') ?? '')
        headers = { accept: 'text/event-stream', ...(await this.httpHeaders(http)) }
        res = await fetch(http.url, { headers, signal: http.streamAbort.signal })
      }
      if (!res.ok || !res.body) throw new Error(`SSE 连接失败：HTTP ${res.status}`)
    let endpointResolve: (value: string) => void = () => {}
    let endpointReject: (err: Error) => void = () => {}
    const endpoint = new Promise<string>((resolve, reject) => {
      endpointResolve = resolve
      endpointReject = reject
    })
    void this.pumpSse(conn, res.body.getReader(), endpointResolve, endpointReject)
    const endpointUrl = await Promise.race([
      endpoint,
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('SSE endpoint 发现超时')), 20_000)
      )
    ])
    http.endpoint = new URL(endpointUrl, http.url).toString()
      const send = (method: string, params: unknown, id?: number, timeoutMs?: number): Promise<unknown> =>
        this.request(conn, method, params, id, timeoutMs)
      await send('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: { sampling: {}, elicitation: {} },
        clientInfo: { name: 'metis', version: '1.0.0' }
      })
      await send('notifications/initialized', {}, -1)
      conn.tools = await this.listTools(send)
      conn.resources = await this.listResources(send)
      conn.prompts = await this.listPrompts(send)
      return conn
    } catch (err) {
      // 失败路径也要中止 GET 事件流，否则废弃连接的 reader 一直读到服务器关闭为止
      http.streamAbort?.abort()
      throw err
    }
  }

  private async pumpSse(
    conn: Connection,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    endpointResolve: (value: string) => void,
    endpointReject: (err: Error) => void
  ): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    let event = ''
    let data: string[] = []
    const flush = (): void => {
      const payload = data.join('\n').trim()
      if (event === 'endpoint' && payload) endpointResolve(payload)
      else if (payload) this.dispatchSseMessage(conn, payload)
      event = ''
      data = []
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line) {
            flush()
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).trimStart())
          }
        }
      }
      flush()
      endpointReject(new Error('SSE 连接已关闭'))
      this.failSseConnection(conn, new Error('SSE 连接已关闭'))
    } catch (err) {
      if (!(err as Error).message.includes('aborted')) endpointReject(err as Error)
      this.failSseConnection(conn, err as Error)
    }
  }

  /** SSE 事件流终结（正常关闭或异常）：挂起请求全部拒绝、连接摘除，防后续调用挂满 120s。 */
  private failSseConnection(conn: Connection, err: Error): void {
    for (const waiter of conn.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    conn.pending.clear()
    if (this.connections.get(conn.name) === conn) {
      this.connections.delete(conn.name)
      this.errors.set(conn.name, { message: `SSE 连接已断开：${err.message}` })
    }
  }

  private dispatchSseMessage(conn: Connection, raw: string): void {
    try {
      const msg = JSON.parse(raw) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: unknown
        error?: { message?: string }
      }
      if (msg.method && typeof msg.id === 'number') {
        void this.handleServerRequest(conn, msg)
        return
      }
      if (typeof msg.id !== 'number') return
      const waiter = conn.pending.get(msg.id)
      if (!waiter) return
      conn.pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'MCP error'))
      else waiter.resolve(msg.result)
    } catch {
      /* 忽略非 JSON 事件 */
    }
  }

  private samplingHandler?: (
    server: string,
    params: Record<string, unknown>,
    sessionId?: string
  ) => Promise<unknown>
  private elicitationHandler?: (
    server: string,
    params: Record<string, unknown>,
    sessionId?: string
  ) => Promise<unknown>
  private activeServerRequests = 0

  setSamplingHandler(
    fn: (server: string, params: Record<string, unknown>, sessionId?: string) => Promise<unknown>
  ): void {
    this.samplingHandler = fn
  }

  setElicitationHandler(
    fn: (server: string, params: Record<string, unknown>, sessionId?: string) => Promise<unknown>
  ): void {
    this.elicitationHandler = fn
  }

  private async handleServerRequest(
    conn: Connection,
    msg: { id?: number; method?: string; params?: Record<string, unknown> }
  ): Promise<void> {
    const id = msg.id
    if (typeof id !== 'number') return
    if (this.activeServerRequests >= 3) {
      await this.respond(conn, id, undefined, 'MCP 反向请求过多，请稍后重试')
      return
    }
    this.activeServerRequests++
    try {
      let result: unknown
      if (msg.method === 'sampling/createMessage') {
        if (!this.samplingHandler) throw new Error('sampling 未启用')
        result = await this.withTimeout(
          this.samplingHandler(conn.name, msg.params ?? {}, conn.ownerSessionId),
          180_000
        )
      } else if (msg.method === 'elicitation/create') {
        if (!this.elicitationHandler) throw new Error('elicitation 未启用')
        result = await this.withTimeout(
          this.elicitationHandler(conn.name, msg.params ?? {}, conn.ownerSessionId),
          600_000
        )
      } else {
        throw new Error(`不支持的 server 请求：${msg.method ?? ''}`)
      }
      await this.respond(conn, id, result)
    } catch (err) {
      try {
        await this.respond(conn, id, undefined, (err as Error).message)
      } catch (respondErr) {
        // 回写失败（连接已断）不能再抛：这个函数跑在 void 调用里，二次异常会变成 unhandledRejection
        logger.warn('mcp.respond_failed', { server: conn.name, message: (respondErr as Error).message })
      }
    } finally {
      this.activeServerRequests--
    }
  }

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('MCP 反向请求超时')), ms))
    ])
  }

  private async respond(conn: Connection, id: number, result?: unknown, error?: string): Promise<void> {
    const payload = error
      ? { jsonrpc: '2.0', id, error: { code: -32603, message: error } }
      : { jsonrpc: '2.0', id, result }
    if (conn.child) {
      conn.child.stdin.write(`${JSON.stringify(payload)}\n`)
      return
    }
    const http = conn.http
    if (!http) return
    const url = http.mode === 'sse' ? http.endpoint : http.url
    if (!url) return
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(await this.httpHeaders(http))
    }
    if (http.sessionId) headers['mcp-session-id'] = http.sessionId
    await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
  }

  private async connectHttp(name: string, config: McpServerConfig): Promise<Connection> {
    const conn: Connection = {
      name,
      pending: new Map(),
      nextId: 0,
      tools: [],
      resources: [],
      prompts: [],
      http: {
        url: config.url as string,
        mode: 'http',
        headers: { ...(config.headers ?? {}) },
        oauth: { ...(readTokens()[config.url as string] ?? {}), ...(config.oauth ?? {}) }
      }
    }
    const send = (method: string, params: unknown, id?: number, timeoutMs?: number): Promise<unknown> =>
      this.request(conn, method, params, id, timeoutMs)
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { sampling: {}, elicitation: {} },
      clientInfo: { name: 'metis', version: '1.0.0' }
    })
    await send('notifications/initialized', {}, -1)
    conn.tools = await this.listTools(send)
    conn.resources = await this.listResources(send)
    conn.prompts = await this.listPrompts(send)
    return conn
  }

  private async request(
    conn: Connection,
    method: string,
    params: unknown,
    id?: number,
    timeoutMs = 120_000
  ): Promise<unknown> {
    if (conn.http) return this.httpRequest(conn, method, params, id)
    const child = conn.child
    if (!child) throw new Error(`MCP ${conn.name} 没有可用传输`)
    const requestId = id ?? ++conn.nextId
    const payload = { jsonrpc: '2.0', method, params }
    if (requestId >= 0) (payload as Record<string, unknown>).id = requestId
    child.stdin.write(`${JSON.stringify(payload)}\n`)
    if (requestId < 0) return undefined
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        conn.pending.delete(requestId)
        rejectP(new Error(`MCP ${conn.name} 请求超时：${method}`))
      }, timeoutMs)
      conn.pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
    })
  }

  /** 401 恢复：能用 refresh_token 刷新就刷新（调用方随后重试）；否则建立非阻塞授权会话并快速失败。 */
  private async recoverFrom401(
    http: NonNullable<Connection['http']>,
    serverName: string,
    wwwAuth: string
  ): Promise<void> {
    const o = http.oauth
    if (o?.refreshToken && o.tokenEndpoint && (await this.refreshOAuth(http))) return
    // 授权是显式用户动作，不在请求路径里等浏览器——建好会话（含 authUrl）立即抛出
    await this.startAuthSession(http, serverName, wwwAuth)
    throw new McpAuthRequiredError(serverName, this.authSessions.get(http.url)?.authUrl ?? '')
  }

  /** 每个待授权 server 一个会话；complete 在用户走完浏览器授权并换取 token 后兑现。 */
  private async startAuthSession(
    http: NonNullable<Connection['http']>,
    serverName: string,
    wwwAuth: string
  ): Promise<void> {
    if (this.authSessions.has(http.url)) return
    const metaUrl =
      wwwAuth.match(/resource_metadata="([^"]+)"/)?.[1] ??
      new URL('/.well-known/oauth-protected-resource', http.url).toString()
    const resourceMeta = (await (await fetch(metaUrl)).json()) as {
      resource?: string
      authorization_servers?: string[]
    }
    const issuer = resourceMeta.authorization_servers?.[0] ?? new URL(http.url).origin
    const asMeta = (await (
      await fetch(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`)
    ).json()) as {
      authorization_endpoint?: string
      token_endpoint?: string
      registration_endpoint?: string
      scopes_supported?: string[]
    }
    if (!asMeta.authorization_endpoint || !asMeta.token_endpoint) {
      throw new Error('OAuth 元数据缺少 authorization/token endpoint')
    }

    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = randomBytes(16).toString('base64url')
    let clientId = http.oauth?.clientId
    let clientSecret = http.oauth?.clientSecret
    if (!clientId && asMeta.registration_endpoint) {
      const reg = await fetch(asMeta.registration_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Metis',
          redirect_uris: ['http://127.0.0.1/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none'
        })
      })
      if (!reg.ok) throw new Error(`OAuth 动态客户端注册失败：HTTP ${reg.status}`)
      const data = (await reg.json()) as { client_id?: string; client_secret?: string }
      clientId = data.client_id
      clientSecret = data.client_secret
    }
    if (!clientId) throw new Error('OAuth 缺少 client_id，且授权服务器不支持动态注册')

    // 注册成功后才开回调 server：元数据/注册失败不再泄漏本地监听端口
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const redirectUri = `http://127.0.0.1:${port}/callback`

    const authUrl = new URL(asMeta.authorization_endpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)
    if (resourceMeta.resource) authUrl.searchParams.set('resource', resourceMeta.resource)
    if (asMeta.scopes_supported?.length) authUrl.searchParams.set('scope', asMeta.scopes_supported.join(' '))

    http.oauth = { ...(http.oauth ?? {}), clientId, clientSecret, accessToken: undefined }
    let cancelWait: ((err: Error) => void) | null = null
    const session = {
      authUrl: authUrl.toString(),
      cancel: (err: Error): void => {
        try {
          cancelWait?.(err)
        } catch {
          /* 已结束 */
        }
      },
      complete: (async (): Promise<void> => {
        const code = await new Promise<string>((resolve, reject) => {
          cancelWait = reject
          const timer = setTimeout(() => reject(new Error('OAuth 授权超时')), 300_000)
          server.on('request', (req, res) => {
            const callback = new URL(req.url ?? '/', redirectUri)
            if (callback.searchParams.get('state') !== state) {
              res.writeHead(400)
              res.end('state mismatch')
              return
            }
            const error = callback.searchParams.get('error')
            const value = callback.searchParams.get('code')
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end('<h2>Metis 授权完成，可以关闭此页面。</h2>')
            clearTimeout(timer)
            if (error || !value) reject(new Error(`OAuth 授权失败：${error ?? 'missing code'}`))
            else resolve(value)
          })
        })
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId as string,
          code_verifier: verifier
        })
        if (clientSecret) body.set('client_secret', clientSecret)
        if (resourceMeta.resource) body.set('resource', resourceMeta.resource)
        const tokenRes = await fetch(asMeta.token_endpoint as string, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body
        })
        if (!tokenRes.ok) throw new Error(`OAuth token 交换失败：HTTP ${tokenRes.status}`)
        const token = (await tokenRes.json()) as {
          access_token?: string
          refresh_token?: string
          expires_in?: number
        }
        if (!token.access_token) throw new Error('OAuth token 响应缺少 access_token')
        http.oauth = {
          ...(http.oauth ?? {}),
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
          tokenEndpoint: asMeta.token_endpoint
        }
        saveToken(http.url, {
          accessToken: token.access_token,
          refreshToken: token.refresh_token,
          expiresAt: http.oauth.expiresAt,
          tokenEndpoint: asMeta.token_endpoint
        })
        this.authGeneration++
        this.errors.delete(http.url)
      })()
    }
    session.complete.catch(() => {}).finally(() => {
      this.authSessions.delete(http.url)
      this.authSessionNames.delete(serverName)
      try {
        server.close()
      } catch {
        /* 已关闭 */
      }
    })
    this.authSessions.set(http.url, session)
    this.authSessionNames.set(serverName, http.url)
    this.errors.set(http.url, { message: '等待浏览器授权…', authUrl: authUrl.toString() })
    void openExternal(authUrl.toString())
  }

  /** 用户从 UI/CLI 显式发起：等待该 server 的授权会话完成。成功后由调用方触发 reload。 */
  async authorizeByName(name: string): Promise<boolean> {
    const url = this.authSessionNames.get(name)
    const session = url ? this.authSessions.get(url) : undefined
    if (!session) return false
    try {
      await session.complete
      return true
    } catch {
      return false
    }
  }

  /** 用 refresh_token 换新 access token；成功返回 true 并持久化（含 tokenEndpoint）。 */
  private async refreshOAuth(http: NonNullable<Connection['http']>): Promise<boolean> {
    const oauth = http.oauth
    if (!oauth?.refreshToken || !oauth.tokenEndpoint) return false
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: oauth.refreshToken
      })
      if (oauth.clientId) body.set('client_id', oauth.clientId)
      if (oauth.clientSecret) body.set('client_secret', oauth.clientSecret)
      const res = await fetch(oauth.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body
      })
      const data = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string }
      if (!res.ok || !data.access_token) throw new Error(`HTTP ${res.status}`)
      oauth.accessToken = data.access_token
      if (data.refresh_token) oauth.refreshToken = data.refresh_token
      if (data.expires_in) oauth.expiresAt = Date.now() + data.expires_in * 1000
      this.authGeneration++
      saveToken(http.url, {
        accessToken: oauth.accessToken,
        refreshToken: oauth.refreshToken,
        expiresAt: oauth.expiresAt,
        tokenEndpoint: oauth.tokenEndpoint
      })
      return true
    } catch (err) {
      logger.warn('mcp.oauth_refresh_failed', { server: http.url, message: (err as Error).message })
      return false
    }
  }

  private async httpHeaders(http: NonNullable<Connection['http']>): Promise<Record<string, string>> {
    const headers = { ...http.headers }
    const oauth = http.oauth
    if (oauth?.accessToken) {
      const expired = Boolean(oauth.expiresAt && oauth.expiresAt < Date.now() + 30_000)
      if (expired) await this.refreshOAuth(http)
      if (oauth.accessToken) headers.authorization = `Bearer ${oauth.accessToken}`
    }
    return headers
  }

  private async httpRequest(
    conn: Connection,
    method: string,
    params: unknown,
    id?: number
  ): Promise<unknown> {
    const http = conn.http
    if (!http) throw new Error(`MCP ${conn.name} 不是 HTTP 传输`)
    const requestId = id ?? ++conn.nextId
    if (http.mode === 'sse') {
      if (!http.endpoint) throw new Error('SSE endpoint 尚未发现')
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(await this.httpHeaders(http))
      }
      const payload: Record<string, unknown> = { jsonrpc: '2.0', method, params }
      if (requestId >= 0) payload.id = requestId
      const waiting: Promise<unknown> =
        requestId >= 0
          ? new Promise((resolveP, rejectP) => {
              const timer = setTimeout(() => {
                conn.pending.delete(requestId)
                rejectP(new Error(`MCP ${conn.name} 请求超时：${method}`))
              }, 120_000)
              conn.pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
            })
          : Promise.resolve(undefined)
      // fetch 失败时 waiter 会成为孤儿，120s 后的 reject 无人接管 → unhandledRejection
      waiting.catch(() => {})
      try {
        const res = await fetch(http.endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        })
        if (!res.ok) throw new Error(`SSE POST 失败：HTTP ${res.status}`)
      } catch (err) {
        const waiter = requestId >= 0 ? conn.pending.get(requestId) : undefined
        if (waiter) {
          clearTimeout(waiter.timer)
          conn.pending.delete(requestId)
          waiter.reject(err as Error)
        }
        throw err
      }
      return waiting
    }
    let headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(await this.httpHeaders(http))
    }
    if (http.sessionId) headers['mcp-session-id'] = http.sessionId
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method, params }
    if (requestId >= 0) payload.id = requestId
    let res = await fetch(http.url, { method: 'POST', headers, body: JSON.stringify(payload) })
    if (res.status === 401) {
      await this.recoverFrom401(http, conn.name, res.headers.get('www-authenticate') ?? '')
      headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(await this.httpHeaders(http))
      }
      if (http.sessionId) headers['mcp-session-id'] = http.sessionId
      res = await fetch(http.url, { method: 'POST', headers, body: JSON.stringify(payload) })
    }
    const sessionId = res.headers.get('mcp-session-id')
    if (sessionId) http.sessionId = sessionId
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    if (requestId < 0 || res.status === 202) return undefined
    const text = await res.text()
    let message: { result?: unknown; error?: { message?: string } } | undefined
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as typeof message
          if (parsed && (parsed.result !== undefined || parsed.error)) message = parsed
        } catch {
          /* 忽略非 JSON SSE 事件 */
        }
      }
    } else {
      message = JSON.parse(text) as typeof message
    }
    if (!message) throw new Error('MCP HTTP 响应没有 JSON-RPC 结果')
    if (message.error) throw new Error(message.error.message ?? 'MCP error')
    return message.result
  }

  private async listTools(
    send: (method: string, params: unknown, id?: number) => Promise<unknown>
  ): Promise<McpTool[]> {
    const out: McpTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = (await send('tools/list', cursor ? { cursor } : {})) as {
        tools?: McpTool[]
        nextCursor?: string
      }
      out.push(...(res.tools ?? []))
      if (!res.nextCursor) break
      cursor = res.nextCursor
    }
    return out
  }

  private async listResources(
    send: (method: string, params: unknown, id?: number, timeoutMs?: number) => Promise<unknown>
  ): Promise<McpResource[]> {
    try {
      // 10s 短超时：不实现该方法的服务器（echo 类很常见）不值得让它拖满 120s——
      // 每次 connect 是 runner run 启动路径上的同步等待
      const res = (await send('resources/list', {}, undefined, 10_000)) as { resources?: McpResource[] }
      return res.resources ?? []
    } catch {
      return []
    }
  }

  private async listPrompts(
    send: (method: string, params: unknown, id?: number, timeoutMs?: number) => Promise<unknown>
  ): Promise<McpPrompt[]> {
    try {
      const res = (await send('prompts/list', {}, undefined, 10_000)) as { prompts?: McpPrompt[] }
      return res.prompts ?? []
    } catch {
      return []
    }
  }

  tools(): AgentTool[] {
    const out: AgentTool[] = []
    for (const conn of this.connections.values()) {
      for (const tool of conn.tools) {
        const name = toolName(conn.name, tool.name)
        const spec: ToolSpec = {
          name,
          description: tool.description ?? `MCP tool ${conn.name}/${tool.name}`,
          parameters: (tool.inputSchema as ToolSpec['parameters']) ?? { type: 'object', properties: {} }
        }
        out.push({
          spec,
          run: async (input) => {
            try {
              const result = (await this.call(conn, tool.name, input)) as {
                content?: { type?: string; text?: string }[]
                isError?: boolean
              }
              const text = (result.content ?? [])
                .map((part) => (part.type === 'text' ? part.text ?? '' : `[${part.type ?? 'content'}]`))
                .join('\n')
              return { content: text || '（MCP 工具没有返回文本内容）', isError: Boolean(result.isError), structured: result }
            } catch (err) {
              return { content: `MCP 工具失败：${(err as Error).message}`, isError: true }
            }
          }
        })
      }
      if (conn.resources.length) {
        out.push(
          {
            spec: {
              name: `mcp__${conn.name}__list_resources`,
              description: `List MCP resources exposed by ${conn.name}`,
              parameters: { type: 'object', properties: {} }
            },
            run: async () => {
              try {
                const result = await this.request(conn, 'resources/list', {})
                return { content: JSON.stringify(result, null, 2), isError: false, structured: result }
              } catch (err) {
                return { content: `MCP 资源列表失败：${(err as Error).message}`, isError: true }
              }
            }
          },
          {
            spec: {
              name: `mcp__${conn.name}__read_resource`,
              description: `Read an MCP resource by URI from ${conn.name}`,
              parameters: {
                type: 'object',
                properties: { uri: { type: 'string', description: 'Resource URI' } },
                required: ['uri']
              }
            },
            run: async (input) => {
              try {
                const result = await this.request(conn, 'resources/read', { uri: input.uri })
                return { content: JSON.stringify(result, null, 2), isError: false, structured: result }
              } catch (err) {
                return { content: `MCP 资源读取失败：${(err as Error).message}`, isError: true }
              }
            }
          }
        )
      }
      if (conn.prompts.length) {
        out.push(
          {
            spec: {
              name: `mcp__${conn.name}__list_prompts`,
              description: `List MCP prompts exposed by ${conn.name}`,
              parameters: { type: 'object', properties: {} }
            },
            run: async () => {
              try {
                const result = await this.request(conn, 'prompts/list', {})
                return { content: JSON.stringify(result, null, 2), isError: false, structured: result }
              } catch (err) {
                return { content: `MCP 提示词列表失败：${(err as Error).message}`, isError: true }
              }
            }
          },
          {
            spec: {
              name: `mcp__${conn.name}__get_prompt`,
              description: `Get an MCP prompt from ${conn.name}`,
              parameters: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'Prompt name' },
                  arguments: { type: 'object', description: 'Prompt arguments' }
                },
                required: ['name']
              }
            },
            run: async (input) => {
              try {
                const result = await this.request(conn, 'prompts/get', {
                  name: input.name,
                  arguments: input.arguments ?? {}
                })
                return { content: JSON.stringify(result, null, 2), isError: false, structured: result }
              } catch (err) {
                return { content: `MCP 提示词获取失败：${(err as Error).message}`, isError: true }
              }
            }
          }
        )
      }
    }
    return out
  }

  private call(conn: Connection, tool: string, args: Record<string, unknown>): Promise<unknown> {
    return this.request(conn, 'tools/call', { name: tool, arguments: args })
  }

  closeAll(): void {
    for (const conn of this.connections.values()) {
      try {
        conn.http?.streamAbort?.abort()
        killTree(conn.child)
      } catch {
        /* 已退出 */
      }
    }
    this.connections.clear()
    // 注意：不清 loadedKey。清掉它会让「同配置的下一次 reload」误判为配置变化而全量重连
    // （早退条件里的 connections.size 已保证空表时必然重建，loadedKey 只是缓存键）。
    // 未完成的授权会话一并取消（回调 server 随会话清理关闭）
    for (const session of this.authSessions.values()) {
      try {
        session.cancel(new Error('MCP 配置重载，授权会话已取消'))
      } catch {
        /* 已结束 */
      }
    }
  }
}

export const mcpHost = new McpHost()
