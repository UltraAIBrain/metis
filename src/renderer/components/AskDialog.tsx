import { memo, useEffect, useRef, useState } from 'react'
import { store, useSlice, type PendingQuestion } from '../store'

/** ask 工具的结构化提问卡片：点选一个候选，或展开输入框自行回答 */
export const AskDialog = memo(function AskDialog(): JSX.Element | null {
  const ask = useSlice((s) => s.askQueue[0])
  return ask ? <Question key={`${ask.sessionId}:${ask.callId}`} ask={ask} /> : null
})

function Question({ ask }: { ask: PendingQuestion }): JSX.Element {
  const [other, setOther] = useState('')
  const [showOther, setShowOther] = useState(false)
  const [answering, setAnswering] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const otherWasOpen = useRef(false)
  const title = useSlice((s) => s.sessions.find((session) => session.id === ask.sessionId)?.title)

  const answer = (choice: number, text = ''): void => {
    if (answering) return
    setAnswering(true)
    void store.answerAsk(ask.sessionId, ask.callId, choice, text).finally(() => setAnswering(false))
  }

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // 焦点必须离开输入框：留在那里的话，Enter 是发送、Esc 是中止整个任务
    const frame = requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>('.ask-option')?.focus())
    return () => {
      cancelAnimationFrame(frame)
      previous?.focus()
    }
  }, [])

  useEffect(() => {
    if (showOther) {
      otherWasOpen.current = true
      return
    }
    // 输入框被 Esc 收起后它已卸载：焦点掉到 body 的话卡片就收不到后续按键（再按 Esc 关不掉、Tab 也圈不住）
    if (otherWasOpen.current) dialogRef.current?.querySelector<HTMLElement>('.ask-other-btn')?.focus()
  }, [showOther])

  return (
    <div className="overlay ask-overlay">
      <div
        className="dialog ask-dialog"
        role="dialog"
        aria-modal="true"
        ref={dialogRef}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            // 只收起这张卡片（按「没有回答」回填），不能穿透成中止任务
            e.preventDefault()
            e.stopPropagation()
            answer(-1)
            return
          }
          if (e.key !== 'Tab') return
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')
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
        <div className="ask-title">{title ? `${title} · ` : ''}模型需要你确认</div>
        <p className="ask-question">{ask.question}</p>
        <div className="ask-options">
          {ask.options.map((opt, i) => (
            <button
              key={i}
              type="button"
              className="ask-option"
              disabled={answering}
              onClick={() => answer(i, opt)}
              title={opt}
            >
              <span className="ask-option-no">{String.fromCharCode(65 + i)}</span>
              <span className="ask-option-text">{opt}</span>
            </button>
          ))}
        </div>
        {showOther ? (
          <div className="ask-other-row">
            <input
              autoFocus
              value={other}
              disabled={answering}
              placeholder="输入你的回答，回车提交"
              onChange={(e) => setOther(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && other.trim()) answer(-1, other)
                if (e.key === 'Escape') {
                  // 先收起输入框；再按一次 Esc 才关卡片
                  e.stopPropagation()
                  setShowOther(false)
                }
              }}
            />
          </div>
        ) : (
          <button className="ask-other-btn" type="button" disabled={answering} onClick={() => setShowOther(true)}>
            其他…（自行输入）
          </button>
        )}
      </div>
    </div>
  )
}
