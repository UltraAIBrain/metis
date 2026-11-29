import { memo, useState } from 'react'
import { formatTokens } from '@shared/model-catalog'
import { contextWindowOf, isDraftId, sessionModelOf, sessionProfileOf, store, useSlice } from '../store'

function totalTokens(messages: { role: string; usage?: { input: number; output: number } }[]): {
  input: number
  output: number
} {
  let input = 0
  let output = 0
  for (const m of messages) {
    if (m.role === 'assistant' && m.usage) {
      input += m.usage.input
      output += m.usage.output
    }
  }
  return { input, output }
}

/** 有服务商价格元数据时才估算；未知价格返回 0，不猜固定单价。缓存命中 token 按 0.1x 计价。 */
function estimateCost(
  messages: { role: string; model?: string; usage?: { input: number; output: number; cachedInput?: number } }[],
  pricing: Map<string, { input: number; output: number }>
): number {
  let total = 0
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.usage || !message.model) continue
    const price = pricing.get(message.model)
    if (!price) continue
    const cached = Math.min(message.usage.cachedInput ?? 0, message.usage.input)
    const full = message.usage.input - cached
    total += ((full * price.input + cached * price.input * 0.1 + message.usage.output * price.output) / 1_000_000)
  }
  return total
}

function formatCost(value: number): string {
  if (value <= 0) return ''
  if (value < 0.01) return `$${value.toFixed(4)}`
  if (value < 1) return `$${value.toFixed(3)}`
  return `$${value.toFixed(2)}`
}

function short(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

interface ContextUsage {
  /** 最近一次请求的输入 token（= 下一次请求的基数） */
  input: number
  /** 模型窗口；未超过上限时不封顶，便于看清真实占用 */
  used: number
  window: number
}

/**
 * 上下文占用：以最近一次响应的 input tokens 为准（即下一次请求的基数）。
 * 分母必须走 contextWindowOf（接口值优先），否则内置表里没有的模型会被算成超限。
 */
function contextUsage(
  session: { messages: { role: string; usage?: { input: number } }[] } | null,
  window: number | undefined
): ContextUsage | null {
  if (!session || !window) return null
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i]
    if (m.role === 'assistant' && m.usage?.input) {
      return { input: m.usage.input, used: Math.round((m.usage.input / window) * 100), window }
    }
  }
  return null
}

export const StatusBar = memo(function StatusBar(): JSX.Element {
  const session = useSlice((s) => s.session)
  const runningIds = useSlice((s) => s.runningIds)
  const queue = useSlice((s) => s.queue)
  const config = useSlice((s) => s.config)
  const modelCache = useSlice((s) => s.modelCache)
  const [compacting, setCompacting] = useState(false)

  const id = session?.id
  const running = Boolean(id && runningIds.includes(id))
  const queued = id ? queue[id]?.length ?? 0 : 0
  const tokens = totalTokens(session?.messages ?? [])
  const pricing = new Map<string, { input: number; output: number }>()
  for (const profile of config.profiles) {
    for (const option of profile.models ?? []) {
      if (option.pricing) pricing.set(option.id, option.pricing)
    }
  }
  for (const options of Object.values(modelCache)) {
    for (const option of options) {
      if (option.pricing) pricing.set(option.id, option.pricing)
    }
  }
  const cost = estimateCost(session?.messages ?? [], pricing)
  const steps = session?.messages.filter((m) => m.role === 'assistant').length ?? 0
  const profile = sessionProfileOf({ session, config })
  const provider = profile?.label ?? '未配置提供商'
  const model = sessionModelOf({ session, config }) || '—'
  const window = contextWindowOf({ config, session, modelCache })
  const usage = contextUsage(session ?? null, window)

  const label = running ? (queued ? `运行中 · 排队 ${queued}` : '运行中') : '就绪'

  const compact = async (): Promise<void> => {
    if (!session || isDraftId(session.id) || compacting) return
    setCompacting(true)
    try {
      await store.compactSession(session.id)
    } catch (err) {
      store.notify('error', `压缩失败：${(err as Error).message}`)
    } finally {
      setCompacting(false)
    }
  }

  return (
    <footer className="statusbar">
      <span className={`status-dot ${running ? 'busy' : ''}`} />
      <span className="status-label">{label}</span>
      <span className="status-sep" />
      <span className="status-path" title={session?.cwd ?? ''}>
        {session?.cwd || (session ? '项目目录将在首次运行时自动创建' : '没有打开的项目')}
      </span>
      <span className="status-spacer" />
      {usage && session && !isDraftId(session.id) && (
        <>
          <span
            className={`status-ctx ${usage.used >= 90 ? 'hot' : usage.used >= 75 ? 'warn' : ''}`}
            title={`最近一次请求输入 ${usage.input.toLocaleString()} tokens，模型窗口 ${formatTokens(
              usage.window
            )}（${usage.window.toLocaleString()}）。接近上限时压缩上下文。`}
          >
            上下文 {usage.used}%
          </span>
          {(usage.used >= 60 || compacting) && (
            <button
              className="statusbar-btn"
              type="button"
              disabled={running || compacting}
              title="把当前分支总结成摘要，切到摘要新分支继续（原分支完整保留，可随时切回）"
              onClick={() => void compact()}
            >
              {compacting ? '压缩中…' : '压缩上下文'}
            </button>
          )}
          <span className="status-sep" />
        </>
      )}
      {tokens.input + tokens.output > 0 && (
        <span
          className="status-tokens"
          title={
            cost > 0
              ? `本会话累计：模型响应步数、token 用量与估算成本（价格来自服务商模型元数据，仅供参考）`
              : '本会话累计：模型响应步数与 token 用量；该模型未返回价格元数据'
          }
        >
          {steps} 步 · ↑{short(tokens.input)} ↓{short(tokens.output)}
          {cost > 0 ? ` · ≈${formatCost(cost)}` : ''}
        </span>
      )}
      <span className="status-model" title={`${provider} · ${model}`}>
        {provider} · {model}
      </span>
    </footer>
  )
})
