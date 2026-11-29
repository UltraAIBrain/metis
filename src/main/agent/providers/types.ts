import type { Block, Message, ProviderId, StopReason, ThinkingEffort, ToolSpec, Usage } from '@shared/types'
// 值导入必须用相对路径：smoke 走 tsx 直接运行 TS，解析不了 @shared 别名（vite 构建才有 alias）
import { claudeMajorVersion } from '../../../shared/model-catalog'

export type ProviderLog = (event: string, data?: unknown) => void

export interface StreamRequest {
  system: string
  messages: Message[]
  tools: ToolSpec[]
  model: string
  temperature: number
  /** 本次请求的输出上限；0 / 未设为沿用服务商默认 */
  maxTokens?: number
  /** 思考强度；模型不支持时 provider 会自动退回不传 */
  thinking: ThinkingEffort
  signal: AbortSignal
  onTextDelta: (text: string) => void
  /** 推理模型的思维链增量；只用于界面上"思考中"的反馈，不进历史 */
  onThinkingDelta?: (text: string) => void
}

export interface StreamResult {
  blocks: Block[]
  stopReason: StopReason
  usage?: Usage
}

export interface Provider {
  id: ProviderId
  stream(req: StreamRequest): Promise<StreamResult>
}

/** 跳过空的 assistant 消息，否则部分 provider 会直接 400。 */
export function isRenderable(m: Message): boolean {
  if (m.role !== 'assistant') return true
  return m.blocks.length > 0
}

export function textOf(blocks: Block[]): string {
  return blocks
    .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

/**
 * 只在看起来支持思考强度的模型上带参数。
 * 白名单式匹配，宁可漏传也不要给非推理模型塞一个它会 400 的字段。
 */
export function supportsEffort(model: string): boolean {
  // o 系列用前瞻而不是要求行尾，否则 o3-2025-04-16 这类带日期后缀的 id 会漏判
  return /(glm[-_.]?(4\.[5-9]|[5-9])|o[1-9](?=[-_]|$)|gpt[-_.]?[5-9]|deepseek[-_.]?(r1|v[3-9])|qwq|thinking|reasoner)/i.test(
    model
  )
}

/** Claude 5.x 起用 output_config.effort 控制思考深度（按主版本号判断，见 claudeMajorVersion） */
export function supportsAnthropicEffort(model: string): boolean {
  const major = claudeMajorVersion(model)
  return major != null && major >= 5
}

/**
 * 思考强度映射：三家协议的字段（reasoning_effort / reasoning.effort / output_config.effort）
 * 都只认 low/medium/high，`max` 原样透传会 400 后被当成"模型不支持"静默降级，统一映射为 high。
 */
export function mapEffort(effort: ThinkingEffort): 'low' | 'medium' | 'high' {
  return effort === 'max' ? 'high' : effort
}

/**
 * 从 400 错误体里提取服务端点名的参数名：先取 JSON 的 param 字段，再退回文本正则。
 * OpenAI 原生报错形如 "Unrecognized request argument supplied: stream_options"（无引号），
 * 也有 "Unsupported parameter: 'temperature'"（带引号）两种形态，分别匹配。
 */
export function extractUnsupportedParam(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { param?: unknown; error?: { param?: unknown } } | null
    const p = parsed?.error?.param ?? parsed?.param
    if (typeof p === 'string' && p.trim()) return p.trim()
  } catch {
    /* 非 JSON，走正则 */
  }
  // 带引号的字段名：关键词之后 40 字符内出现的第一个引号串
  const quoted = text.match(
    /(?:unknown field|unrecognized|unsupported|invalid|not support(?:ed)?)\D{0,40}?["'`]([A-Za-z_][\w.]*)["'`]/i
  )?.[1]
  if (quoted) return quoted
  // 无引号形态：只认「关键词 + 冒号 + 名字」，避免把关键词后面紧跟的普通单词当成字段名
  return text.match(/(?:supplied|parameter|argument|field|property)\s*:\s*([A-Za-z_][\w.]*)/i)?.[1]
}

/** 流内 error 事件按 type/code 分类：含 rate|overloaded 归限流，含 server|timeout 归服务端，其余坏响应。 */
export function classifyStreamError(err: { type?: unknown; code?: unknown } | undefined): 'rate_limit' | 'server' | 'bad_response' {
  const hay = `${String(err?.type ?? '')} ${String(err?.code ?? '')}`
  if (/rate|overloaded/i.test(hay)) return 'rate_limit'
  if (/server|timeout/i.test(hay)) return 'server'
  return 'bad_response'
}

/**
 * 服务端明确抱怨"参数不认识"——此时才应当去掉思考参数重试。
 * 刻意收紧：`not support` / `invalid.*param` 这类宽泛措辞会把真实错误
 * （例如模型不支持该能力）误判成参数问题，盲目删参数再多打一次请求。
 */
export function isUnsupportedParamError(text: string): boolean {
  return /reasoning[_\s-]?effort|output_config|unsupported (parameter|value)|unknown (field|parameter)|unrecognized/i.test(
    text
  )
}
