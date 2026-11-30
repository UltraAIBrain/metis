import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { PickedFile } from '@shared/types'
import {
  isDraftId,
  isRunning,
  modelSupportsImagesOf,
  sessionModelOf,
  store,
  useSlice
} from './store'
import { Sidebar } from './components/Sidebar'
import { MessageList } from './components/MessageList'
import { Composer } from './components/Composer'
import { StatusBar } from './components/StatusBar'
import { SettingsDialog } from './components/SettingsDialog'
import { Toasts } from './components/Toasts'
import { StartScreen } from './components/StartScreen'
import { SidePanel } from './components/SidePanel'
import { AskDialog } from './components/AskDialog'
import { McpElicitDialog } from './components/McpElicitDialog'

/** 面板宽度上下限；聊天区保底宽度：窗口变窄时面板必须让位，
    否则中列 minmax(0,1fr) 被压成 0、拖拽手柄落到视口外 */
const PANEL_MIN_W = 220
const PANEL_MAX_W = 900
const CHAT_MIN_W = 380

/** 面板在当前窗口下的可达上限（不低于下限） */
function panelCap(sidebar: number): number {
  return Math.max(PANEL_MIN_W, Math.min(PANEL_MAX_W, window.innerWidth - sidebar - CHAT_MIN_W))
}

function Splash({ text }: { text: string }): JSX.Element {
  return (
    <div className="splash">
      <div className="splash-mark">M</div>
      <div className="splash-text">{text}</div>
    </div>
  )
}

