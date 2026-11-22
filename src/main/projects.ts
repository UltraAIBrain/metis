import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ProjectInfo, SessionSummary } from '@shared/types'
import { paths } from './paths'
import { atomicWriteFile } from './atomic-write'
import { withFileLock } from './file-lock'

/**
 * 懒创建项目目录：会话创建时可以先不指定目录，
 * 真正开始跑第一条消息时再在 <data>/projects/<guid> 下开一个。
 */
export function ensureProjectDir(): string {
  const root = paths.projects()
  mkdirSync(root, { recursive: true })
  const dir = join(root, randomUUID())
  mkdirSync(dir, { recursive: true })
  return dir
}

interface ProjectsFile {
  version: 1
  projects: ProjectInfo[]
}

export interface ProjectSyncResult {
  projects: ProjectInfo[]
  assignments: { sessionId: string; projectId: string }[]
}

function pathKey(cwd: string): string {
  const abs = resolve(cwd)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function projectName(cwd: string): string {
  return basename(cwd) || cwd
}

function newProjectId(): string {
  return `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

function cleanProjects(raw: unknown): ProjectInfo[] {
  if (!raw || typeof raw !== 'object') return []
  const list = Array.isArray((raw as { projects?: unknown }).projects)
    ? ((raw as { projects: unknown[] }).projects)
    : []
  const out: ProjectInfo[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const value = item as Partial<ProjectInfo>
    const id = String(value.id ?? '')
    const cwd = String(value.cwd ?? '')
    if (!/^p_[a-z0-9]+$/i.test(id) || !cwd.trim() || seen.has(id)) continue
    const abs = resolve(cwd)
    const key = pathKey(abs)
    if (out.some((project) => pathKey(project.cwd) === key)) continue
    seen.add(id)
    out.push({
      id,
      name: String(value.name ?? '').trim().slice(0, 60) || projectName(abs),
      cwd: abs,
      createdAt: Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now(),
      updatedAt: Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : Date.now(),
      collapsed: value.collapsed === true
    })
  }
  return out
}

/**
 * 项目是工作目录的上层概念：同一目录只能有一个项目，项目下可以有多条会话。
 * projects.json 与 sessions/*.meta.json 分离，旧会话在首次启动时按 cwd 自动归组。
 */
export class ProjectStore {
  private projectsFile: string
  private lockFile: string

  constructor(projectsFile = paths.projectsFile()) {
    this.projectsFile = projectsFile
    this.lockFile = `${projectsFile}.lock`
  }

  private read(): ProjectsFile {
    if (!existsSync(this.projectsFile)) return { version: 1, projects: [] }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.projectsFile, 'utf8'))
    } catch {
      throw new Error(`项目数据损坏：${this.projectsFile}。请修复或删除该文件后重试`)
    }
    return { version: 1, projects: cleanProjects(parsed) }
  }

  private write(data: ProjectsFile): void {
    const tmp: ProjectsFile = {
      version: 1,
      projects: cleanProjects(data)
    }
    atomicWriteFile(this.projectsFile, `${JSON.stringify(tmp, null, 2)}\n`)
  }

  list(): ProjectInfo[] {
    return this.read().projects
  }

  get(id: string): ProjectInfo | undefined {
    return this.read().projects.find((project) => project.id === id)
  }

  findByCwd(cwd: string): ProjectInfo | undefined {
    if (!cwd.trim()) return undefined
    const key = pathKey(cwd)
    return this.read().projects.find((project) => pathKey(project.cwd) === key)
  }

  /** 建项目；目录已存在同名项目时直接复用，保证同一目录只有一个项目。 */
  ensure(cwd: string): ProjectInfo {
    const abs = resolve(cwd)
    return withFileLock(this.lockFile, () => {
      const data = this.read()
      const existing = data.projects.find((project) => pathKey(project.cwd) === pathKey(abs))
      if (existing) return existing
      const now = Date.now()
      const project: ProjectInfo = {
        id: newProjectId(),
        name: projectName(abs),
        cwd: abs,
        createdAt: now,
        updatedAt: now,
        collapsed: false
      }
      data.projects.push(project)
      this.write(data)
      return project
    })
  }

  /** 把旧会话按 cwd 归入项目，并返回需要回写 projectId 的会话。 */
  sync(sessions: SessionSummary[]): ProjectSyncResult {
    return withFileLock(this.lockFile, () => {
      const data = this.read()
      const assignments: { sessionId: string; projectId: string }[] = []
      let changed = false

      for (const session of sessions) {
        if (!session.cwd.trim()) continue
        const abs = resolve(session.cwd)
        let project = data.projects.find(
          (item) => item.id === session.projectId && pathKey(item.cwd) === pathKey(abs)
        )
        if (!project) {
          project = data.projects.find((item) => pathKey(item.cwd) === pathKey(abs))
        }
        if (!project) {
          const now = Date.now()
          project = {
            id: newProjectId(),
            name: projectName(abs),
            cwd: abs,
            createdAt: Number.isFinite(session.createdAt) ? session.createdAt : now,
            updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : now,
            collapsed: false
          }
          data.projects.push(project)
          changed = true
        }
        if (session.projectId !== project.id) {
          assignments.push({ sessionId: session.id, projectId: project.id })
        }
      }

      if (changed) this.write(data)
      return { projects: data.projects, assignments }
    })
  }

  rename(id: string, rawName: string): ProjectInfo[] {
    return withFileLock(this.lockFile, () => {
      const data = this.read()
      const project = data.projects.find((item) => item.id === id)
      if (!project) throw new Error('项目不存在')
      project.name = rawName.trim().slice(0, 60) || projectName(project.cwd)
      project.updatedAt = Date.now()
      this.write(data)
      return data.projects
    })
  }

  toggle(id: string, collapsed: boolean): ProjectInfo[] {
    return withFileLock(this.lockFile, () => {
      const data = this.read()
      const project = data.projects.find((item) => item.id === id)
      if (!project) throw new Error('项目不存在')
      project.collapsed = Boolean(collapsed)
      this.write(data)
      return data.projects
    })
  }

  /** 只允许删除空项目；有会话时由 IPC 明确拒绝，避免隐式丢数据。 */
  remove(id: string): ProjectInfo[] {
    return withFileLock(this.lockFile, () => {
      const data = this.read()
      const next = data.projects.filter((project) => project.id !== id)
      if (next.length === data.projects.length) throw new Error('项目不存在')
      this.write({ version: 1, projects: next })
      return next
    })
  }
}
