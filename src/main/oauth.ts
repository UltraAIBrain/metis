import { createServer, type Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import type { ConfigStore, StoredProfile } from './config'
import { logger } from './logger'

/**
 * OpenAI OAuth（PKCE + 本地回环重定向），与 Codex CLI 同款公开客户端：
 * 浏览器打开 auth.openai.com/authorize → 登录后跳回 http://localhost:1455/auth/callback
 * → 用 code + code_verifier 换 access/refresh token。
 *
 * access token 短效（约 1 小时），refresh token 长效；过期前自动刷新并写回配置。
 * 端点与端口都做成可注入，冒烟测试用本地假服务跑完整链路。
 */

export const OPENAI_AUTH_BASE = 'https://auth.openai.com'
export const OPENAI_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const OPENAI_REDIRECT_PORT = 1455

export interface OAuthTokens {
  accessToken: string
  refreshToken: string
  /** access token 过期时间（epoch ms）；取自 JWT exp，缺失时按 expires_in 估算 */
  expiresAt?: number
  /** 登录账号（id_token 里的 email），仅展示用 */
  account?: string
}

export interface OauthEndpoints {
  authBase?: string
  clientId?: string
  /** 本地回调端口；测试时用随机端口避免与真实服务冲突 */
  port?: number
  timeoutMs?: number
  /** 拿到授权 URL 后如何交给用户（桌面版开浏览器；终端版直接打印） */
  open?: (url: string) => void
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** PKCE：verifier 64 字符 base64url；challenge = SHA256(verifier) 的 base64url */
export function makePkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

/** 解 JWT payload（不验签：只读 exp / email 做本地判断，token 真伪由服务端把关） */
export function decodeJwt(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    return null
  }
}

function tokensFrom(json: Record<string, unknown>): OAuthTokens {
  const accessToken = typeof json.access_token === 'string' ? json.access_token : ''
  const refreshToken = typeof json.refresh_token === 'string' ? json.refresh_token : ''
  if (!accessToken || !refreshToken) {
    throw new Error(
      `token 响应缺少字段：${json.error_description ?? json.error ?? '无 access_token / refresh_token'}`
    )
  }
  const payload = decodeJwt(accessToken)
  const exp = typeof payload?.exp === 'number' ? payload.exp * 1000 : undefined
  const idPayload = typeof json.id_token === 'string' ? decodeJwt(json.id_token) : null
  const account =
    (typeof idPayload?.email === 'string' && idPayload.email) ||
    (typeof payload?.email === 'string' && payload.email) ||
    undefined
  return {
    accessToken,
    refreshToken,
    expiresAt: exp ?? (typeof json.expires_in === 'number' ? Date.now() + json.expires_in * 1000 : undefined),
    account: account || undefined
  }
}

async function tokenRequest(
  url: string,
  body: Record<string, string>,
  timeoutMs = 20_000
): Promise<OAuthTokens> {
  // 端点守卫：只允许 https 或本机回环（回环供测试注入假认证服务）。
  // 防 SSRF：code_verifier / refresh_token 永不发往非预期主机。
  const endpoint = new URL(url)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
  if (endpoint.protocol !== 'https:' && !loopback) {
    throw new Error(`拒绝向非 https 端点发送凭据：${url}`)
  }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    throw new Error(`无法连接认证服务（${url}）：${(err as Error).message}`)
  }
  const text = await res.text()
  if (!res.ok) {
    let detail = text
    let oauthError: string | undefined
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const v = parsed.error_description ?? parsed.error ?? text
      detail = typeof v === 'string' ? v : JSON.stringify(v)
      // 记录 OAuth 标准错误码（如 invalid_grant），供刷新失败时判断「授权是否失效」
      if (typeof parsed.error === 'string') oauthError = parsed.error
    } catch {
      /* 保留原文 */
    }
    const err = new Error(`token 接口返回 ${res.status}：${detail.slice(0, 200)}`) as Error & { oauthError?: string }
    if (oauthError) err.oauthError = oauthError
    throw err
  }
  try {
    return tokensFrom(JSON.parse(text) as Record<string, unknown>)
  } catch (err) {
    throw new Error(`token 响应解析失败：${(err as Error).message}`)
  }
}

