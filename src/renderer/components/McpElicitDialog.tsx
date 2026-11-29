import { memo, useEffect, useRef, useState } from 'react'
import { store, useSlice, type PendingElicit } from '../store'

/**
 * MCP elicitation 反向请求的一次性表单：全部字段一次展示、统一提交，
 * 队列按到达顺序处理（队首渲染，其余排队等待）。
 * 与普通 ask 卡片分开排队，sampling 授权确认仍在 AskDialog。
 */
export const McpElicitDialog = memo(function McpElicitDialog(): JSX.Element | null {
  const queue = useSlice((s) => s.elicitQueue)
  const first = queue[0]
  return first ? <Form key={first.callId} req={first} waiting={queue.length - 1} /> : null
})

function Form({ req, waiting }: { req: PendingElicit; waiting: number }): JSX.Element {
  const [values, setValues] = useState<Record<string, string>>({})
  const [answering, setAnswering] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDivElement>(null)
  const title = useSlice((s) => s.sessions.find((session) => session.id === req.sessionId)?.title)

  // 对齐 AskDialog 的焦点管理：打开时移入对话框（无字段时落到主按钮），关闭后还原
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = requestAnimationFrame(() => {
      const dialog = dialogRef.current
      if (!dialog) return
      const first = dialog.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled])')
      const target = first ?? dialog.querySelector<HTMLElement>('.btn-primary')
      target?.focus()
    })
    return () => {
      cancelAnimationFrame(frame)
      previous?.focus()
    }
  }, [])

  const submit = (action: 'accept' | 'decline'): void => {
    if (answering) return
    if (action === 'accept') {
      const missing = req.fields.filter((f) => f.required && !(values[f.name] ?? '').trim())
      if (missing.length) {
        setError(`必填项未填写：${missing.map((f) => f.name).join('、')}`)
        return
      }
    }
    setError('')
    setAnswering(true)
    void store
      .answerElicit(
        req.callId,
        action,
        action === 'accept' ? Object.fromEntries(req.fields.map((f) => [f.name, values[f.name] ?? ''])) : undefined
      )
      .finally(() => setAnswering(false))
  }

  const setValue = (name: string, value: string): void => {
    setValues((prev) => ({ ...prev, [name]: value }))
  }

  return (
    <div className="overlay elicit-overlay">
      <div
        className="dialog elicit-dialog"
        role="dialog"
        aria-modal="true"
        ref={dialogRef}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            // Esc 视为拒绝填写，且不能穿透成全局快捷键（如中止任务）
            e.preventDefault()
            e.stopPropagation()
            submit('decline')
            return
          }
          if (e.key !== 'Tab') return
          // 焦点圈定：Tab / Shift+Tab 在卡片内循环
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([disabled]), input:not([disabled]), select:not([disabled])'
            )
          ).filter((el) => el.offsetParent !== null)
          if (!items.length) return
          const first = items[0]
          const last = items[items.length - 1]
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
        }}
      >
        <div className="ask-title">
          {title ? `${title} · ` : ''}MCP server「{req.server}」请求补充输入
          {waiting > 0 ? `（还有 ${waiting} 个反向请求排队）` : ''}
        </div>
        <p className="ask-question">{req.message}</p>
        {req.fields.length === 0 ? (
          <p className="elicit-empty">该请求没有要求任何字段，确认即可继续。</p>
        ) : (
          <div className="elicit-form">
            {req.fields.map((field) => (
              <label key={field.name} className="elicit-field">
                <span className="elicit-field-label">
                  {field.name}
                  {field.required ? <em className="elicit-required">必填</em> : null}
                </span>
                {field.description ? <span className="elicit-field-desc">{field.description}</span> : null}
                {field.options && field.options.length >= 2 ? (
                  <select
                    value={values[field.name] ?? ''}
                    disabled={answering}
                    onChange={(e) => setValue(field.name, e.target.value)}
                  >
                    <option value="">请选择…</option>
                    {field.options.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={values[field.name] ?? ''}
                    disabled={answering}
                    placeholder={field.required ? '必填' : '可留空'}
                    onChange={(e) => setValue(field.name, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit('accept')
                    }}
                  />
                )}
              </label>
            ))}
          </div>
        )}
        {error ? <p className="elicit-error">{error}</p> : null}
        <div className="elicit-actions">
          <button type="button" className="btn-ghost" disabled={answering} onClick={() => submit('decline')}>
            拒绝填写
          </button>
          <button type="button" className="btn-primary" disabled={answering} onClick={() => submit('accept')}>
            {answering ? '提交中…' : '提交'}
          </button>
        </div>
      </div>
    </div>
  )
}
