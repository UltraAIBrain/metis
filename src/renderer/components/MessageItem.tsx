import { memo, useState } from 'react'
import type { AssistantMessage, BranchInfo, Message, ToolMessage } from '@shared/types'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { formatSize } from '../util'

/** 智能体名称固定，不随所选模型变化。 */
const AGENT_NAME = 'Metis'

function textOf(m: AssistantMessage): string {
  return m.blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
}

/** 回复时间按本地时区显示，历史消息使用各自持久化的 ts。 */
function formatMessageTime(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

interface Props {
  message: Message
  branch?: BranchInfo
  onFork: (id: string) => void
  onSwitch: (id: string, dir: -1 | 1) => void
  onLabel: (id: string, label?: string) => void
  label?: string
  canFork: boolean
  /** 失败的这条回复就是当前叶子时，才允许"重试这一步"（回退一格重新生成） */
  canRetry?: boolean
  onRetry?: () => void
}

export const MessageItem = memo(function MessageItem({
  message,
  branch,
  onFork,
  onSwitch,
  onLabel,
  label,
  canFork,
  canRetry,
  onRetry
}: Props): JSX.Element {
  const [copied, setCopied] = useState(false)
  // 标签的行内编辑器：Electron 渲染层不支持 window.prompt（直接抛异常），
  // 之前用它实现的标签功能在应用里实际是坏的——换成行内输入 + Enter 保存
  const [labelEditing, setLabelEditing] = useState(false)
  if (message.role === 'user') {
    return (
      <div className="msg msg-user">
        <div className="user-bubble">
          {message.text}
          {message.attachments?.length ? (
            <div className="msg-attachments">
              {message.attachments.map((a) => (
                <span className={`msg-attach ${a.kind}`} key={a.id} title={`${a.name} · ${formatSize(a.size)}`}>
                  {a.kind === 'image' ? '🖼' : '📄'} {a.name}
                  <span className="msg-attach-size">{formatSize(a.size)}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  if (message.role === 'tool') {
    return <ToolCard message={message as ToolMessage} />
  }

  const text = textOf(message)
  const hasTools = message.blocks.some((b) => b.type === 'tool_use')
  // 工具调用的中间响应不单独挂“回复尾注”，避免每个工具轮都重复模型和时间。
  const showReplyMeta = message.stopReason !== 'toolUse' || Boolean(text)
  const timestamp = formatMessageTime(message.ts)

  return (
    <div className={`msg msg-assistant ${message.stopReason === 'error' ? 'failed' : ''}`}>
      <div className="msg-head">
        <span className="avatar">M</span>
        <span className="msg-author">{AGENT_NAME}</span>
        {message.stopReason === 'aborted' && <span className="tag">已中止</span>}
        {message.stopReason === 'error' && <span className="tag err">出错</span>}

        <div className="msg-tools">
          {text && (
            <button
              className="ghost-btn"
              type="button"
              title="复制这条回答"
              onClick={() => {
                void navigator.clipboard.writeText(text).then(() => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1200)
                })
              }}
            >
              {copied ? '已复制' : '复制'}
            </button>
          )}
          {branch && (
            <span className="branch-switch">
              <button type="button" onClick={() => onSwitch(message.id, -1)} disabled={branch.index === 0} title="上一个分支">
                ‹
              </button>
              <span className="branch-label">
                {branch.index + 1}/{branch.count}
              </span>
              <button
                type="button"
                onClick={() => onSwitch(message.id, 1)}
                disabled={branch.index === branch.count - 1}
                title="下一个分支"
              >
                ›
              </button>
            </span>
          )}
          {label && <span className="tag msg-label"># {label}</span>}
          {labelEditing ? (
            <span className="msg-label-editor">
              <input
                type="text"
                defaultValue={label ?? ''}
                autoFocus
                placeholder="标签名（留空清除）"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    onLabel(message.id, e.currentTarget.value.trim() || undefined)
                    setLabelEditing(false)
                  } else if (e.key === 'Escape') {
                    setLabelEditing(false)
                  }
                }}
                onBlur={() => setLabelEditing(false)}
              />
            </span>
          ) : (
            <button
              className="ghost-btn"
              type="button"
              onClick={() => setLabelEditing(true)}
              title="给这条消息加书签（Enter 保存，Esc 取消）"
            >
              标签
            </button>
          )}
          {canFork && (
            <button className="ghost-btn" type="button" onClick={() => onFork(message.id)} title="从这条消息分叉出新分支">
              分叉
            </button>
          )}
        </div>
      </div>

      {text ? <Markdown text={text} /> : null}
      {!text && !hasTools && !message.error && <div className="msg-muted">（无文本输出）</div>}
      {message.error && (
        <div className="msg-error">
          <span className="msg-error-title">请求失败</span>
          <pre>{message.error}</pre>
          {canRetry && (
            <button
              className="retry-btn"
              type="button"
              onClick={onRetry}
              title="用同一份上下文重新请求这一步，不新增消息；失败的那次会留成兄弟分支"
            >
              重试这一步
            </button>
          )}
        </div>
      )}
      {showReplyMeta && (
        <div className="msg-meta" title={new Date(message.ts).toLocaleString()}>
          <span className="msg-meta-model">{message.model}</span>
          {timestamp && (
            <>
              <span className="msg-meta-sep">·</span>
              <time className="msg-meta-time" dateTime={new Date(message.ts).toISOString()}>
                {timestamp}
              </time>
            </>
          )}
        </div>
      )}
    </div>
  )
})
