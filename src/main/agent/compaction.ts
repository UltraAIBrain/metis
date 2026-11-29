import type { Message } from '@shared/types'

/**
 * 单条工具结果"送摘要"时的上限：摘要需要关键结论，不需要整段日志。
 * 口径说明：这里是送摘要模型的截断值（控制摘要成本）；判断窗口占用用的是
 * messageTokens 的全文计数，两者故意不同（见该函数注释），不是漏改。
 */
const TOOL_CLIP = 2_000
/** 单条助手正文"送摘要"时的上限，避免一个超长代码块挤掉其余上下文；口径同 TOOL_CLIP。 */
const ASSISTANT_CLIP = 8_000
const OMITTED_MARK = '\n\n[…较早的对话已按压缩预算省略…]\n\n'

export interface SerializedConversation {
  text: string
  /** 是否对单条内容做了截断 */
  clipped: boolean
  /** 是否因为整体超预算省略了中间部分 */
  omitted: boolean
  /** 原始消息条数，用于日志和提示 */
  messages: number
}

export interface FileOperations {
  read: string[]
  modified: string[]
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = Math.max(0, limit - 24)
  return `${text.slice(0, head)}\n…（已截断 ${text.length - head} 字符）`
}

function messagePart(message: Message): { text: string; clipped: boolean } {
  if (message.role === 'user') {
    const attachments = message.attachments?.length
      ? `\n[附件：${message.attachments.map((item) => item.name).join('、')}]`
      : ''
    return { text: `## User\n${message.text}${attachments}`, clipped: false }
  }
  if (message.role === 'tool') {
    const mark = message.isError ? '（错误）' : ''
    return {
      text: `## Tool ${message.name}${mark}\n${clip(message.content, TOOL_CLIP)}`,
      clipped: message.content.length > TOOL_CLIP
    }
  }

  const text = message.blocks
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'tool_use') return `[调用工具 ${block.name}]`
      return ''
    })
    .filter(Boolean)
    .join('\n')
  return {
    text: text ? `## Assistant\n${clip(text, ASSISTANT_CLIP)}` : '',
    clipped: text.length > ASSISTANT_CLIP
  }
}

/**
 * 把会话消息序列化成纯文本再交给摘要模型。
 *
 * 压缩请求不应该沿用原始 tool_use/tool_result 结构：
 * - 旧工具结果可能非常大，正是超窗的主要来源；
 * - 截断/省略消息后容易破坏工具配对，provider 会拒绝请求；
 * - 摘要需要的是任务、决策和最终状态，不是完整日志。
 *
 * 超预算时保留最早的任务描述和最近的进展，对中间内容做省略标记。
 */
export function serializeConversation(messages: Message[], maxChars: number): SerializedConversation {
  const budget = Math.max(1_000, Math.floor(maxChars))
  let clipped = false
  const parts: string[] = []

  for (const message of messages) {
    const part = messagePart(message)
    if (!part.text) continue
    if (part.clipped) clipped = true
    parts.push(part.text)
  }

  const full = parts.join('\n\n')
  if (full.length <= budget) {
    return { text: full, clipped, omitted: false, messages: messages.length }
  }

  // 保留开头（原始任务）与结尾（最新状态/结论），中间明确标记被省略。
  const headBudget = Math.min(Math.floor(budget * 0.3), 12_000)
  const tailBudget = Math.max(0, budget - headBudget - OMITTED_MARK.length)
  const head = full.slice(0, headBudget)
  const tail = full.slice(Math.max(headBudget, full.length - tailBudget))
  return {
    text: `${head}${OMITTED_MARK}${tail}`,
    clipped: true,
    omitted: true,
    messages: messages.length
  }
}

function safePath(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

/** 从成功的 read/write/edit 工具结果提取精确文件路径，作为摘要的确定性补充。 */
export function extractFileOperations(messages: Message[]): FileOperations {
  const read = new Set<string>()
  const modified = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool' || message.isError) continue
    const path = safePath(message.input?.path)
    if (!path) continue
    if (message.name === 'read') read.add(path)
    else if (message.name === 'write' || message.name === 'edit') modified.add(path)
  }
  return {
    read: [...read].slice(-80),
    modified: [...modified].slice(-80)
  }
}

/** 摘要末尾的结构化文件清单：不依赖模型是否记得在正文里写路径。 */
export function fileOperationsSection(operations: FileOperations): string {
  if (!operations.read.length && !operations.modified.length) return ''
  const lines = ['', '<file-operations>']
  if (operations.modified.length) lines.push(`已修改：${operations.modified.join('、')}`)
  if (operations.read.length) lines.push(`已读取：${operations.read.join('、')}`)
  lines.push('</file-operations>')
  return lines.join('\n')
}

/**
 * 估算单条消息占用的 token 数，用于找自动压缩的切点。
 *
 * 这里一律按**完整内容**计数（tool 的整段 content、assistant 正文全文 + tool_use 的完整
 * 输入 JSON），因为它回答的是"真实请求里这条消息要占多少窗口"；而序列化给摘要模型时
 * 仍按 TOOL_CLIP / ASSISTANT_CLIP 截断，那回答的是"摘要把多少内容喂给模型"。
 * 两套口径服务不同目的，刻意不一致：切点用全文避免压缩后仍贴近窗口上限。
 */
function messageTokens(message: Message): number {
  if (message.role === 'user') return Math.ceil((message.text.length + 16) / 4)
  // tool 结果按完整 content 计：它整条都会进入真实请求，几十 KB 的工具输出
  // 不能按 TOOL_CLIP 截断值记，否则切点算出来偏小，压缩后仍贴近窗口上限
  if (message.role === 'tool') return Math.ceil(message.content.length / 4)
  // assistant 按块完整内容计：正文全文 + tool_use 的完整输入 JSON
  // （write/edit 调用的 input 可能带整份文件内容，只记工具名会严重低估）
  const text = message.blocks
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'tool_use') return `${block.name} ${JSON.stringify(block.input)}`
      return ''
    })
    .join('\n')
  return Math.ceil(text.length / 4)
}

/**
 * 自动压缩的切点：从尾部累计到 keepTokens，切在非 tool 消息上，
 * 保证新分支不会以孤立的 tool result 开头；同时至少把前面的内容留给摘要。
 */
export function findAutoCompactionCut(messages: Message[], keepTokens: number): number {
  if (messages.length < 4) return -1
  const target = Math.max(1_000, Math.floor(keepTokens))
  let total = 0
  for (let i = messages.length - 1; i > 0; i--) {
    const message = messages[i]
    total += messageTokens(message)
    if (total < target) continue
    // tool result 不能作为分支起点；向前找到最近的一条 user/assistant。
    for (let j = i; j > 0; j--) {
      if (messages[j].role !== 'tool') return j
    }
    return -1
  }
  return -1
}