/** 用授权码换 token（PKCE） */
export function exchangeCode(
  code: string,
  verifier: string,
  opts: Pick<OauthEndpoints, 'authBase' | 'clientId' | 'port'> = {}
): Promise<OAuthTokens> {
  const authBase = opts.authBase ?? OPENAI_AUTH_BASE
  const port = opts.port ?? OPENAI_REDIRECT_PORT
  return tokenRequest(`${authBase}/oauth/token`, {
    grant_type: 'authorization_code',
    client_id: opts.clientId ?? OPENAI_OAUTH_CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: `http://localhost:${port}/auth/callback`
  })
}

/** 刷新失败是否为授权失效（invalid_grant）：refresh token 可能已被其他进程轮换，值得重读配置重试 */
function isGrantInvalid(err: unknown): boolean {
  const e = err as (Error & { oauthError?: string }) | null
  if (e?.oauthError) return e.oauthError === 'invalid_grant'
  return typeof e?.message === 'string' && e.message.includes('invalid_grant')
}

/** 用 refresh token 换新的 access token（refresh token 可能轮换，一并更新） */
export function refreshTokens(
  refreshToken: string,
  opts: Pick<OauthEndpoints, 'authBase' | 'clientId'> = {}
): Promise<OAuthTokens> {
  const authBase = opts.authBase ?? OPENAI_AUTH_BASE
  return tokenRequest(`${authBase}/oauth/token`, {
    grant_type: 'refresh_token',
    client_id: opts.clientId ?? OPENAI_OAUTH_CLIENT_ID,
    refresh_token: refreshToken
  })
}

export function buildAuthorizeUrl(opts: { challenge: string; state: string } & OauthEndpoints): string {
  const authBase = opts.authBase ?? OPENAI_AUTH_BASE
  const port = opts.port ?? OPENAI_REDIRECT_PORT
  const params = new URLSearchParams({
    client_id: opts.clientId ?? OPENAI_OAUTH_CLIENT_ID,
    response_type: 'code',
    redirect_uri: `http://localhost:${port}/auth/callback`,
    scope: 'openid profile email offline_access',
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    state: opts.state
  })
  return `${authBase}/authorize?${params.toString()}`
}

export interface LoginHandle {
  promise: Promise<OAuthTokens>
  /** 用户取消 / 超时前主动终止（关闭回调服务） */
  cancel(reason?: string): void
}

/**
 * 完整登录流：起本地回调服务 → 生成授权 URL 交给 open() → 等浏览器带回 code → 换 token。
 * 任意环节失败都会关掉服务并 reject。
 */
