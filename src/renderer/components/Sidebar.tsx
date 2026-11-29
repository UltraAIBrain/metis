import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { ProjectInfo, SessionSummary } from '@shared/types'
import { store, useSlice } from '../store'
import { baseName, timeAgo } from '../util'

type MenuState =
  | { kind: 'session'; id: string; x: number; y: number }
  | { kind: 'project'; id: string; x: number; y: number }

function confirmDelete(item: SessionSummary): void {
  const title = item.title || '未命名会话'
  if (window.confirm(`确定永久删除会话「${title}」吗？此操作无法撤销。`)) void store.deleteSession(item.id)
}

function confirmDeleteProject(project: ProjectInfo, count: number): void {
  if (count > 0) {
    store.notify('warn', '项目下还有会话，请先删除会话再删除项目')
    return
  }
  if (window.confirm(`确定删除空项目「${project.name}」吗？项目目录不会被删除。`)) void store.deleteProject(project.id)
}

function cwdKey(cwd: string): string {
  return cwd.replace(/\\/g, '/').replace(/\/+$/, '')
}

function Chevron({ open }: { open: boolean }): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      className={`project-chevron-icon ${open ? 'open' : ''}`}
    >
      <path d="M5.5 3.5 10 8l-4.5 4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function FolderIcon(): JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" className="project-folder">
      <path d="M1.8 4.2h4l1.3 1.5h7.1v6.5H1.8z" strokeLinejoin="round" />
      <path d="M1.8 5.7h12.4" />
    </svg>
  )
}

function SessionRow({
  item,
  active,
  running,
  editing,
  draft,
  nested,
  onDraft,
  onSelect,
  onContextMenu,
  onCommit,
  onCancel,
  onDelete
}: {
  item: SessionSummary
  active: boolean
  running: boolean
  editing: boolean
  draft: string
  nested: boolean
  onDraft: (v: string) => void
  onSelect: () => void
  onContextMenu: (e: ReactMouseEvent) => void
  onCommit: () => void
  onCancel: () => void
  onDelete: () => void
}): JSX.Element {
  return (
    <div
      className={`session-row ${nested ? 'nested' : ''} ${active ? 'active' : ''}`}
      onClick={editing ? undefined : onSelect}
      onContextMenu={onContextMenu}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !editing) onSelect()
      }}
    >
      {editing ? (
        <input
          className="session-rename"
          value={draft}
          autoFocus
          onChange={(e) => onDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={onCommit}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') onCommit()
            if (e.key === 'Escape') onCancel()
          }}
        />
      ) : (
        <div className="session-title">
          {item.pinned && (
            <svg className="pin-mark" width="9" height="9" viewBox="0 0 16 16" fill="currentColor">
              <path d="M9.5 1.5 8 3l.7.7-3.2 3.2-1.6-.3-1 1 2.7 2.7 2.7 2.7 1-1-.3-1.6 3.2-3.2.7.7 1.5-1.5z" />
            </svg>
          )}
          {item.title || '未命名会话'}
          {running && <span className="dot-running" title="运行中" />}
        </div>
      )}
      <div className="session-meta">
        {!nested && (
          <span className={`session-dir ${item.cwd ? '' : 'auto'}`} title={item.cwd || '首次运行时自动创建'}>
            {item.cwd ? baseName(item.cwd) : '自动目录'}
          </span>
        )}
        <span className="session-time">{timeAgo(item.updatedAt)}</span>
        <span className="session-count">{item.messageCount} 条</span>
      </div>
      {!editing && (
        <button
          className="session-del"
          type="button"
          title="删除会话"
          aria-label={`删除会话 ${item.title || '未命名会话'}`}
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
        >
          ×
        </button>
      )}
    </div>
  )
}

interface ProjectGroup {
  project?: ProjectInfo
  key: string
  sessions: SessionSummary[]
  updatedAt: number
}

