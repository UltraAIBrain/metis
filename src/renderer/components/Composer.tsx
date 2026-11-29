import { memo, useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ClipboardEvent } from 'react'
import type { PickedFile } from '@shared/types'
import { isDraftId, store, type SendOutcome } from '../store'
import { formatSize } from '../util'
import { SessionDir } from './SessionDir'
import { ProjectApproval } from './ProjectApproval'
import { SessionModelPicker } from './SessionModelPicker'
import { SessionThinking } from './SessionThinking'

interface Props {
  sessionId: string
  running: boolean
  queue: string[]
  disabled: boolean
  needsModel?: boolean
  model: string
  /** 当前模型是否接受图片输入；不支持时图片附件会被拦下并说明原因 */
  supportsImages: boolean
  onSend: (
    sessionId: string,
    text: string,
    files: PickedFile[],
    mode?: 'steer' | 'followUp'
  ) => Promise<SendOutcome | null>
  onAbort: () => void
}

const MAX_PENDING = 8
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_TEXT_BYTES = 256 * 1024
/** 所有会话草稿的字节预算（附件字节 + 文本长度）；淘汰最旧的非当前草稿，避免长期堆积。 */
const MAX_DRAFT_BYTES = 128 * 1024 * 1024

/** 文本按 UTF-16 码元数近似计入预算：纯文本草稿超长同样参与淘汰 */
function draftBytes(draft: { value: string; pending: PickedFile[] }): number {
  return draft.value.length + draft.pending.reduce((n, f) => n + f.bytes.byteLength, 0)
}

/** 输入中的 @ 引用补全状态：start/end 是 @token 在文本里的区间 */
interface AtMenu {
  query: string
  start: number
  end: number
  items: string[]
  active: number
}

/** 消息里出现的 @ 引用（发送时内联成文本附件） */
const MENTION_RE = /(?:^|\s)@([^\s@]+)/g

