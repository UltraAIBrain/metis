import { memo, useEffect, useRef, useState } from 'react'
import { isDraftId, store, useSlice } from '../store'

type TrustState =
  | { hasDir: false }
  | { hasDir: true; cwd: string; explicit: boolean | undefined; effective: boolean }

/**
 * 项目信任 chip：放在会话工具条（目录旁）。
 * 项目级 AGENTS.md / .metis 资源影响模型行为，信任与否是**这个项目**的属性，
 * 放在会话工具条比埋在设置 → 运行 里更符合操作直觉。
 * 点击展开菜单：信任 / 取消信任 / 清除决定（回落全局策略）。
 */
export const SessionTrust = memo(function SessionTrust(): JSX.Element {
  const session = useSlice((s) => s.session)
  const [state, setState] = useState<TrustState | null>(null)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)

  const reload = (): void => {
    const id = session?.id
    if (!id || isDraftId(id)) {
      setState(null)
      return
    }
    void store
      .trustState(id)
      .then(setState)
      .catch(() => setState(null))
  }

  useEffect(reload, [session?.id, session?.cwd])

  // 点外面收起菜单
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  if (!session || !state || !state.hasDir) return <></>

  const decided = state.explicit !== undefined
  // 显式决定优先显示；未决定时按全局策略显示生效值（弱化样式表示"尚未决定"）
  const trusted = decided ? state.explicit : state.effective
  const label = decided ? (trusted ? '已信任' : '不信任') : `未决定（${state.effective ? '当前按信任' : '当前按不信任'}）`
  const cls = decided ? (trusted ? 'trust-chip on' : 'trust-chip off') : 'trust-chip'

  const decide = (value: boolean | undefined): void => {
    setOpen(false)
    if (value === undefined) {
      void store.clearProjectTrust(session.id).then(reload)
      return
    }
    void store.setProjectTrust(value).then(reload)
  }

  return (
    <span className="trust-wrap" ref={rootRef}>
      <button
        className={cls}
        type="button"
        title={`项目资源信任：${label}\n${state.cwd}\n点击管理（AGENTS.md / .metis 资源是否加载）`}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
          <path d="M8 1.8l5 2v4.4c0 3-2.2 5.3-5 6.2-2.8-.9-5-3.2-5-6.2V3.8z" strokeLinejoin="round" />
          {trusted && <path d="M5.8 8.2l1.7 1.7 3-3.2" strokeLinecap="round" strokeLinejoin="round" />}
          {!trusted && decided && (
            <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" strokeLinecap="round" />
          )}
        </svg>
        <span className="trust-label">{label}</span>
      </button>
      {open && (
        <div className="trust-menu">
          <button type="button" onClick={() => decide(true)}>
            信任当前项目
            <span className="trust-menu-hint">加载 AGENTS.md / .metis 资源</span>
          </button>
          <button type="button" onClick={() => decide(false)}>
            不信任
            <span className="trust-menu-hint">只加载用户级资源</span>
          </button>
          {decided && (
            <button type="button" onClick={() => decide(undefined)}>
              清除决定
              <span className="trust-menu-hint">回落全局策略（设置 → 运行）</span>
            </button>
          )}
        </div>
      )}
    </span>
  )
})