export const Sidebar = memo(function Sidebar({ onCollapse }: { onCollapse: () => void }): JSX.Element {
  const sessions = useSlice((s) => s.sessions)
  const projects = useSlice((s) => s.projects)
  const current = useSlice((s) => s.session)
  const activeId = current?.id
  const activeProjectId = current?.projectId
  const runningIds = useSlice((s) => s.runningIds)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [projectEditingId, setProjectEditingId] = useState<string | null>(null)
  const [projectDraft, setProjectDraft] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)

  const groups = useMemo<ProjectGroup[]>(() => {
    const known = new Map<string, ProjectGroup>()
    for (const project of projects) {
      known.set(project.id, { project, key: project.id, sessions: [], updatedAt: project.updatedAt })
    }
    const byCwd = new Map(projects.map((project) => [cwdKey(project.cwd), project.id]))
    const unfiled: SessionSummary[] = []

    for (const session of sessions) {
      const projectId = session.projectId ?? (session.cwd ? byCwd.get(cwdKey(session.cwd)) : undefined)
      const group = projectId ? known.get(projectId) : undefined
      if (!group) {
        unfiled.push(session)
        continue
      }
      group.sessions.push(session)
      group.updatedAt = Math.max(group.updatedAt, session.updatedAt)
    }

    const list = [...known.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    if (unfiled.length) {
      list.push({
        key: '__unfiled',
        sessions: unfiled,
        updatedAt: Math.max(...unfiled.map((session) => session.updatedAt))
      })
    }
    return list
  }, [projects, sessions])

  // 菜单：点空白、按 Esc、滚动都关掉
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(null)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const openMenu = (e: ReactMouseEvent, kind: MenuState['kind'], id: string): void => {
    e.preventDefault()
    e.stopPropagation()
    // 贴着窗口边缘时往回收，别让菜单被裁掉
    const x = Math.min(e.clientX, window.innerWidth - 176)
    const y = Math.min(e.clientY, window.innerHeight - 198)
    setMenu({ kind, id, x, y } as MenuState)
  }

  const startRename = (item: SessionSummary): void => {
    setMenu(null)
    setDraft(item.title || '')
    setEditingId(item.id)
  }

  const commitRename = (): void => {
    const id = editingId
    const title = draft.trim()
    setEditingId(null)
    if (!id || !title) return
    const currentSession = sessions.find((s) => s.id === id)
    if (currentSession && currentSession.title === title) return
    void store.renameSession(id, title)
  }

  const startProjectRename = (project: ProjectInfo): void => {
    setMenu(null)
    setProjectDraft(project.name)
    setProjectEditingId(project.id)
  }

  const commitProjectRename = (): void => {
    const id = projectEditingId
    const name = projectDraft.trim()
    setProjectEditingId(null)
    if (!id || !name) return
    const project = projects.find((item) => item.id === id)
    if (project && project.name === name) return
    void store.renameProject(id, name)
  }

  const menuSession = menu?.kind === 'session' ? sessions.find((s) => s.id === menu.id) : undefined
  const menuProject = menu?.kind === 'project' ? projects.find((p) => p.id === menu.id) : undefined

  return (
    <aside className="sidebar">
      <div className="brand">
        <span className="brand-mark">M</span>
        <span className="brand-text">Metis</span>
        {/* 收起侧栏：图标与顶栏的面板开关同一家族（圆角矩形 + 分隔线） */}
        <button className="brand-toggle" type="button" title="收起侧栏" aria-label="收起侧栏" onClick={onCollapse}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <rect x="2" y="3" width="12" height="10" rx="1.2" />
            <path d="M10 3v10" />
          </svg>
        </button>
      </div>

      <div className="project-head">
        <span className="project-head-title">项目</span>
        <span className="project-head-count">{projects.length}</span>
        <button
          className="project-head-add"
          type="button"
          title="新建项目（选择目录）"
          aria-label="新建项目"
          onClick={() => void store.createProject()}
        >
          ＋
        </button>
      </div>

      <div className="session-list project-list">
        {groups.map((group) => {
          if (!group.project) {
            return (
              <div className="project-group" key={group.key}>
                <div className="project-row">
                  <span className="project-chevron-spacer" />
                  <FolderIcon />
                  <span className="project-name">未归档</span>
                  <div className="project-actions">
                    <button
                      className="project-icon-btn"
                      type="button"
                      title="新建临时会话"
                      onClick={() => store.newSession()}
                    >
                      ＋
                    </button>
                  </div>
                </div>
                <div className="project-sessions">
                  {group.sessions.map((s) => (
                    <SessionRow
                      key={s.id}
                      item={s}
                      nested
                      active={s.id === activeId}
                      running={runningIds.includes(s.id)}
                      editing={editingId === s.id}
                      draft={draft}
                      onDraft={setDraft}
                      onSelect={() => void store.selectSession(s.id)}
                      onContextMenu={(e) => openMenu(e, 'session', s.id)}
                      onCommit={commitRename}
                      onCancel={() => setEditingId(null)}
                      onDelete={() => confirmDelete(s)}
                    />
                  ))}
                </div>
              </div>
            )
          }

          const project = group.project
          const collapsed = project.collapsed === true
          return (
            <div className="project-group" key={group.key}>
              <div
                className={`project-row ${activeProjectId === project.id ? 'active' : ''}`}
                role="button"
                tabIndex={0}
                title={project.cwd}
                onClick={() => void store.toggleProject(project.id, !collapsed)}
                onContextMenu={(e) => openMenu(e, 'project', project.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void store.toggleProject(project.id, !collapsed)
                  }
                }}
              >
                <button
                  className="project-chevron"
                  type="button"
                  aria-label={collapsed ? '展开项目' : '折叠项目'}
                  onClick={(e) => {
                    e.stopPropagation()
                    void store.toggleProject(project.id, !collapsed)
                  }}
                >
                  <Chevron open={!collapsed} />
                </button>
                <FolderIcon />
                {projectEditingId === project.id ? (
                  <input
                    className="project-rename"
                    value={projectDraft}
                    autoFocus
                    onChange={(e) => setProjectDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={commitProjectRename}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter') commitProjectRename()
                      if (e.key === 'Escape') setProjectEditingId(null)
                    }}
                  />
                ) : (
                  <span className="project-name">{project.name}</span>
                )}
                <div className="project-actions">
                  <button
                    className="project-icon-btn"
                    type="button"
                    title="在同一项目下新建会话"
                    aria-label={`在 ${project.name} 中新建会话`}
                    onClick={(e) => {
                      e.stopPropagation()
                      store.startProjectSession(project.id)
                    }}
                  >
                    ＋
                  </button>
                  <button
                    className="project-icon-btn project-more"
                    type="button"
                    title="项目操作"
                    aria-label={`${project.name} 项目操作`}
                    onClick={(e) => openMenu(e, 'project', project.id)}
                  >
                    ⋯
                  </button>
                </div>
              </div>

              {!collapsed && (
                <div className="project-sessions">
                  {group.sessions.map((s) => (
                    <SessionRow
                      key={s.id}
                      item={s}
                      nested
                      active={s.id === activeId}
                      running={runningIds.includes(s.id)}
                      editing={editingId === s.id}
                      draft={draft}
                      onDraft={setDraft}
                      onSelect={() => void store.selectSession(s.id)}
                      onContextMenu={(e) => openMenu(e, 'session', s.id)}
                      onCommit={commitRename}
                      onCancel={() => setEditingId(null)}
                      onDelete={() => confirmDelete(s)}
                    />
                  ))}
                  {!group.sessions.length && (
                    <button
                      className="project-empty"
                      type="button"
                      onClick={() => store.startProjectSession(project.id)}
                    >
                      ＋ 新建会话
                    </button>
                  )}
                </div>
              )}
            </div>
          )
        })}
        {!groups.length && <div className="session-empty">还没有项目</div>}
      </div>

      <div className="sidebar-foot">
        <div className="foot-actions">
          <button type="button" onClick={() => store.openSettings()}>
            设置
          </button>
          <span className="sep">·</span>
          <button type="button" onClick={() => void store.openLogs()}>
            日志
          </button>
        </div>
      </div>

      {menu && (
        <div
          className="session-menu"
          ref={menuRef}
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.kind === 'session' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  void store.cloneSession(menu.id)
                }}
              >
                克隆为独立会话
              </button>
              <button
                type="button"
                onClick={() => {
                  if (menuSession) startRename(menuSession)
                }}
              >
                重命名任务
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  void store.revealSession(menu.id)
                }}
              >
                从资源管理器中打开
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  void store.exportTrajectory(menu.id, 'md')
                }}
              >
                导出轨迹 (Markdown)
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  void store.exportTrajectory(menu.id, 'json')
                }}
              >
                导出轨迹 (JSON)
              </button>
              <button
                type="button"
                onClick={() => {
                  const pinned = Boolean(menuSession?.pinned)
                  setMenu(null)
                  void store.setSessionPinned(menu.id, !pinned)
                }}
              >
                {menuSession?.pinned ? '取消置顶' : '置顶任务'}
              </button>
              <div className="session-menu-sep" />
              <button
                type="button"
                className="danger"
                onClick={() => {
                  setMenu(null)
                  if (menuSession) confirmDelete(menuSession)
                }}
              >
                删除会话
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  store.startProjectSession(menu.id)
                }}
              >
                新建会话
              </button>
              <button
                type="button"
                onClick={() => {
                  if (menuProject) startProjectRename(menuProject)
                }}
              >
                重命名项目
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(null)
                  void store.revealProject(menu.id)
                }}
              >
                从资源管理器中打开
              </button>
              <div className="session-menu-sep" />
              <button
                type="button"
                className="danger"
                onClick={() => {
                  setMenu(null)
                  if (menuProject) {
                    const group = groups.find((item) => item.project?.id === menuProject.id)
                    confirmDeleteProject(menuProject, group?.sessions.length ?? 0)
                  }
                }}
              >
                删除项目
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  )
})
