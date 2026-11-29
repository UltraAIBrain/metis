import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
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
  /** canonical cwd -> 保存模式时项目级资源（AGENTS.md / .metis/prompts / .metis/skills）的轻量指纹 */
  resHashes: Record<string, string>
  /** canonical cwd -> 已提示过「指纹规则升级、请重新确认一次」：只提示一次，避免每轮刷屏 */
  resUpgradeNotified: Record<string, true>
}

interface RawApprovalFile {
  version?: number
  /** v1：canonical cwd -> 是否信任 */
  decisions?: Record<string, unknown>
  /** v2：canonical cwd -> 审批模式 */
  modes?: Record<string, unknown>
  mcpHashes?: Record<string, unknown>
  resHashes?: Record<string, unknown>
  resUpgradeNotified?: Record<string, unknown>
}

const MODES = new Set<string>(['manual', 'auto', 'full'])

/**
 * 资源指纹规则版本：2 = 只按 (相对路径, mtimeMs, size) 计算。
 * 版本号写进指纹值本身（见 resFingerprintOf），所以旧记录逐项目地对不上，
 * 必然要求重新确认一次；提示文案见下方常量。
 */
const RES_HASH_RULE = 2
const RES_HASH_PREFIX = `${RES_HASH_RULE}:`

/** 没有为项目保存过模式时的默认值：完全访问（不经审批直接运行）。 */
export const DEFAULT_PROJECT_APPROVAL: ProjectApprovalMode = 'full'

/**
 * 「指纹规则已升级、需要重新确认一次」的提示：桌面端（有审批卡片可点）。
 * 说清为什么又要确认，否则用户只会觉得设置被重置了。
 */
export const PROJECT_TRUST_UPGRADE_NOTICE =
  '项目资源指纹规则已升级，请重新确认一次：桌面点审批卡片，或 CLI 交互式运行一次 /trust。'

/** 同一句话的无头版本：headless 没有提问通道，必须点明可操作的路径 */
export const PROJECT_TRUST_UPGRADE_NOTICE_CLI =
  '项目资源指纹规则已升级，需要重新确认一次：CLI 交互式运行一次 /trust，或在桌面点审批卡片。'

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
      const resHashes: Record<string, string> = {}
      if (raw.resHashes && typeof raw.resHashes === 'object') {
        for (const [key, value] of Object.entries(raw.resHashes)) {
          if (typeof value === 'string') resHashes[key] = value
        }
      }
      const resUpgradeNotified: Record<string, true> = {}
      if (raw.resUpgradeNotified && typeof raw.resUpgradeNotified === 'object') {
        for (const key of Object.keys(raw.resUpgradeNotified)) resUpgradeNotified[key] = true
      }
      return { version: 2, modes, mcpHashes, resHashes, resUpgradeNotified }
    }
    if (raw?.version === 1 && raw.decisions && typeof raw.decisions === 'object') {
      const modes: Record<string, ProjectApprovalMode> = {}
      for (const [key, value] of Object.entries(raw.decisions)) {
        if (value === true) modes[key] = 'manual'
      }
      return { version: 2, modes, mcpHashes: {}, resHashes: {}, resUpgradeNotified: {} }
    }
  } catch {
    /* 缺失或损坏按空处理 */
  }
  return { version: 2, modes: {}, mcpHashes: {}, resHashes: {}, resUpgradeNotified: {} }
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
 * 把文件/目录的存在与轻量元信息喂进摘要：路径分隔统一为 /，目录项按名排序保证确定性。
 * 只喂 (相对路径, mtimeMs, size)，不读正文——这个函数在每次 run / 打开设置 / 切会话时都会跑，
 * 递归全文读取会卡住主进程。取舍：内容改而 mtime 与大小都不变（刻意保留时间戳）会漏判，
 * 但改文件必然更新 mtime，正常编辑/检出都会改 mtime。
 */