export function startLogin(opts: OauthEndpoints = {}): LoginHandle {
  const port = opts.port ?? OPENAI_REDIRECT_PORT
  const timeoutMs = opts.timeoutMs ?? 300_000
  const { verifier, challenge } = makePkce()
  const state = b64url(randomBytes(16))
  const url = buildAuthorizeUrl({ ...opts, challenge, state })

  let server: Server | null = null
  let timer: NodeJS.Timeout | null = null
  let settled = false
  let codeHandled = false
  let failLogin: ((err: Error) => void) | null = null

  /** 等待监听句柄真正释放：server.close() 走 libuv uv_close，端口异步释放，
   *  不等它完成就 resolve/reject，调用方立刻用同端口发起下一次登录会撞 EADDRINUSE。
   *  浏览器可能还挂着并发连接（刷新成功页、favicon），close 回调会延后甚至不触发，
   *  所以先断开空闲连接，再用 2s 兜底，绝不让登录 promise 永久 pending。 */
  const closeAndRelease = async (): Promise<void> => {
    const srv = server
    server = null
    if (timer) clearTimeout(timer)
    timer = null
    if (!srv) return
    try {
      // 断掉 keep-alive 空闲连接，否则 close 回调要等它们自然超时
      srv.closeIdleConnections?.()
    } catch {
      /* 老版本运行时没有该 API */
    }
    await Promise.race([
      new Promise<void>((done) => srv.close(() => done())),
      new Promise<void>((done) => {
        const t = setTimeout(done, 2_000)
        // 兜底计时器不该拖住进程退出（CLI 登录完成后要能立即退出）
        t.unref()
      })
    ])
  }

  const promise = new Promise<OAuthTokens>((resolve, reject) => {
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      // 与成功路径走同一关闭流程：先关监听并等端口释放再 reject，
      // 这样取消后立刻重登不会撞 EADDRINUSE（也就不会出现误导性的“已有登录在进行”）。
      void closeAndRelease().then(
        () => reject(err),
        () => reject(err)
      )
    }
    failLogin = fail

    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://localhost:${port}`)
      if (u.pathname !== '/auth/callback') {
        res.writeHead(404).end()
        return
      }
      const code = u.searchParams.get('code')
      const errParam = u.searchParams.get('error')
      const backState = u.searchParams.get('state')
      // 先验 state 再处理 error/code：跨站请求不能靠伪造 error 中止一次有效登录。
      if (backState !== state) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('登录 state 不匹配，本次请求已忽略。')
        return
      }
      // 首个合法 code 受理后服务即关闭；迟到的重复回调（如刷新成功页）一律 409 忽略，
      // 避免二次换码失败把已经成功的登录 reject 掉。
      if (codeHandled) {
        res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('登录已受理，请回到 Metis 继续使用。')
        return
      }
      // 先给浏览器回话，再处理结果，用户不用等服务端
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<html><body style="font-family:system-ui;padding:40px;text-align:center">' +
          (code
            ? '<h2>登录成功</h2><p>可以回到 Metis 继续使用。</p>'
            : '<h2>登录未完成</h2><p>请回到应用重试。</p>') +
          '</body></html>'
      )
      if (errParam) {
        fail(new Error(`授权失败：${errParam}`))
        return
      }
      if (!code) {
        fail(new Error('回调缺少授权码'))
        return
      }
      codeHandled = true
      // 迟到的重复回调（如刷新成功页）由上方 409 拦截，不会再把已成功的登录 reject 掉。
      // 成功路径等待端口真正释放后再 resolve：调用方（冒烟/CLI 连续登录）立刻用同端口
      // 发起下一次登录，不等 uv_close 完成会撞 EADDRINUSE。
      exchangeCode(code, verifier, opts)
        .then(async (tokens) => {
          if (settled) return
          settled = true
          // 关闭阶段哪怕出现意外也不能让 promise 永久 pending
          try {
            await closeAndRelease()
          } finally {
            resolve(tokens)
          }
        })
        .catch(fail)
    })

    server.on('error', (err: NodeJS.ErrnoException) => {
      fail(
        err.code === 'EADDRINUSE'
          ? new Error(`本地回调端口 ${port} 被占用（是否已有一次登录在进行？）`)
          : new Error(`本地回调服务启动失败：${err.message}`)
      )
    })

    server.listen(port, '127.0.0.1', () => {
      opts.open?.(url)
    })

    timer = setTimeout(() => fail(new Error(`登录超时（${Math.round(timeoutMs / 1000)}s 内未完成浏览器授权）`)), timeoutMs)
  })

  return {
    promise,
    cancel: (reason) => {
      const message = reason ?? '用户取消登录'
      logger.info('oauth.login_cancelled', { reason: message })
      // 取消必须让 promise 立即失败；同时要关掉监听并等端口释放，
      // 否则用户马上重登会撞 EADDRINUSE（失败/取消统一走 fail）。
      failLogin?.(new Error(message))
    }
  }
}

