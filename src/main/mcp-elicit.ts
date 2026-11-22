import { randomUUID } from 'node:crypto'
import type { McpElicitField } from '@shared/types'

/**
 * MCP elicitation（elicitation/create）的 UI 桥：
 * 主进程把 schema 字段一次性推给渲染层 / CLI，等用户填完整个表单后统一回填。
 * 与 ask 工具同构：pending map + 双向投递器，桌面由 ipc.ts 绑定，CLI 由入口绑定。
 */

/** 外层 mcp.ts 对 elicitation 的超时是 600s，这里留出余量先自行回收。 */
const TIMEOUT_MS = 9 * 60_000
/** 单个表单最多展示的字段数，防止恶意 schema 生成超长表单 */
const MAX_FIELDS = 12
/** enum 候选最多展示的条数 */
const MAX_OPTIONS = 8

export interface McpElicitRequest {
  sessionId: string
  callId: string
  server: string
  message: string
  fields: McpElicitField[]
}

export interface McpElicitAnswer {
  action: 'accept' | 'decline'
  content?: Record<string, string | number | boolean>
}

interface PendingElicit {
  sessionId: string
  fields: McpElicitField[]
  resolve: (answer: McpElicitAnswer) => void
  reject: (err: Error) => void
}

/** callId → 等待中的表单；渲染层经 IPC mcp:elicit-answer 回填 */
const pending = new Map<string, PendingElicit>()

let deliver: ((req: McpElicitRequest) => void) | null = null
let deliverClosed: ((payload: { sessionId: string; callId: string }) => void) | null = null

export function bindElicitDelivery(fn: typeof deliver): void {
  deliver = fn
}

export function bindElicitCloseDelivery(fn: typeof deliverClosed): void {
  deliverClosed = fn
}

/** UI 输入是字符串；按 schema 声明的类型转换，server 侧按原类型校验。 */
function coerceValue(field: McpElicitField | undefined, raw: string): string | number | boolean {
  if (field?.valueType === 'number') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : raw
  }
  if (field?.valueType === 'boolean') {
    const lower = raw.trim().toLowerCase()
    if (lower === 'true' || lower === '1' || lower === 'yes') return true
    if (lower === 'false' || lower === '0' || lower === 'no') return false
  }
  return raw
}

/** 渲染层回填整个表单；action=decline 表示用户拒绝填写 */
export function answerMcpElicit(
  callId: string,
  action: 'accept' | 'decline',
  content?: Record<string, string>
): boolean {
  const p = pending.get(callId)
  if (!p) return false
  if (action === 'accept' && content) {
    // 空字符串字段视为「留空跳过」，不进 content——两个 UI 都会上送全量字段，剔除统一在这里做
    const filled = Object.fromEntries(
      Object.entries(content)
        .filter(([, value]) => value.trim() !== '')
        .map(([name, value]) => [name, coerceValue(p.fields.find((f) => f.name === name), value)])
    )
    p.resolve({ action, content: filled })
  } else p.resolve({ action: 'decline' })
  return true
}

/**
 * run 结束 / 会话删除时统一切掉该会话的未决表单（对齐 ask 的 abort 语义）：
 * 表单由某次工具调用期间到达，run 已结束时再等用户答复只会挂到超时。
 * 注意不要先 delete 再 reject：reject 内部的 cleanup 以「条目还在」为准，
 * 预先删除会让底层 promise 永远不被兑现。
 */
export function cancelElicitsForSession(sessionId: string, reason: string): number {
  let n = 0
  for (const p of [...pending.values()]) {
    if (p.sessionId !== sessionId) continue
    p.reject(new Error(reason))
    n++
  }
  return n
}

/** 从 MCP requestedSchema 解析出表单字段（截断保护在转换层做，UI 不再关心 schema） */
export function fieldsFromSchema(
  schema: unknown
): McpElicitField[] {
  const s = schema as
    | {
        properties?: Record<string, { enum?: unknown[]; description?: unknown; type?: unknown }>
        required?: unknown
      }
    | undefined
  const properties = s?.properties ?? {}
  const requiredList = Array.isArray(s?.required) ? s.required : []
  const requiredSet = new Set(requiredList.map((name) => String(name)))
  return Object.entries(properties)
    .slice(0, MAX_FIELDS)
    .map(([name, field]) => ({
      name,
      description: typeof field.description === 'string' ? field.description.slice(0, 300) : undefined,
      options: Array.isArray(field.enum) ? field.enum.map((value) => String(value)).slice(0, MAX_OPTIONS) : undefined,
      required: requiredSet.has(name),
      valueType:
        field.type === 'number' || field.type === 'integer'
          ? 'number'
          : field.type === 'boolean'
            ? 'boolean'
            : 'string'
    }))
}

/** 发起一次一次性表单请求，等待 UI / CLI 回填；超时由内部定时器与外层 withTimeout 双保险。 */
export function elicit(req: Omit<McpElicitRequest, 'callId'>): Promise<McpElicitAnswer> {
  const emit = deliver
  if (!emit) return Promise.reject(new Error('elicitation 通道不可用（界面未就绪）'))
  const callId = `elicit_${randomUUID()}`
  return new Promise<McpElicitAnswer>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.get(callId)?.reject(new Error('MCP elicitation 等待超时'))
    }, TIMEOUT_MS)
    const cleanup = (): boolean => {
      if (!pending.delete(callId)) return false
      clearTimeout(timer)
      try {
        deliverClosed?.({ sessionId: req.sessionId, callId })
      } catch {
        /* 关闭投递失败不影响流程 */
      }
      return true
    }
    pending.set(callId, {
      sessionId: req.sessionId,
      fields: req.fields,
      resolve: (answer) => {
        if (cleanup()) resolve(answer)
      },
      reject: (err) => {
        if (cleanup()) reject(err)
      }
    })
    try {
      emit({ ...req, callId })
    } catch (err) {
      pending.get(callId)?.reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}
