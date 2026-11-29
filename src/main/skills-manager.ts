import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { SkillDetail, SkillInfo } from '@shared/types'
import { paths } from './paths'
import { atomicWriteFile } from './atomic-write'
import { SKILL_ID_RE } from './agent/tools/skills'

/**
 * 技能管理（设置 → 技能）：与 agent 的 skills 工具读写同一批
 * ~/.metis/skills/<id>/SKILL.md（agentskills.io 风格 frontmatter + 正文）。
 * id 校验、正文/描述上限与工具保持一致——两条写入路径产出的文件互相兼容。
 */

const MAX_BODY_CHARS = 12_000
const MAX_DESC_CHARS = 160

function skillDir(id: string): string {
  // 双保险：id 正则已排除路径分隔符，resolve 后仍必须落在 skills 根内
  const dir = join(paths.skills(), id)
  if (!resolve(dir).startsWith(resolve(paths.skills()))) {
    throw new Error('技能 id 非法')
  }
  return dir
}

function skillFile(id: string): string {
  return join(skillDir(id), 'SKILL.md')
}

function parseDescription(raw: string): { description: string; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { description: '', body: raw }
  const dm = m[1].match(/^description:\s*(.+)$/m)
  return { description: dm ? dm[1].trim().slice(0, MAX_DESC_CHARS) : '', body: m[2] }
}

function readOne(id: string): SkillDetail | null {
  const file = skillFile(id)
  if (!existsSync(file)) return null
  const raw = readFileSync(file, 'utf8')
  const { description, body } = parseDescription(raw)
  const mtime = statSync(file).mtimeMs
  return { id, description, body: body.trim(), chars: body.trim().length, updatedAt: mtime }
}

export function skillsList(): SkillInfo[] {
  const root = paths.skills()
  if (!existsSync(root)) return []
  const out: SkillInfo[] = []
  for (const name of readdirSync(root)) {
    if (!SKILL_ID_RE.test(name)) continue
    const one = readOne(name)
    if (one) out.push({ id: one.id, description: one.description, chars: one.chars, updatedAt: one.updatedAt })
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function skillsRead(rawId: string): SkillDetail {
  const id = String(rawId ?? '').trim()
  if (!SKILL_ID_RE.test(id)) throw new Error('技能 id 只能是小写字母/数字/连字符（2–40 字符）')
  const one = readOne(id)
  if (!one) throw new Error(`没有这个技能：${id}`)
  return one
}

/** 保存（新建或覆盖）：frontmatter 格式与 agent 的 skills 工具完全一致，两条路径互相兼容。 */
export function skillsWrite(rawId: string, description: string, body: string): SkillInfo[] {
  const id = String(rawId ?? '').trim()
  if (!SKILL_ID_RE.test(id)) throw new Error('技能 id 只能是小写字母/数字/连字符（2–40 字符）')
  // frontmatter 的 description 是单行字段：换行会破坏 --- 结构，先压成空格
  const desc = String(description ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_DESC_CHARS)
  const content = String(body ?? '').trim()
  if (!desc) throw new Error('description 不能为空（一句话说明适用场景）')
  if (content.length > MAX_BODY_CHARS) throw new Error(`技能正文超过 ${MAX_BODY_CHARS} 字符上限，请精简。`)
  const dir = skillDir(id)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  // atomicWriteFile = 同目录 tmp + rename，本身就是原子写
  atomicWriteFile(skillFile(id), `---\nname: ${id}\ndescription: ${desc}\n---\n\n${content}\n`)
  return skillsList()
}

/** 删除整个技能目录；id 校验 + 根内解析双保险，绝不碰目录外的东西。 */
export function skillsDelete(rawId: string): SkillInfo[] {
  const id = String(rawId ?? '').trim()
  if (!SKILL_ID_RE.test(id)) throw new Error('技能 id 非法')
  const dir = skillDir(id)
  if (!existsSync(dir)) throw new Error(`没有这个技能：${id}`)
  rmSync(dir, { recursive: true, force: true })
  return skillsList()
}