function feedTree(hash: ReturnType<typeof createHash>, abs: string, rel: string): void {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(abs)
  } catch {
    hash.update(`missing\0${rel}\0`) // 不存在本身也是指纹的一部分
    return
  }
  if (st.isDirectory()) {
    hash.update(`dir\0${rel}\0`)
    let names: string[] = []
    try {
      names = readdirSync(abs).sort()
    } catch {
      /* 读不了的目录按空目录计 */
    }
    for (const name of names) feedTree(hash, join(abs, name), `${rel}/${name}`)
    return
  }
  if (!st.isFile()) return
  hash.update(`file\0${rel}\0${Math.floor(st.mtimeMs)}\0${st.size}\0`)
}

/** 项目级资源指纹：AGENTS.md 与 .metis/prompts、.metis/skills 的存在 + 轻量元信息都参与摘要 */
function resourcesHashOf(dir: string): string {
  const hash = createHash('sha256')
  feedTree(hash, join(dir, 'AGENTS.md'), 'AGENTS.md')
  feedTree(hash, join(dir, '.metis', 'prompts'), '.metis/prompts')
  feedTree(hash, join(dir, '.metis', 'skills'), '.metis/skills')
  return hash.digest('hex').slice(0, 16)
}

/** 落盘的指纹带规则版本前缀：没有前缀（旧记录）或版本不符都要重新确认一次 */
function resFingerprintOf(dir: string): string {
  return `${RES_HASH_PREFIX}${resourcesHashOf(dir)}`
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

/**
 * 记录是否来自指纹规则升级之前：缺资源指纹（更早的记录）或指纹由旧规则写入。
 * 这类记录必然对不上当前指纹，必须重新确认一次——安全语义不变。
 */
function isLegacyRecord(file: ApprovalFileV2, key: string): boolean {
  const stored = file.resHashes[key]
  return typeof stored !== 'string' || !stored.startsWith(RES_HASH_PREFIX)
}

/**
 * 保存过模式之后，AGENTS.md / 项目级 prompts/skills 是否新增或变过。
 * 批准时点之后往里加东西不允许被静默加载——它们会改写指令或注入技能。
 */
export function projectResourcesChanged(dir: string | undefined): boolean {
  if (!dir || !hasProjectApproval(dir)) return false
  const file = read()
  const key = canonical(dir)
  if (isLegacyRecord(file, key)) return true
  return file.resHashes[key] !== resFingerprintOf(dir)
}

/**
 * 「因为指纹规则升级而需要重新确认」的一次性提示开关：返回 true 表示这次应当提示用户，
 * 并就地把它标记为已提示（持久化在 trust.json，进程重启后也不会重复刷屏）。
 * 真正需要重新确认的判定仍在 projectResourcesChanged，这里只管提示。
 */
export function takeProjectTrustUpgradeNotice(dir: string | undefined): boolean {
  if (!dir) return false
  const file = read()
  const key = canonical(dir)
  // 没保存过模式的项目本来就走首次确认，不算「升级」
  if (!Object.prototype.hasOwnProperty.call(file.modes, key)) return false
  if (!isLegacyRecord(file, key) || file.resUpgradeNotified[key]) return false
  file.resUpgradeNotified[key] = true
  save(file)
  return true
}

/** 项目级资源现在是否允许自动加载：保存过模式，且 mcp.json 与资源指纹自那以后都没变过 */
export function projectResourcesAllowed(dir: string | undefined): boolean {
  return hasProjectApproval(dir) && !projectMcpChanged(dir) && !projectResourcesChanged(dir)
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
  // 选择模式 = 认可此刻的 .metis/mcp.json 与项目级资源；之后任何变化都会重新询问
  const hash = mcpHashOf(dir)
  if (hash === null) delete file.mcpHashes[key]
  else file.mcpHashes[key] = hash
  file.resHashes[key] = resFingerprintOf(dir)
  // 重新确认后清掉「升级提示」标记：不该再提示
  delete file.resUpgradeNotified[key]
  save(file)
}

export function clearProjectApproval(dir: string): void {
  const file = read()
  const key = canonical(dir)
  delete file.modes[key]
  delete file.mcpHashes[key]
  delete file.resHashes[key]
  delete file.resUpgradeNotified[key]
  save(file)
}