/* ---------------- 与配置的衔接（主进程 / CLI 共用） ---------------- */

/** 该档案是否用 OAuth（目前只有 Codex/ChatGPT 登录这一条链路） */
export function hasOAuth(profile: StoredProfile): boolean {
  return profile.protocol === 'responses'
}

/**
 * 解析档案的请求凭据：OAuth 档案用 access token（过期自动刷新并写回配置），
 * 其余走 API Key / 环境变量。runner 每次构造 provider 前调用。
 * opts 只用于测试注入假端点，生产调用不传。
 */
const refreshFlights = new Map<string, Promise<OAuthTokens>>()

export async function resolveBearer(
  config: ConfigStore,
  profile: StoredProfile,
  opts: Pick<OauthEndpoints, 'authBase' | 'clientId'> = {}
): Promise<string> {
  if (hasOAuth(profile)) {
    const stored = config.oauthFor(profile.id)
    if (stored?.refreshToken) {
      let tokens = stored
      // 过期（或快过期）才刷新：提前 60s，避免临界请求带着将失效的 token
      if (!tokens.accessToken || (tokens.expiresAt ?? 0) - 60_000 < Date.now()) {
        try {
          let flight = refreshFlights.get(profile.id)
          if (!flight) {
            const expectedRefresh = stored.refreshToken
            flight = (async (): Promise<OAuthTokens> => {
              let refreshed: OAuthTokens
              try {
                refreshed = await refreshTokens(expectedRefresh, opts)
              } catch (err) {
                if (!isGrantInvalid(err)) throw err
                // invalid_grant：refresh token 已失效。可能是另一进程（桌面/CLI）刚完成轮换——
                // 重读磁盘配置，若 refreshToken 已变化，用新 token 重试一次；否则按原错误上抛。
                config.loadFresh()
                const latest = config.oauthFor(profile.id)
                if (!latest?.refreshToken || latest.refreshToken === expectedRefresh) throw err
                const rotatedRefresh = latest.refreshToken
                const retried = await refreshTokens(rotatedRefresh, opts)
                // 写回前再校验：另一进程刚写入的凭据不得被本次结果覆盖
                const current = config.oauthFor(profile.id)
                if (!current) throw new Error('登录状态已改变，已丢弃过期的刷新结果')
                if (current.refreshToken !== rotatedRefresh) return current
                config.setOAuth(profile.id, retried)
                logger.info('oauth.token_refreshed', { profile: profile.id, account: retried.account, viaRotated: true })
                return retried
              }
              // 刷新期间用户可能已 logout 或重新登录：旧响应不得把凭据写回去。
              // 另一进程若已完成轮换，直接采用它写入的新 token。
              const current = config.oauthFor(profile.id)
              if (!current) throw new Error('登录状态已改变，已丢弃过期的刷新结果')
              if (current.refreshToken !== expectedRefresh) return current
              config.setOAuth(profile.id, refreshed)
              logger.info('oauth.token_refreshed', { profile: profile.id, account: refreshed.account })
              return refreshed
            })()
            refreshFlights.set(profile.id, flight)
            const cleanup = (): void => {
              if (refreshFlights.get(profile.id) === flight) refreshFlights.delete(profile.id)
            }
            void flight.then(cleanup, cleanup)
          }
          tokens = await flight
        } catch (err) {
          logger.warn('oauth.refresh_failed', { profile: profile.id, message: (err as Error).message })
          throw new Error(
            `OpenAI 登录已过期且自动续期失败：${(err as Error).message}。请在设置里重新登录（或改用 API Key）。`
          )
        }
      }
      return tokens.accessToken
    }
    // 没有 OAuth 凭据时回落 API Key（用户也可以给 Codex 后端配网关 token）
  }
  return config.apiKeyFor(profile.id).key
}
