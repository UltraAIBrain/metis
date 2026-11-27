import { memo, useEffect, useRef, useState } from 'react'
import type { ProjectApprovalMode } from '@shared/types'
import { isDraftId, store, useSlice } from '../store'

type ApprovalState =
  | { hasDir: false }
  | {
      hasDir: true
      cwd: string
      mode: ProjectApprovalMode
      hasResources: boolean
      /** 是否显式保存过模式：没有保存过时，项目级资源要等首次运行确认后才加载 */
      confirmed: boolean
    }

interface Option {
  mode: ProjectApprovalMode
  label: string
  hint: string
  icon: JSX.Element
}

const OPTIONS: Option[] = [
  {
    mode: 'manual',
    label: '手动审批',
    hint: '重要操作由你确认',
    icon: (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4">
        <path d="M7 9V4.6a1.1 1.1 0 012.2 0v4" strokeLinecap="round" />
        <path d="M9.2 8.6V3.9a1.1 1.1 0 012.2 0v4.7" strokeLinecap="round" />
        <path d="M11.4 8.6V4.8a1.1 1.1 0 012.2 0v6.4" strokeLinecap="round" />
        <path d="M13.6 9.4a1.1 1.1 0 012.2 0v4.2c0 2.8-1.8 4.6-4.6 4.6h-1.7c-1.6 0-2.6-.7-3.5-1.8L3.6 13a1.2 1.2 0 011.9-1.5L7 13" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  },
  {
    mode: 'auto',
    label: '自动审批',
    hint: '可判定的操作直接执行，红线仍确认',
    icon: (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4">
        <rect x="2.6" y="3.4" width="14.8" height="12" rx="2.4" />
        <circle cx="7.2" cy="8.6" r="1" fill="currentColor" stroke="none" />
        <circle cx="12.8" cy="8.6" r="1" fill="currentColor" stroke="none" />
        <path d="M6.9 11.4c.8 1.1 1.9 1.6 3.1 1.6s2.3-.5 3.1-1.6" strokeLinecap="round" />
      </svg>
    )
  },
  {
    mode: 'full',
    label: '完全访问',
    hint: '不经审批，直接在本机运行',
    icon: (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4">
        <path d="M10 2.4l6 2.4v5c0 3.6-2.6 6.4-6 7.5-3.4-1.1-6-3.9-6-7.5V4.8z" strokeLinejoin="round" />
        <path d="M10 8.2v3.2" strokeLinecap="round" />
        <circle cx="10" cy="13.5" r=".9" fill="currentColor" stroke="none" />
      </svg>
    )
  }
]

const MODE_LABEL: Record<ProjectApprovalMode, string> = {
  manual: '手动审批',
  auto: '自动审批',
  full: '完全访问'
}

/**
 * 项目审批模式 chip：放在会话输入区工具条（目录旁）。
 * 每个项目各自保存一档（手动审批 / 自动审批 / 完全访问），互不影响；
 * 没有保存过时默认完全访问；含项目级资源的项目在首次运行时确认一次，确认即保存模式。
 */
export const ProjectApproval = memo(function ProjectApproval(): JSX.Element {
  const session = useSlice((s) => s.session)
  const approvalRevision = useSlice((s) => s.approvalRevision)
  const [state, setState] = useState<ApprovalState | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)
  /** 请求序号：切换会话后迟到的回复不能贴到新会话的 chip 上 */
  const seq = useRef(0)

  const reload = (): void => {
    const mine = ++seq.current
    // 从快照取当前会话：choose() 里 `.then(reload)` 拿的是点击那一刻的闭包，
    // 闭包里的 session 可能已经切走，旧项目的模式就会贴到新会话的 chip 上
    const id = store.getSnapshot().session?.id
    if (!id || isDraftId(id)) {
      setState(null)
      return
    }
    void store
      .approvalState(id)
      .then((next) => {
        if (seq.current === mine) setState(next)
      })
      .catch(() => {
        if (seq.current === mine) setState(null)
      })
  }

  // 切换会话先清掉上一个项目的状态，避免旧模式在新会话上闪现
  useEffect(() => {
    setState(null)
  }, [session?.id])

  useEffect(reload, [session?.id, session?.cwd, approvalRevision])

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

  const mode = state.mode
  // 含项目级资源却没确认过的项目：资源此刻并没有加载，默认的「完全访问」不能当成现状展示
  const pending = state.hasResources && !state.confirmed
  const label = pending ? '待确认' : MODE_LABEL[mode]
  const cls = `trust-chip ${!pending && mode === 'full' ? 'full' : 'on'}`
  const title = pending
    ? `本项目含 AGENTS.md / .metis 资源，首次运行时会询问是否加载\n${state.cwd}\n点击选择审批模式（选择后视为已确认）`
    : `项目审批模式：${label}\n${state.cwd}\n点击切换（每个项目独立保存）`

  const choose = (next: ProjectApprovalMode): void => {
    setOpen(false)
    setBusy(true)
    void store
      .setProjectApproval(session.id, next)
      .then(reload)
      .finally(() => setBusy(false))
  }

  return (
    <span className="trust-wrap" ref={rootRef}>
      <button
        className={cls}
        type="button"
        disabled={busy}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        {pending || mode === 'full' ? (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
            <path d="M8 1.8l5 2v4.4c0 3-2.2 5.3-5 6.2-2.8-.9-5-3.2-5-6.2V3.8z" strokeLinejoin="round" />
            <path d="M8 5.4v3" strokeLinecap="round" />
          </svg>
        ) : mode === 'auto' ? (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
            <path d="M8 1.8l5 2v4.4c0 3-2.2 5.3-5 6.2-2.8-.9-5-3.2-5-6.2V3.8z" strokeLinejoin="round" />
            <path d="M5.6 8.2l1.7 1.7 3.1-3.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
            <path d="M8 1.8l5 2v4.4c0 3-2.2 5.3-5 6.2-2.8-.9-5-3.2-5-6.2V3.8z" strokeLinejoin="round" />
            {mode === 'manual' && <path d="M5.8 8.2l1.7 1.7 3-3.2" strokeLinecap="round" strokeLinejoin="round" />}
          </svg>
        )}
        <span className="trust-label">{label}</span>
      </button>
      {open && (
        <div className="trust-card">
          <div className="trust-card-head">
            <span>如何批准 Agent 的操作？</span>
            {state.hasResources && (
              <span className="trust-card-note">
                {state.confirmed ? '本项目含 AGENTS.md / .metis 资源' : '选择任一模式即确认加载本项目的 AGENTS.md / .metis 资源'}
              </span>
            )}
          </div>
          {OPTIONS.map((option) => (
            <button
              key={option.mode}
              type="button"
              className={`trust-option ${mode === option.mode ? 'active' : ''} ${option.mode === 'full' ? 'warn' : ''}`}
              onClick={() => choose(option.mode)}
            >
              <span className="trust-option-icon">{option.icon}</span>
              <span className="trust-option-text">
                <span className="trust-option-label">{option.label}</span>
                <span className="trust-option-hint">{option.hint}</span>
              </span>
              {mode === option.mode && (
                <svg className="trust-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M3.2 8.4l3 3 6.6-7" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </span>
  )
})
