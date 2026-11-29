import { useEffect, useMemo, useState } from 'react'
import type { RefObject } from 'react'
import type { Message } from '@shared/types'

interface Props {
  messages: Message[]
  /** 消息滚动容器；导航轨本身固定在容器右侧，不随内容滚动 */
  scrollRef: RefObject<HTMLDivElement>
}

interface NavItem {
  id: string
  title: string
  preview: string
  width: number
}

interface HoverState {
  id: string
  top: number
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 导航轨高亮测量的节流间隔：流式期间 scroll / ResizeObserver 触发极频，逐帧测量太贵 */
const NAV_THROTTLE_MS = 250

function clip(text: string, max: number): string {
  const value = flatten(text)
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function buildItems(messages: Message[]): NavItem[] {
  const items: NavItem[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.role !== 'user') continue

    let preview = ''
    let toolCount = 0
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j]
      if (next.role === 'user') break
      if (next.role === 'tool') {
        toolCount++
        continue
      }
      const text = next.blocks
        .filter((block) => block.type === 'text')
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join(' ')
      if (text.trim()) preview = text
    }

    const rawTitle = message.text.trim() || message.attachments?.map((a) => a.name).join(' ') || '附件消息'
    const title = clip(rawTitle, 36)
    const body = preview || (toolCount ? `执行了 ${toolCount} 个工具，等待最终回复…` : '等待回复…')
    items.push({
      id: message.id,
      title,
      preview: clip(body, 220),
      // 长度只影响视觉权重，用于形成截图中的长短横线节奏。
      width: Math.round(7 + Math.sqrt(Math.min(800, Math.max(1, rawTitle.length))) * 0.55)
    })
  }
  return items
}

export function MessageNavigator({ messages, scrollRef }: Props): JSX.Element | null {
  const items = useMemo(() => buildItems(messages), [messages])
  const [active, setActive] = useState<string | null>(null)
  const [hover, setHover] = useState<HoverState | null>(null)

  useEffect(() => {
    setHover(null)
    const root = scrollRef.current
    if (!root || items.length < 2) {
      setActive(null)
      return
    }

    let frame = 0
    let timer = 0
    let last = 0
    const measure = (): void => {
      frame = 0
      last = Date.now()
      const threshold = root.getBoundingClientRect().top + Math.min(120, root.clientHeight * 0.28)
      let current = items[0]?.id ?? null
      for (const item of items) {
        const anchor = root.querySelector<HTMLElement>(`[data-message-id="${item.id}"]`)
        if (!anchor) continue
        if (anchor.getBoundingClientRect().top <= threshold) current = item.id
        else break
      }
      setActive(current)
    }
    // rAF 合帧 + 节流结合：窗口内只测一次，最后一次触发用定时器兜底，停住后的位置也不丢
    const update = (): void => {
      if (frame || timer) return
      const wait = Math.max(0, NAV_THROTTLE_MS - (Date.now() - last))
      if (wait === 0) {
        frame = requestAnimationFrame(measure)
      } else {
        timer = window.setTimeout(() => {
          timer = 0
          frame = requestAnimationFrame(measure)
        }, wait)
      }
    }

    update()
    root.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    const inner = root.querySelector('.messages-inner')
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    if (inner) observer?.observe(inner)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      if (timer) clearTimeout(timer)
      root.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [items, scrollRef])

  if (items.length < 2) return null

  const openPreview = (element: HTMLElement, id: string): void => {
    const shell = element.closest('.messages-shell') as HTMLElement | null
    if (!shell) return
    const marker = element.getBoundingClientRect()
    const box = shell.getBoundingClientRect()
    const rawTop = marker.top - box.top + marker.height / 2
    setHover({ id, top: Math.max(84, Math.min(box.height - 84, rawTop)) })
  }

  const jumpTo = (id: string): void => {
    const root = scrollRef.current
    if (!root) return
    const anchor = root.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
    if (!anchor) return
    const top = root.scrollTop + anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - 16
    setHover(null)
    setActive(id)
    root.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }

  const hovered = hover ? items.find((item) => item.id === hover.id) : null

  return (
    <>
      <nav className="msg-nav" aria-label="消息导航">
        {items.map((item, index) => (
          <button
            key={item.id}
            className={`msg-nav-hit ${active === item.id ? 'active' : ''}`}
            type="button"
            aria-label={`跳转到消息 ${index + 1}：${item.title}`}
            aria-current={active === item.id ? 'true' : undefined}
            onClick={() => jumpTo(item.id)}
            onMouseEnter={(event) => openPreview(event.currentTarget, item.id)}
            onMouseLeave={() => setHover(null)}
            onFocus={(event) => openPreview(event.currentTarget, item.id)}
            onBlur={() => setHover(null)}
          >
            <span className="msg-nav-bar" style={{ width: item.width }} />
          </button>
        ))}
      </nav>
      {hover && hovered ? (
        <div className="msg-nav-popover" role="tooltip" style={{ top: hover.top }}>
          <div className="msg-nav-popover-title">{hovered.title}</div>
          <div className="msg-nav-popover-text">{hovered.preview}</div>
        </div>
      ) : null}
    </>
  )
}
