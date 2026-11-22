import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ProjectTrustPolicy } from '@shared/types'
import { atomicWriteFile } from './atomic-write'
import { paths } from './paths'

interface TrustFile {
  version: 1
  /** canonical cwd -> true/false */
  decisions: Record<string, boolean>
}

function read(): TrustFile {
  try {
    const raw = JSON.parse(readFileSync(paths.trust(), 'utf8')) as TrustFile
    if (raw?.version === 1 && raw.decisions && typeof raw.decisions === 'object') return raw
  } catch {
    /* 缺失或损坏按空处理 */
  }
  return { version: 1, decisions: {} }
}

function save(file: TrustFile): void {
  atomicWriteFile(paths.trust(), JSON.stringify(file, null, 2))
}

function canonical(dir: string): string {
  // 与 projects.ts 的 pathKey 同规则：Windows 路径大小写不敏感，不归一会导致同目录两个信任键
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
    existsSync(join(dir, '.metis', 'settings.json'))
  )
}

export function projectTrustDecision(dir: string | undefined): boolean | undefined {
  if (!dir) return undefined
  return read().decisions[canonical(dir)]
}

export function setProjectTrust(dir: string, trusted: boolean): void {
  const file = read()
  const key = canonical(dir)
  if (trusted) file.decisions[key] = true
  else delete file.decisions[key]
  save(file)
}

export function clearProjectTrust(dir: string): void {
  const file = read()
  delete file.decisions[canonical(dir)]
  save(file)
}

/**
 * 没有显式目录决定时回落到全局策略。
 * ask 在无人确认的启动路径按拒绝处理，与 pi 的 print/json/rpc 模式一致。
 */
export function isProjectTrusted(dir: string | undefined, policy: ProjectTrustPolicy): boolean {
  if (!dir) return false
  const decision = projectTrustDecision(dir)
  if (decision !== undefined) return decision
  return policy === 'always'
}
