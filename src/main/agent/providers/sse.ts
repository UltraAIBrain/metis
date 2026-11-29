import { AgentFailure, classifyHttp, networkFailure, parseRetryAfterMs } from '../errors'

/**
 * 空闲超时：连接没断但迟迟没有新数据时，不能无限等下去。
 * 用 120s 是因为推理模型"先想很久再出字"很常见，太短会误杀。
 */
const IDLE_TIMEOUT_MS = 120_000
const HEADER_TIMEOUT_MS = 60_000

interface SseOptions {
  /** 用户中断信号；中止时不再把 reader.read() 的错误当成网络问题 */
  signal?: AbortSignal
  idleMs?: number
}

/**
 * 按 SSE 规范解析：以空行为事件分隔，同一事件的多行 `data:` 用 \n 拼接后产出；
 * event:/id:/retry:/注释行忽略。每读到一块数据就重置空闲计时器，
 * 卡住的连接会在超时后抛 network 错误（可重试）。
 */
export async function* sseData(res: Response, opts: SseOptions = {}): AsyncGenerator<string> {
  if (!res.body) throw new AgentFailure('bad_response', '模型服务返回了空响应体')
  const startedAt = Date.now()
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const idleMs = opts.idleMs ?? IDLE_TIMEOUT_MS
  let buffer = ''
  let dataLines: string[] = []

  const readOnce = (): Promise<{ done: boolean; value?: Uint8Array }> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new AgentFailure('network', `等待模型响应超时：${Math.round(idleMs / 1000)} 秒内没有收到任何数据`, {
            retryable: true
          })
        )
      }, idleMs)

      reader.read().then(
        (r) => {
          clearTimeout(timer)
          resolve(r)
        },
        (e) => {
          clearTimeout(timer)
          reject(e)
        }
      )
    })

  function* flushEvent(): Generator<string> {
    if (!dataLines.length) return
    const payload = dataLines.join('\n')
    dataLines = []
    if (payload.trim()) yield payload
  }

  try {
    for (;;) {
      const { done, value } = await readOnce()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        if (line === '') {
          yield* flushEvent()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''))
        }
        nl = buffer.indexOf('\n')
      }
    }
    // 流结束：残余不带换行的最后一行与未 flush 的事件也要处理
    const tail = buffer.replace(/\r$/, '')
    if (tail.startsWith('data:')) dataLines.push(tail.slice(5).replace(/^ /, ''))
    yield* flushEvent()
  } catch (err) {
    // 超时或中断后要显式取消，否则连接会挂在那里占着资源
    try {
      await reader.cancel()
    } catch {
      /* 已关闭 */
    }
    if (err instanceof AgentFailure) throw err
    // 用户主动中止保持原样——重试层会先检查 signal.aborted，不把中止当网络错误
    if (opts.signal?.aborted || (err as Error)?.name === 'AbortError') throw err
    // body 中段的 socket 断开（代理/网关掐长连接）也走统一分类：
    // 否则裸 TypeError: terminated 既不重试（即使一个 token 都没推）也不可读
    throw networkFailure(err, res.url || '', Date.now() - startedAt)
  } finally {
    // 正常结束（[DONE]/done）也要取消：服务器发完仍保持 chunked 连接时，
    // 不 cancel 会滞留连接；cancel 会同时释放锁，releaseLock 兜底容错
    try {
      await reader.cancel()
    } catch {
      /* 已关闭 */
    }
    try {
      reader.releaseLock()
    } catch {
      /* cancel 已释放 */
    }
  }
}

/**
 * 有界读错误响应体：服务器返回错误状态后挂起不发体时，不能永久等（默认 10s 上限）。
 * 超时/读取失败返回空串；超时会 cancel 掉 reader 释放连接。
 * 自己读流而不调 res.text()：res.text() 会把 body 锁住并消费完，超时后再 cancel 只会抛
 * TypeError，注释宣称的「释放连接」根本不会发生。
 */