export function App(): JSX.Element {
  const ready = useSlice((s) => s.ready)
  const fatal = useSlice((s) => s.fatal)
  const session = useSlice((s) => s.session)
  const config = useSlice((s) => s.config)
  const runningIds = useSlice((s) => s.runningIds)
  const modelCache = useSlice((s) => s.modelCache)
  /** 面板归属当前会话：切到别的会话就显示那个会话自己的开/关状态 */
  const panelOpen = useSlice((s) => (s.session?.id ? Boolean(s.panelOpenBySession[s.session.id]) : false))
  const panelFull = useSlice((s) => s.panelFull)
  const notices = useSlice((s) => s.notices)
  const settingsOpen = useSlice((s) => s.settingsOpen)
  const sessionId = session?.id
  const queue = useSlice((s) => (sessionId ? s.queue[sessionId] ?? EMPTY_QUEUE : EMPTY_QUEUE))

  /** 侧栏宽度（180–480px），记忆在 localStorage */
  const [sidebarW, setSidebarW] = useState<number>(() => {
    const saved = Number(localStorage.getItem('metis.sidebarWidth'))
    return Number.isFinite(saved) && saved >= 180 && saved <= 480 ? saved : 264
  })
  /** 侧栏是否收起（记忆在 localStorage）；收起后由顶栏左端的按钮恢复 */
  const [sidebarHidden, setSidebarHidden] = useState<boolean>(() => localStorage.getItem('metis.sidebarHidden') === '1')
  /** 面板宽度（220–900px）；null = 未拖过，用 CSS 默认（420px，含媒体查询） */
  const [panelW, setPanelW] = useState<number | null>(() => {
    const saved = Number(localStorage.getItem('metis.panelWidth'))
    return Number.isFinite(saved) && saved >= PANEL_MIN_W && saved <= PANEL_MAX_W ? saved : null
  })
  const appRef = useRef<HTMLDivElement>(null)
  /** 拖拽中的实时宽度：apply 直接写 CSS 变量，但运行中会话的消息事件会触发重渲染——
      渲染若回读 state 会把分割线拉回旧位置（跳回再被鼠标拉走）。ref 始终是最新值。 */
  const dragLive = useRef<{ sidebar?: number; panel?: number }>({})
  /** 拖拽进行中：窗口 resize 的自动收窄不能插进来，否则手柄会从鼠标下跳走 */
  const dragging = useRef(false)
  /** 拖拽回调被 useCallback 记忆，读不到最新 state，用 ref 同步侧栏/面板宽度 */
  const sidebarWRef = useRef(sidebarW)
  const panelWRef = useRef(panelW)
  sidebarWRef.current = sidebarW
  panelWRef.current = panelW
  /** 收起侧栏后它不再占列，面板上限要按「侧栏宽 0」算，否则会白白少给面板空间 */
  const sidebarHiddenRef = useRef(sidebarHidden)
  sidebarHiddenRef.current = sidebarHidden
  const effectiveSidebarW = (): number => (sidebarHiddenRef.current ? 0 : sidebarWRef.current)
  const toggleSidebar = useCallback((): void => {
    setSidebarHidden((prev) => {
      const next = !prev
      localStorage.setItem('metis.sidebarHidden', next ? '1' : '0')
      return next
    })
  }, [])
  /** 面板此刻是否真的占着第三列：收起 / 完整视图时不占位，不必为聊天区让宽 */
  const panelVisible = Boolean(session && panelOpen && !panelFull)
  const panelVisibleRef = useRef(panelVisible)
  panelVisibleRef.current = panelVisible

  /**
   * 拖拽分割线：拖动过程直接改 CSS 变量（零重渲染），松手才落状态与 localStorage。
   * 拖拽期间盖一层全屏透明屏障：光标经过面板里的 <webview>（浏览器）时事件会被原生层
   * 吞掉（mousemove 冻结、mouseup 丢失 → 拖拽"粘住"），屏障保证事件全程走 HTML 层；
   * 窗口失焦（Alt+Tab、鼠标拖出窗外松手）按最后宽度提交，杜绝拖拽卡死。
   */
  const startDrag =
    (opts: {
      cssVar: string
      storageKey: string
      min: number
      max: number
      fromLeft: boolean
      fallback: number
      /** 动态上限：窗口变窄/另一列变宽时要实时收敛，避免把聊天区压成 0 */
      cap?: () => number
    }) =>
    (e: React.MouseEvent): void => {
      e.preventDefault()
      const { cssVar, storageKey, min, max, fromLeft, fallback, cap } = opts
      const limit = (): number => {
        const dynamic = cap ? cap() : max
        return Math.max(min, Math.min(max, Number.isFinite(dynamic) ? dynamic : max))
      }
      const clamp = (px: number): number => Math.min(limit(), Math.max(min, px))
      const startX = e.clientX
      /* 侧栏：起点宽 = 鼠标 x（分割线在窗口左缘起算）；面板：起点宽 = 当前面板实测宽。
         拖动中的宽度 = 起点宽 + (startX - 当前 x)，向左拖加宽、向右拖收窄 */
      const panelEl = document.querySelector('.side-panel') as HTMLElement | null
      const startW = fromLeft ? startX : panelEl ? panelEl.getBoundingClientRect().width : fallback
      let last = clamp(startW)
      const apply = (px: number): void => {
        last = px
        if (cssVar === '--sidebar-w') dragLive.current.sidebar = px
        else dragLive.current.panel = px
        appRef.current?.style.setProperty(cssVar, `${px}px`)
      }

      dragging.current = true
      const shield = document.createElement('div')
      shield.className = 'pane-drag-shield'
      document.body.appendChild(shield)
      document.body.classList.add('pane-resizing')

      const finish = (raw: number): void => {
        dragging.current = false
        shield.remove()
        document.body.classList.remove('pane-resizing')
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        window.removeEventListener('blur', onBlur)
        const w = clamp(raw)
        apply(w)
        localStorage.setItem(storageKey, String(w))
        if (cssVar === '--sidebar-w') setSidebarW(w)
        else setPanelW(w)
      }
      const widthAt = (ev: MouseEvent): number => (fromLeft ? ev.clientX : startW + startX - ev.clientX)
      const onMove = (ev: MouseEvent): void => apply(clamp(widthAt(ev)))
      const onUp = (ev: MouseEvent): void => finish(widthAt(ev))
      const onBlur = (): void => finish(last)
      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
      window.addEventListener('blur', onBlur)
    }

  const startSidebarDrag = useCallback(
    startDrag({ cssVar: '--sidebar-w', storageKey: 'metis.sidebarWidth', min: 180, max: 480, fromLeft: true, fallback: 264 }),
    []
  )
  const startPanelDrag = useCallback(
    startDrag({
      cssVar: '--panel-w',
      storageKey: 'metis.panelWidth',
      min: PANEL_MIN_W,
      max: PANEL_MAX_W,
      fromLeft: false,
      fallback: 420,
      // 上限跟着窗口走：保证聊天区至少 CHAT_MIN_W 宽、面板手柄始终留在视口内
      cap: () => panelCap(effectiveSidebarW())
    }),
    []
  )

  /** 窗口变窄：已保存 / 正在使用的面板宽超出可达上限时同步收窄（CSS 变量 + state），拖拽中跳过 */
  useEffect(() => {
    const onResize = (): void => {
      if (dragging.current || !panelVisibleRef.current) return
      const current =
        dragLive.current.panel ??
        panelWRef.current ??
        // 未拖过时按 CSS 默认值实测（420 / 媒体查询 360、320）是否已超过上限
        document.querySelector('.side-panel')?.getBoundingClientRect().width ??
        null
      if (current == null) return
      const measured = Math.floor(current)
      const next = Math.max(PANEL_MIN_W, Math.min(measured, panelCap(effectiveSidebarW())))
      // 没超上限（含实测的亚像素取整）就不动，避免每次 resize 都写一遍 localStorage
      if (next >= measured) return
      // 先写 ref：渲染优先读实时值，只改 state 会被旧的 ref 覆盖回去
      dragLive.current.panel = next
      appRef.current?.style.setProperty('--panel-w', `${next}px`)
      localStorage.setItem('metis.panelWidth', String(next))
      setPanelW(next)
    }
    window.addEventListener('resize', onResize)
    // 面板每次打开也收敛一次：收起期间窗口可能已经变窄
    onResize()
    return () => window.removeEventListener('resize', onResize)
  }, [panelVisible, sidebarHidden])

  useEffect(() => {
    void store.init()
  }, [])

  const running = isRunning({ runningIds, session })
  const model = sessionModelOf({ session, config })
  const draft = isDraftId(session?.id)
  const onFork = useCallback((id: string) => void store.fork(id), [])
  const onSwitch = useCallback((id: string, dir: -1 | 1) => void store.switchBranch(id, dir), [])
  const onLabel = useCallback((id: string, label?: string) => void store.setLabel(id, label), [])
  const onSend = useCallback(
    (sessionId: string, text: string, files: PickedFile[], mode?: 'steer' | 'followUp') =>
      store.send(sessionId, text, files, mode),
    []
  )
  const onAbort = useCallback(() => void store.abort(), [])
  const onRetry = useCallback(() => void store.retryStep(), [])
  const openSettings = useCallback(() => store.openSettings(), [])
  const closeSettings = useCallback(() => store.closeSettings(), [])
  const togglePanel = useCallback(() => store.togglePanel(), [])
  const togglePanelFull = useCallback(() => store.togglePanelFull(), [])

  if (!ready) return <Splash text="正在启动…" />
  if (fatal) return <Splash text={fatal} />

  return (
    <div
      ref={appRef}
      className={`app ${sidebarHidden ? 'sidebar-hidden' : ''} ${session && panelOpen ? 'with-panel' : ''} ${
        session && panelOpen && panelFull ? 'full-panel' : ''
      }`}
      style={
        {
          // 拖拽中优先读 ref（实时值）：重渲染回读 state 会把分割线拉回拖拽前的位置
          '--sidebar-w': `${dragLive.current.sidebar ?? sidebarW}px`,
          ...(panelW != null || dragLive.current.panel != null
            ? { '--panel-w': `${dragLive.current.panel ?? panelW}px` }
            : {})
        } as CSSProperties
      }
    >
      {/* 分割线：会话侧栏右缘（一直可用）；面板左缘（面板开着且非完整视图时） */}
      <div className="pane-split pane-split-sidebar" onMouseDown={startSidebarDrag} title="拖拽调整侧栏宽度" />
      {session && panelOpen && !panelFull && (
        <div className="pane-split pane-split-panel" onMouseDown={startPanelDrag} title="拖拽调整面板宽度" />
      )}
      <Sidebar onCollapse={toggleSidebar} />

      <section className="main">
        <header className="topbar">
          {/* 侧栏收起后，这里是唯一的恢复入口（侧栏里的收起按钮随之不可见） */}
          {sidebarHidden && (
            <button
              className="pane-ghost-btn as-icon"
              type="button"
              onClick={toggleSidebar}
              title="显示侧栏"
              aria-label="显示侧栏"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                <rect x="2" y="3" width="12" height="10" rx="1.2" />
                <path d="M6 3v10" />
              </svg>
            </button>
          )}
          <div className="topbar-title" title={session?.cwd}>
            {session ? session.title || '未命名会话' : '没有打开的项目'}
          </div>
          <div className="topbar-right">
            {running && (
              <span className="pill running">
                <span className="pill-dot" />
                运行中
              </span>
            )}
            {session && (
              <button
                className={`pane-ghost-btn as-icon ${panelOpen ? 'on' : ''}`}
                type="button"
                onClick={togglePanel}
                title="功能面板"
                aria-label="功能面板"
                aria-pressed={panelOpen}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                  <rect x="2" y="3" width="12" height="10" rx="1.2" />
                  <path d="M10.5 3v10" />
                </svg>
              </button>
            )}
            <button className="pane-ghost-btn as-icon" type="button" onClick={openSettings} title="设置 (Ctrl+,)" aria-label="设置">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                <path d="M2.5 5.5h11M2.5 10.5h11" strokeLinecap="round" />
                <circle cx="10.2" cy="5.5" r="1.9" fill="var(--bg)" />
                <circle cx="5.8" cy="10.5" r="1.9" fill="var(--bg)" />
              </svg>
            </button>
          </div>
        </header>

        {session ? (
          <>
            <MessageList
              session={session}
              running={running}
              onFork={onFork}
              onSwitch={onSwitch}
              onLabel={onLabel}
              onRetry={onRetry}
              draft={draft}
            />

            <Composer
              sessionId={session.id}
              running={running}
              queue={queue}
              disabled={!model}
              needsModel={!model}
              model={model}
              supportsImages={modelSupportsImagesOf({ config, session, modelCache })}
              onSend={onSend}
              onAbort={onAbort}
            />
          </>
        ) : (
          <StartScreen />
        )}
      </section>

      {session && panelOpen && (
        <SidePanel
          session={session}
          full={panelFull}
          onToggleFull={togglePanelFull}
          sidebarHidden={sidebarHidden}
          onShowSidebar={toggleSidebar}
        />
      )}

      <StatusBar />
      <Toasts notices={notices} />
      <AskDialog />
      <McpElicitDialog />

      {settingsOpen && <SettingsDialog config={config} onClose={closeSettings} />}
    </div>
  )
}

const EMPTY_QUEUE: string[] = []
