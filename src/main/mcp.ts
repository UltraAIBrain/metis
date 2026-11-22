import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentTool } from './agent/tools/types'
import type { McpServerStatus, ToolSpec } from '@shared/types'
import { getDataDir } from './paths'
import { logger } from './logger'

interface StoredOAuthToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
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
          decrypt: (value) =>
            value.startsWith('enc:')
              ? safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
              : value
        }
      }
    }
  } catch {
    /* 回退到本地混淆 */
  }
  return {
    encrypt: (value) => `plain:${Buffer.from(value, 'utf8').toString('base64')}`,
    decrypt: (value) =>
      value.startsWith('plain:') ? Buffer.from(value.slice(6), 'base64').toString('utf8') : value
  }
}

function readTokens(): Record<string, StoredOAuthToken> {
  try {
    const raw = JSON.parse(readFileSync(tokenFile(), 'utf8')) as Record<
      string,
      { accessToken?: string; refreshToken?: string; expiresAt?: number }
    >
    const box = secretBox()
    const out: Record<string, StoredOAuthToken> = {}
    for (const [url, token] of Object.entries(raw)) {
      if (!token?.accessToken) continue
      out[url] = {
        accessToken: box.decrypt(token.accessToken),
        refreshToken: token.refreshToken ? box.decrypt(token.refreshToken) : undefined,
        expiresAt: token.expiresAt
      }
    }
    return out
  } catch {
    return {}
  }
}

function saveToken(url: string, token: StoredOAuthToken): void {
  const all = readTokens()
  all[url] = token
  try {
    const box = secretBox()
    const sealed: Record<string, StoredOAuthToken> = {}
    for (const [key, value] of Object.entries(all)) {
      sealed[key] = {
        accessToken: box.encrypt(value.accessToken),
        refreshToken: value.refreshToken ? box.encrypt(value.refreshToken) : undefined,
        expiresAt: value.expiresAt
      }
    }
    writeFileSync(tokenFile(), JSON.stringify(sealed, null, 2))
  } catch (err) {
    logger.warn('mcp.oauth_token_save_failed', { message: (err as Error).message })
  }
}