export async function readErrorBody(res: Response, timeoutMs = 10_000): Promise<string> {
  // body 已被别处消费/锁定（getReader 会直接抛 TypeError）：按「读不到内容」处理，保持返回空串的语义
  if (!res.body || res.body.locked) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let timer: ReturnType<typeof setTimeout> | undefined
  let text = ''
  const readOnce = (): Promise<{ done: boolean; value?: Uint8Array }> =>
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('读取错误响应体超时')), timeoutMs)
      reader.read().then(
        (r) => {
          clearTimeout(timer)
          resolve(r)
        },
        (e) => {
          clearTimeout(timer)
          reject(e)
        }
      )
    })
  try {
    for (;;) {
      const { done, value } = await readOnce()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } catch {
    // 超时或读取失败：cancel 会顺带释放锁，挂起的连接随之断开
    try {
      await reader.cancel()
    } catch {
      /* 已关闭 */
    }
    return ''
  } finally {
    if (timer) clearTimeout(timer)
    try {
      reader.releaseLock()
    } catch {
      /* cancel 已释放 */
    }
  }
}

/** 非 2xx 统一转成可分类错误；限流/5xx 会把 Retry-After 带下去给重试策略。 */
export async function ensureOk(res: Response): Promise<void> {
  if (res.ok) return
  const body = await readErrorBody(res)
  throw classifyHttp(res.status, body, parseRetryAfterMs(res.headers.get('retry-after')))
}

/**
 * fetch 的网络层异常包装：响应头超时后中止连接，外部中断信号继续覆盖响应体。
 * 失败时统一走 networkFailure()，把 cause 链摊平成一句可操作的话——
 * 只报 "fetch failed" 等于没报（DNS / 端口 / 超时 / 证书 全一样）。
 */
export async function request(url: string, init: RequestInit, timeoutMs = HEADER_TIMEOUT_MS): Promise<Response> {
  const started = Date.now()
  // 两个中断源合成为一个信号：外部（用户中止 / run.abort）+ 响应头超时。
  // 合成信号必须一直挂在 fetch 上：响应体是流式的，abort 要能继续传到 body，
  // 否则「已中止」之后模型输出还会继续流进来、本轮回答仍被当成正常完成落盘。
  const timeout = new AbortController()
  const signal = init.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal })
  } catch (err) {
    if (init.signal?.aborted) throw err
    const elapsed = Date.now() - started
    if (timeout.signal.aborted) {
      throw new AgentFailure(
        'network',
        `等待 ${hostOf(url)} 的响应头超时（${Math.round(timeoutMs / 1000)}s，已等 ${(elapsed / 1000).toFixed(1)}s）`,
        { retryable: true, code: 'header_timeout' }
      )
    }
    if ((err as Error).name === 'AbortError') throw err
    throw networkFailure(err, url, elapsed)
  } finally {
    // 只清「等响应头」的计时器；合成信号与外部 signal 的联动要保留给响应体
    // （fetch 已持有它，body 读到一半时用户仍应能中止）
    clearTimeout(timer)
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url.slice(0, 60)
  }
}

export function safeJsonParse(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text || '{}') as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    /* 统一转成可读的 provider 错误，绝不把破损参数交给工具执行 */
  }
  throw new AgentFailure(
    'bad_response',
    `模型返回了无法解析的工具参数（${text.slice(0, 200) || '空'}），已取消本次工具调用`
  )
}

/**
 * 工具参数解析（截断感知）：输出因长度上限截断时参数 JSON 可能只写了一半，
 * 此时硬失败会丢弃整个流（含已流出的正文与其他完整调用），runner 的
 * "maxTokens+toolUse → 补可重发错误结果" 兜底反而变成死代码。截断时解析失败
 * 返回空对象，让兜底路径接管；非截断的破损参数仍然硬失败。
 */
export function parseToolArgs(text: string, truncated: boolean): Record<string, unknown> {
  if (!truncated) return safeJsonParse(text)
  try {
    const v = JSON.parse(text) as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    /* 截断产生的残缺 JSON：交给 runner 的 maxTokens 兜底 */
  }
  return {}
}