export const Composer = memo(function Composer({
  sessionId,
  running,
  queue,
  disabled,
  needsModel,
  model,
  supportsImages,
  onSend,
  onAbort
}: Props): JSX.Element {
  const [value, setValue] = useState('')
  const [pending, setPending] = useState<PickedFile[]>([])
  const [staging, setStaging] = useState(false)
  const [sending, setSending] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [atMenu, setAtMenu] = useState<AtMenu | null>(null)
  const atSeq = useRef(0)
  const ref = useRef<HTMLTextAreaElement>(null)
  const drafts = useRef(new Map<string, { value: string; pending: PickedFile[] }>())
  const previousSession = useRef(sessionId)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    if (previousSession.current === sessionId) return
    const previous = previousSession.current
    const saved = [...drafts.current.values()]
    // 被替换的旧草稿整条扣掉（含文本），再按新草稿（文本 + 附件）计入预算
    const replaced = drafts.current.get(previous)
    let totalBytes =
      draftBytes({ value, pending }) +
      saved.reduce((n, d) => n + draftBytes(d), 0) -
      (replaced ? draftBytes(replaced) : 0)
    for (const [id, draft] of [...drafts.current.entries()]) {
      if (totalBytes <= MAX_DRAFT_BYTES) break
      if (id === previous || id === sessionId) continue
      drafts.current.delete(id)
      totalBytes -= draftBytes(draft)
    }
    drafts.current.set(previous, { value, pending })
    previousSession.current = sessionId
    // 只把“草稿自动落盘得到的新会话”当作同一输入上下文；
    // 用户若在 request 返回前切到已有会话，必须恢复目标会话自己的草稿并复位发送态。
    if (isDraftId(previous) && sending && store.isDraftSendSession(sessionId)) {
      drafts.current.set(sessionId, { value, pending })
      return
    }
    const next = drafts.current.get(sessionId)
    setValue(next?.value ?? '')
    setPending(next?.pending ?? [])
    setStaging(false)
    setSending(false)
    setDragOver(false)
    setAtMenu(null)
  }, [sessionId])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [value])

  const looksLikeImage = (f: { mime: string; name: string }): boolean =>
    f.mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(f.name)

  const addFiles = (files: PickedFile[]): void => {
    const accepted: PickedFile[] = []
    for (const f of files) {
      if (looksLikeImage(f) && !supportsImages) {
        store.notify('warn', `当前模型（${model || '未选择'}）不支持图片输入，「${f.name}」已跳过`)
        continue
      }
      accepted.push(f)
    }
    if (!accepted.length) return
    setPending((prev) => {
      const room = MAX_PENDING - prev.length
      if (accepted.length > room) {
        store.notify('warn', `一条消息最多带 ${MAX_PENDING} 个附件`)
        return [...prev, ...accepted.slice(0, Math.max(room, 0))]
      }
      return [...prev, ...accepted]
    })
  }

  const pick = async (): Promise<void> => {
    const targetSession = sessionId
    try {
      const picked = await window.metis.pickAttachments()
      if (picked?.length && sessionRef.current === targetSession) addFiles(picked)
    } catch (err) {
      store.notify('error', `添加附件失败：${(err as Error).message}`)
    }
  }

  const ingestFileList = async (list: FileList | File[]): Promise<void> => {
    const files = [...list]
    if (!files.length) return
    const room = MAX_PENDING - pending.length
    if (room <= 0) {
      store.notify('warn', `一条消息最多带 ${MAX_PENDING} 个附件`)
      return
    }
    if (files.length > room) store.notify('warn', `一条消息最多带 ${MAX_PENDING} 个附件，超出部分已跳过`)
    const targetSession = sessionId
    setStaging(true)
    try {
      const picked: PickedFile[] = []
      for (const f of files.slice(0, room)) {
        const name = f.name || 'clipboard.png'
        const image = looksLikeImage({ mime: f.type, name })
        if (image && !supportsImages) {
          store.notify('warn', `当前模型（${model || '未选择'}）不支持图片输入，「${name}」已跳过`)
          continue
        }
        const limit = image ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES
        if (f.size === 0 || f.size > limit) {
          store.notify('warn', f.size === 0 ? `「${name}」是空文件` : `「${name}」超过附件大小上限，已跳过`)
          continue
        }
        const bytes = new Uint8Array(await f.arrayBuffer())
        if (sessionRef.current !== targetSession) return
        picked.push({ name, mime: f.type, bytes })
      }
      addFiles(picked)
    } catch (err) {
      store.notify('error', `读取附件失败：${(err as Error).message}`)
    } finally {
      if (sessionRef.current === targetSession) setStaging(false)
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (!files.length) return
    e.preventDefault()
    void ingestFileList(files)
  }

  /* ---------------- @ 文件引用补全 ---------------- */

  const onValueChange = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    const v = e.target.value
    setValue(v)
    const caret = e.target.selectionStart ?? v.length
    const m = /(?:^|\s)@([\w./\\-]*)$/.exec(v.slice(0, caret))
    if (!m) {
      setAtMenu(null)
      return
    }
    const query = m[1]
    const start = caret - query.length - 1
    setAtMenu((prev) =>
      prev ? { ...prev, query, start, end: caret } : { query, start, end: caret, items: [], active: 0 }
    )
    if (query.trim().length < 1) return // 光敲一个 @ 不搜，等输入内容
    atSeq.current++
    const seq = atSeq.current
    window.setTimeout(() => {
      void store.searchFiles(sessionId, query).then((items) => {
        if (atSeq.current !== seq) return
        setAtMenu((prev) =>
          prev && prev.query === query
            ? { ...prev, items: items.slice(0, 8), active: Math.min(prev.active, Math.max(items.length - 1, 0)) }
            : prev
        )
      })
    }, 120)
  }

  /** 光标是否仍停留在 atMenu 对应的 @token 区间内；点击 / 方向键移动光标后区间可能已失效 */
  const caretInAtToken = (caret: number, end = caret): boolean => {
    if (!atMenu) return false
    // 有选区就不算在 @token 内：拖选 `@foo b` 后 Enter 会按旧区间把选区一起替换掉
    if (caret !== end) return false
    return caret >= atMenu.start && caret <= atMenu.end && /^@[\w./\\-]*$/.test(value.slice(atMenu.start, caret))
  }

  const pickAt = (item: string): void => {
    const el = ref.current
    // 选中前再校验一次（含选区判断）：光标已移出 @token 区间或有选区就关闭菜单，避免在旧位置错插
    if (!atMenu || !el || !caretInAtToken(el.selectionStart, el.selectionEnd)) {
      setAtMenu(null)
      return
    }
    const insert = `@${item} `
    const next = value.slice(0, atMenu.start) + insert + value.slice(atMenu.end)
    setValue(next)
    setAtMenu(null)
    const pos = atMenu.start + insert.length
    requestAnimationFrame(() => {
      const el = ref.current
      if (el) {
        el.focus()
        el.setSelectionRange(pos, pos)
      }
    })
  }

  /** 发送前把 @引用 的文件内联成文本附件（草稿会话 / 读不到的保持原样，只提示一次） */
  const resolveMentions = async (text: string): Promise<PickedFile[]> => {
    if (isDraftId(sessionId) || !text.includes('@')) return []
    const paths = [...new Set([...text.matchAll(MENTION_RE)].map((m) => m[1]))]
    if (!paths.length) return []
    const room = MAX_PENDING - pending.length
    if (room <= 0) return []
    const out: PickedFile[] = []
    for (const p of paths.slice(0, room)) {
      const f = await store.readFile(sessionId, p)
      if (!f) {
        store.notify('warn', `「@${p}」不在工作目录内（或是二进制 / 超过 256KB），已按普通文字发送`)
        continue
      }
      out.push({ name: f.name, mime: 'text/plain', bytes: new TextEncoder().encode(f.text) })
    }
    return out
  }

  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDragOver(false)
    if (e.dataTransfer?.files?.length) void ingestFileList(e.dataTransfer.files)
  }

  const submit = (mode: 'steer' | 'followUp' = 'steer'): void => {
    const text = value.trim()
    if ((!text && !pending.length) || disabled || staging || sending) return
    if (!supportsImages && pending.some((f) => looksLikeImage(f))) {
      store.notify('warn', '当前模型不支持图片输入，请移除图片或切换支持图片的模型')
      return
    }
    const originalValue = value
    const files = pending
    const targetSession = sessionId
    setSending(true)
    void resolveMentions(text)
      .then((extra) => onSend(targetSession, text, [...files, ...extra], mode))
      .then((outcome) => {
        if (!outcome) return
        // store.send 的 finally 在 resolve 前已清空 draftSendSessionId，这里识别不到
        // “草稿自动落盘后的自动切换”；那种切换由上方 sessionId effect 负责恢复草稿与发送态。
        if (sessionRef.current !== outcome.sessionId) return
        if (outcome.ok) {
          drafts.current.delete(targetSession)
          drafts.current.delete(outcome.sessionId)
        }
        setSending(false)
        if (!outcome.ok) return
        setValue((current) => (current === originalValue ? '' : current))
        setPending((current) => (current === files ? [] : current))
      })
      .catch((err) => store.notify('error', `发送失败：${(err as Error).message}`))
      .finally(() => {
        if (sessionRef.current === targetSession) setSending(false)
      })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Alt+↑ 取回 follow-up 队列，放回编辑器而不是丢掉或直接执行。
    if (e.altKey && e.key === 'ArrowUp') {
      e.preventDefault()
      void store.takeQueue().then((texts) => {
        if (!texts.length) return
        setValue((current) => [current.trim(), ...texts].filter(Boolean).join('\n'))
        store.notify('info', `已取回 ${texts.length} 条排队消息`)
      })
      return
    }
    // @ 补全菜单开着时：方向键移动、Enter/Tab 选中、Esc 关闭（此时 Enter 不发送）
    if (atMenu && atMenu.items.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const delta = e.key === 'ArrowDown' ? 1 : -1
        setAtMenu((prev) =>
          prev ? { ...prev, active: (prev.active + delta + prev.items.length) % prev.items.length } : prev
        )
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickAt(atMenu.items[atMenu.active])
        return
      }
    }
    if (e.key === 'Escape') {
      if (atMenu) {
        e.preventDefault()
        setAtMenu(null)
        return
      }
      if (running) {
        e.preventDefault()
        onAbort()
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      // Alt+Enter 把任务放到当前任务结束之后；普通 Enter 仍作为 steering。
      submit(running && e.altKey ? 'followUp' : 'steer')
    }
  }

  return (
    <div
      className={`composer ${dragOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
    >
      {queue.length > 0 && (
        <div className="queue-row">
          <span className="queue-label">排队 {queue.length}</span>
          {queue.map((q, i) => (
            <span className="queue-chip" key={i} title={q}>
              {q.length > 44 ? `${q.slice(0, 44)}…` : q}
            </span>
          ))}
        </div>
      )}

      {pending.length > 0 && (
        <div className="attach-row">
          {pending.map((f, i) => (
            <span className="attach-chip" key={`${f.name}-${i}`} title={`${f.name} · ${formatSize(f.bytes.byteLength)}`}>
              <span className={`attach-icon ${looksLikeImage(f) ? 'img' : 'txt'}`}>
                {looksLikeImage(f) ? (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <rect x="2" y="3" width="12" height="10" rx="1.5" />
                    <circle cx="6" cy="7" r="1.2" fill="currentColor" stroke="none" />
                    <path d="M3 12l3.5-3.5 2.5 2.5 2-2L14 12" strokeLinejoin="round" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <path d="M4 2h5l3 3v9H4z" strokeLinejoin="round" />
                    <path d="M9 2v3h3" />
                  </svg>
                )}
              </span>
              <span className="attach-name">{f.name}</span>
              <span className="attach-size">{formatSize(f.bytes.byteLength)}</span>
              <button
                type="button"
                className="attach-remove"
                title="移除附件"
                onClick={() => setPending((prev) => prev.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      <div className={`composer-box ${running ? 'running' : ''} ${dragOver ? 'drop' : ''}`}>
        <textarea
          ref={ref}
          value={value}
          rows={1}
          placeholder={
            needsModel
              ? '请先在下方选择一个模型'
              : running
                ? '继续补充要求，会追加到当前任务…'
                : '描述你要做的改动，Enter 发送；@ 引用文件，可粘贴或拖入图片'
          }
          onChange={onValueChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onSelect={() => {
            // 点击 / 方向键移动光标后重新校验：光标不在 @token 区间内（或存在选区）就关闭菜单
            const el = ref.current
            if (atMenu && el && !caretInAtToken(el.selectionStart, el.selectionEnd)) setAtMenu(null)
          }}
          onScroll={() => setAtMenu(null)}
          disabled={disabled}
          spellCheck={false}
        />
        {atMenu && atMenu.items.length > 0 && (
          <div className="at-pop">
            {atMenu.items.map((item, i) => {
              const slash = item.lastIndexOf('/')
              const dir = slash >= 0 ? item.slice(0, slash) : ''
              const name = slash >= 0 ? item.slice(slash + 1) : item
              return (
                <button
                  key={item}
                  type="button"
                  className={`at-item ${i === atMenu.active ? 'active' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pickAt(item)}
                  title={item}
                >
                  <span className="at-name">{name}</span>
                  {dir && <span className="at-dir">{dir}/</span>}
                </button>
              )
            })}
          </div>
        )}
        <div className="composer-toolbar">
          <div className="toolbar-left">
            <button
              className="btn-attach"
              type="button"
              title="添加附件（图片或文本文件，也可直接粘贴 / 拖入）"
              onClick={() => void pick()}
              disabled={disabled || staging || sending}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
                <path d="M11.5 4.5 5.9 10.1a1.8 1.8 0 0 0 2.5 2.5l5.4-5.4a3 3 0 0 0-4.3-4.3L4 8.4a4.2 4.2 0 0 0 6 6l4.8-4.9" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <SessionDir />
            <ProjectApproval />
            <SessionModelPicker />
            <SessionThinking />
          </div>
          <div className="composer-actions">
            {running && (
              <button className="btn-stop" type="button" onClick={onAbort} title="停止当前任务（Esc）">
                <span className="stop-square" />
              </button>
            )}
            <button
              className={`btn-send ${running ? 'queue' : ''}`}
              type="button"
              onClick={() => submit('steer')}
              disabled={(!value.trim() && !pending.length) || disabled || staging || sending}
              title={running ? '追加到当前任务' : '发送（Enter）'}
            >
              {staging || sending ? (
                <span className="send-spin" />
              ) : (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </div>

      <div className="composer-meta">
        <span className="composer-hint">
          <kbd>Enter</kbd> 发送 · <kbd>Shift</kbd>+<kbd>Enter</kbd> 换行
          {running ? ' · ' : ''}
          {running ? (
            <>
              <kbd>Enter</kbd> 追加 · <kbd>Alt</kbd>+<kbd>Enter</kbd> 结束后提交 · <kbd>Alt</kbd>+<kbd>↑</kbd> 取回队列 · <kbd>Esc</kbd> 停止
            </>
          ) : null}
        </span>
      </div>
    </div>
  )
})