async function openExternal(url: string): Promise<void> {
  try {
    if (process.versions.electron) {
      const electron = require('electron') as typeof import('electron')
      await electron.shell.openExternal(url)
      return
    }
    const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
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

class McpHost {
  private connections = new Map<string, Connection>()
  private errors = new Map<string, { message: string; authUrl?: string }>()
  private loadedKey = ''

  async reload(cwd: string | undefined, trusted: boolean): Promise<void> {
    const user = readConfig(join(getDataDir(), 'mcp.json'))
    const project = trusted && cwd ? readConfig(join(cwd, '.metis', 'mcp.json')) : {}
    const servers = { ...user, ...project }
    const key = JSON.stringify(servers)
    if (key === this.loadedKey && this.connections.size) return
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
    return new Promise((resolve, reject) => {
      const child = spawn(command, config.args ?? [], {
        cwd,
        env: { ...process.env, ...config.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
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

      const send = (method: string, params: unknown, id?: number): Promise<unknown> => {
        const requestId = id ?? ++conn.nextId
        const payload = { jsonrpc: '2.0', method, params }
        if (requestId >= 0) (payload as Record<string, unknown>).id = requestId
        child.stdin.write(`${JSON.stringify(payload)}\n`)
        if (requestId < 0) return Promise.resolve(undefined)
        return new Promise((resolveP, rejectP) => {
          const timer = setTimeout(() => {
            pending.delete(requestId)
            rejectP(new Error(`MCP ${name} 请求超时：${method}`))
          }, 120_000)
          pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
        })
      }

      rl.on('line', onMessage)
      child.stderr.on('data', (b: Buffer) => logger.debug('mcp.stderr', { server: name, text: b.toString().slice(0, 500) }))
      child.on('exit', (code) => {
        logger.warn('mcp.exited', { server: name, code })
        for (const waiter of pending.values()) {
          clearTimeout(waiter.timer)
          waiter.reject(new Error(`MCP ${name} 已退出`))
        }
        pending.clear()
        if (this.connections.get(name) === conn) this.connections.delete(name)
      })
      child.on('error', (err) => reject(err))

      send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: { resources: {}, prompts: {} },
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
          resolve(conn)
        })
        .catch(reject)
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
    let headers: Record<string, string> = {
      accept: 'text/event-stream',
      ...(await this.httpHeaders(http))
    }
    let res = await fetch(http.url, { headers, signal: http.streamAbort.signal })
    if (res.status === 401 && !http.oauth?.accessToken) {
      await this.beginOAuth(http, res.headers.get('www-authenticate') ?? '')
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
    const send = (method: string, params: unknown, id?: number): Promise<unknown> =>
      this.request(conn, method, params, id)
    await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { resources: {}, prompts: {} },
      clientInfo: { name: 'metis', version: '1.0.0' }
    })
    await send('notifications/initialized', {}, -1)
    conn.tools = await this.listTools(send)
    conn.resources = await this.listResources(send)
    conn.prompts = await this.listPrompts(send)
    return conn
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
    } catch (err) {
      if (!(err as Error).message.includes('aborted')) endpointReject(err as Error)
      for (const waiter of conn.pending.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(err as Error)
      }
      conn.pending.clear()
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

  private samplingHandler?: (server: string, params: Record<string, unknown>) => Promise<unknown>
  private elicitationHandler?: (server: string, params: Record<string, unknown>) => Promise<unknown>
  private activeServerRequests = 0

  setSamplingHandler(fn: (server: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.samplingHandler = fn
  }

  setElicitationHandler(fn: (server: string, params: Record<string, unknown>) => Promise<unknown>): void {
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
        result = await this.withTimeout(this.samplingHandler(conn.name, msg.params ?? {}), 180_000)
      } else if (msg.method === 'elicitation/create') {
        if (!this.elicitationHandler) throw new Error('elicitation 未启用')
        result = await this.withTimeout(this.elicitationHandler(conn.name, msg.params ?? {}), 600_000)
      } else {
        throw new Error(`不支持的 server 请求：${msg.method ?? ''}`)
      }
      await this.respond(conn, id, result)
    } catch (err) {
      await this.respond(conn, id, undefined, (err as Error).message)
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
    const send = (method: string, params: unknown, id?: number): Promise<unknown> =>
      this.request(conn, method, params, id)
    await send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { resources: {}, prompts: {} },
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
    id?: number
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
      }, 120_000)
      conn.pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
    })
  }

  private async beginOAuth(
    http: NonNullable<Connection['http']>,
    wwwAuth: string
  ): Promise<void> {
    const metaUrl =
      /resource_metadata="([^"]+)"/.exec(wwwAuth)?.[1] ??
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
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const redirectUri = `http://127.0.0.1:${port}/callback`

    let clientId = http.oauth?.clientId
    let clientSecret = http.oauth?.clientSecret
    if (!clientId && asMeta.registration_endpoint) {
      const reg = await fetch(asMeta.registration_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Metis',
          redirect_uris: [redirectUri],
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

    const authUrl = new URL(asMeta.authorization_endpoint)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', clientId)
    authUrl.searchParams.set('redirect_uri', redirectUri)
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)
    if (resourceMeta.resource) authUrl.searchParams.set('resource', resourceMeta.resource)
    if (asMeta.scopes_supported?.length) authUrl.searchParams.set('scope', asMeta.scopes_supported.join(' '))

    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        server.close()
        reject(new Error('OAuth 授权超时'))
      }, 300_000)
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
        server.close()
        if (error || !value) reject(new Error(`OAuth 授权失败：${error ?? 'missing code'}`))
        else resolve(value)
      })
      http.oauth = {
        ...(http.oauth ?? {}),
        clientId,
        clientSecret,
        accessToken: undefined
      }
      this.errors.set(http.url, { message: '等待浏览器授权…', authUrl: authUrl.toString() })
      void openExternal(authUrl.toString())
    })

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier
    })
    if (clientSecret) body.set('client_secret', clientSecret)
    if (resourceMeta.resource) body.set('resource', resourceMeta.resource)
    const tokenRes = await fetch(asMeta.token_endpoint, {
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
      expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined
    }
    saveToken(http.url, {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: http.oauth.expiresAt
    })
    this.errors.delete(http.url)
  }

  private async httpHeaders(http: NonNullable<Connection['http']>): Promise<Record<string, string>> {
    const headers = { ...http.headers }
    const oauth = http.oauth
    if (oauth?.accessToken) {
      const expired = Boolean(oauth.expiresAt && oauth.expiresAt < Date.now() + 30_000)
      if (expired && oauth.refreshToken && oauth.tokenEndpoint) {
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
        } catch (err) {
          logger.warn('mcp.oauth_refresh_failed', { server: http.url, message: (err as Error).message })
        }
      }
      headers.authorization = `Bearer ${oauth.accessToken}`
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
      const waiting =
        requestId >= 0
          ? new Promise((resolveP, rejectP) => {
              const timer = setTimeout(() => {
                conn.pending.delete(requestId)
                rejectP(new Error(`MCP ${conn.name} 请求超时：${method}`))
              }, 120_000)
              conn.pending.set(requestId, { resolve: resolveP, reject: rejectP, timer })
            })
          : Promise.resolve(undefined)
      const res = await fetch(http.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      })
      if (!res.ok) throw new Error(`SSE POST 失败：HTTP ${res.status}`)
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
    if (res.status === 401 && !http.oauth?.accessToken) {
      await this.beginOAuth(http, res.headers.get('www-authenticate') ?? '')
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
    send: (method: string, params: unknown, id?: number) => Promise<unknown>
  ): Promise<McpResource[]> {
    try {
      const res = (await send('resources/list', {})) as { resources?: McpResource[] }
      return res.resources ?? []
    } catch {
      return []
    }
  }

  private async listPrompts(
    send: (method: string, params: unknown, id?: number) => Promise<unknown>
  ): Promise<McpPrompt[]> {
    try {
      const res = (await send('prompts/list', {})) as { prompts?: McpPrompt[] }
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
        conn.child?.kill()
      } catch {
        /* 已退出 */
      }
    }
    this.connections.clear()
    this.loadedKey = ''
  }
}

export const mcpHost = new McpHost()
