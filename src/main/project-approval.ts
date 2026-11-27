import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import type { ProjectApprovalMode } from '@shared/types'
import { atomicWriteFile } from './atomic-write'
import { paths } from './paths'

interface ApprovalFileV2 {
  version: 2
  /** canonical cwd -> 审批模式；没有条目表示使用默认值（完全访问） */
  modes: Record<string, ProjectApprovalMode>
  /** canonical cwd -> 保存模式时 .metis/mcp.json 的内容指纹；文件变了就重新确认 */
  mcpHashes: Record<string, string>
}

interface RawApprovalFile {
  version?: number
  /** v1：canonical cwd -> 是否信任 */
  decisions?: Record<string, unknown>
  /** v2：canonical cwd -> 审批模式 */
  modes?: Record<string, unknown>
  mcpHashes?: Record<string, unknown>
}

const MODES = new Set<string>(['manual', 'auto', 'full'])

/** 没有为项目保存过模式时的默认值：完全访问（不经审批直接运行）。 */
export const DEFAULT_PROJECT_APPROVAL: ProjectApprovalMode = 'full'

/**
 * 读取项目审批决定。v1 的 decisions 在读取时迁移：
 * true（已信任项目资源）→ manual；false 表示当时拒绝，丢弃后按默认值（完全访问）处理。
 * 损坏或非法值一律忽略，绝不因此阻断启动。
 */
function read(): ApprovalFileV2 {
  try {
    const raw = JSON.parse(readFileSync(paths.trust(), 'utf8')) as RawApprovalFile
    if (raw?.version === 2 && raw.modes && typeof raw.modes === 'object') {
      const modes: Record<string, ProjectApprovalMode> = {}
      for (const [key, value] of Object.entries(raw.modes)) {
        if (typeof value === 'string' && MODES.has(value)) modes[key] = value as ProjectApprovalMode
      }
      const mcpHashes: Record<string, string> = {}
      if (raw.mcpHashes && typeof raw.mcpHashes === 'object') {
        for (const [key, value] of Object.entries(raw.mcpHashes)) {
          if (typeof value === 'string') mcpHashes[key] = value
        }
      }
      return { version: 2, modes, mcpHashes }
    }
    if (raw?.version === 1 && raw.decisions && typeof raw.decisions === 'object') {
      const modes: Record<string, ProjectApprovalMode> = {}
      for (const [key, value] of Object.entries(raw.decisions)) {
        if (value === true) modes[key] = 'manual'
      }
      return { version: 2, modes, mcpHashes: {} }
    }
  } catch {
    /* 缺失或损坏按空处理 */
  }
  return { version: 2, modes: {}, mcpHashes: {} }
}

function save(file: ApprovalFileV2): void {
  atomicWriteFile(paths.trust(), `${JSON.stringify(file, null, 2)}\n`)
}

function canonical(dir: string): string {
  // 与 projects.ts 的 pathKey 同规则：Windows 路径大小写不敏感，不归一会导致同目录两个键
  const abs = resolve(dir)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 只检测 Metis 会加载的、可能影响模型或执行的项目级资源。 */
export function hasProjectResources(dir: string | undefined): boolean {
  if (!dir) return false
  return (
    existsSync(join(dir, 'AGENTS.md')) ||
    existsSync(join(dir, '.metis', 'prompts')) ||
    existsSync(join(dir, '.metis', 'skills')) ||
    existsSync(join(dir, '.metis', 'settings.json')) ||
    existsSync(join(dir, '.metis', 'mcp.json'))
  )
}

/** 项目里存在的项目级资源（首次确认卡片与状态展示用） */
export function describeProjectResources(dir: string | undefined): string[] {
  if (!dir) return []
  const out: string[] = []
  if (existsSync(join(dir, 'AGENTS.md'))) out.push('AGENTS.md（项目指令，进入模型上下文）')
  if (existsSync(join(dir, '.metis', 'mcp.json'))) out.push('.metis/mcp.json（启动其中配置的外部进程）')
  if (existsSync(join(dir, '.metis', 'prompts'))) out.push('.metis/prompts（提示模板）')
  if (existsSync(join(dir, '.metis', 'skills'))) out.push('.metis/skills（技能）')
  if (existsSync(join(dir, '.metis', 'settings.json'))) out.push('.metis/settings.json')
  return out
}

/**
 * 项目是否显式保存过审批模式。项目级资源只对这类项目自动加载；
 * 没保存过的项目首次运行时先确认一次（见 AgentRunner），确认即保存模式。
 */
export function hasProjectApproval(dir: string | undefined): boolean {
  if (!dir) return false
  return Object.prototype.hasOwnProperty.call(read().modes, canonical(dir))
}

/** 项目级 MCP 配置的内容指纹；文件不存在返回 null */
function mcpHashOf(dir: string): string | null {
  const file = join(dir, '.metis', 'mcp.json')
  if (!existsSync(file)) return null
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/**
 * 保存过模式之后，项目的 .metis/mcp.json 是否新增或变过。
 * 它会启动外部进程——确认过一次不等于以后往里加什么都照单全收。
 */
export function projectMcpChanged(dir: string | undefined): boolean {
  if (!dir || !hasProjectApproval(dir)) return false
  const current = mcpHashOf(dir)
  // 现在没有这个文件就谈不上变化
  if (current === null) return false
  return read().mcpHashes[canonical(dir)] !== current
}

/** 项目级资源现在是否允许自动加载：保存过模式，且 .metis/mcp.json 自那以后没变过 */
export function projectResourcesAllowed(dir: string | undefined): boolean {
  return hasProjectApproval(dir) && !projectMcpChanged(dir)
}

/** 当前项目的审批模式；没有保存过时返回默认值（完全访问）。 */
export function getProjectApproval(dir: string | undefined): ProjectApprovalMode {
  if (!dir) return DEFAULT_PROJECT_APPROVAL
  return read().modes[canonical(dir)] ?? DEFAULT_PROJECT_APPROVAL
}

export function setProjectApproval(dir: string, mode: ProjectApprovalMode): void {
  if (!MODES.has(mode)) return
  const file = read()
  const key = canonical(dir)
  file.modes[key] = mode
  // 选择模式 = 认可此刻的 .metis/mcp.json；之后文件变了会重新询问
  const hash = mcpHashOf(dir)
  if (hash === null) delete file.mcpHashes[key]
  else file.mcpHashes[key] = hash
  save(file)
}

export function clearProjectApproval(dir: string): void {
  const file = read()
  const key = canonical(dir)
  delete file.modes[key]
  delete file.mcpHashes[key]
  save(file)
}
