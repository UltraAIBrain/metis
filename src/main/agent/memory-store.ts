import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from '../paths'
import { atomicWriteFile } from '../atomic-write'
import { withFileLock } from '../file-lock'

/**
 * 记忆领域模块：MEMORY.md / USER.md 的读写、条目解析、图谱与全息元数据、
 * 检索（分词打分 + 图扩展）与 system prompt 注入、以及"该记而未记"的 nudge 状态。
 * memory 工具与 prompt 注入共用这一份逻辑。
 */

/** 文件本身的上限：到这个大小必须精简，防止记忆无限膨胀（注入 = 每条消息都在烧 token） */
export const MAX_MEMORY_CHARS = 16_000
export const MAX_USER_CHARS = 4_000

export interface MemoryGraph {
  nextId: number
  edges: { a: string; b: string; relation: string; at: number }[]
}

export interface HoloMeta {
  session?: string
  cwd?: string
  at: number
}

const GRAPH_FILE = 'memory-graph.json'
const HOLO_FILE = 'memory-holo.json'
/** 图谱边数上限：防无限膨胀 */
export const GRAPH_MAX_EDGES = 500

export function readMemory(): string {
  const file = paths.memory()
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

export function writeMemory(content: string): void {
  atomicWrite(paths.memory(), content)
}

export function readUser(): string {
  const file = paths.userProfile()
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

export function writeUser(content: string): void {
  atomicWrite(paths.userProfile(), content)
}

/** 记忆读改写事务的跨进程锁；桌面端与 CLI 可能共用同一个 home。 */
export function withMemoryWriteLock<T>(fn: () => T): T {
  return withFileLock(join(paths.memoryDir(), '.memory-write.lock'), fn)
}

/** 原子写：先写唯一临时文件再重命名，避免半截文件或多进程临时名冲突。 */
function atomicWrite(file: string, content: string): void {
  atomicWriteFile(file, content)
}

function readJson<T>(file: string, fallback: T): T {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    // 损坏与“文件不存在”必须区分：用默认值覆盖会永久丢掉图与出处。
    throw new Error(`记忆元数据已损坏，拒绝覆盖：${file}（${(err as Error).message}）`)
  }
}

function writeJson(file: string, data: unknown): void {
  atomicWrite(file, JSON.stringify(data, null, 2) + '\n')
}

export function loadGraph(): MemoryGraph {
  return readJson<MemoryGraph>(paths.memoryDir() + '/' + GRAPH_FILE, { nextId: 1, edges: [] })
}

export function saveGraph(graph: MemoryGraph): void {
  writeJson(paths.memoryDir() + '/' + GRAPH_FILE, graph)
}

export function loadHolo(): Record<string, HoloMeta> {
  return readJson<Record<string, HoloMeta>>(paths.memoryDir() + '/' + HOLO_FILE, {})
}

export function saveHolo(holo: Record<string, HoloMeta>): void {
  writeJson(paths.memoryDir() + '/' + HOLO_FILE, holo)
}

export interface Entry {
  id: string
  date: string
  text: string
}

const ENTRY_LINE = /^-\s+\((m\d+)\)\s+(?:\[(\d{4}-\d{2}-\d{2})\]\s+)?(.*)$/
/** 旧格式条目：没有 (mN) 前缀（老版本写入），`- [日期] 内容` 或 `- 内容` */
const LEGACY_ENTRY_LINE = /^-\s+(?:\[(\d{4}-\d{2}-\d{2})\]\s+)?(\S.*)$/

/** 解析 `- (m3) [2026-11-07] 内容`；旧格式无 id 的行 id 为空串，由 backfillLegacyIds 补齐 */
export function parseEntries(raw: string): Entry[] {
  const out: Entry[] = []
  for (const line of raw.split('\n')) {
    const m = line.match(ENTRY_LINE)
    if (m) {
      out.push({ id: m[1], date: m[2] ?? '', text: m[3] })
      continue
    }
    const legacy = line.match(LEGACY_ENTRY_LINE)
    if (legacy) out.push({ id: '', date: legacy[1] ?? '', text: legacy[2] })
  }
  return out
}

/** 是否还有旧格式（无 id）条目：为真才值得付出加锁 + 回写的代价 */
function hasLegacyEntries(raw: string): boolean {
  return raw
    .split('\n')
    .some((line) => !ENTRY_LINE.test(line) && LEGACY_ENTRY_LINE.test(line))
}

/**
 * 为旧格式条目补生成 id 并回写：老版本写入的行没有 (mN) 前缀，
 * 升级后在检索与"最近注入"里整体消失。补 id 回写后旧记忆可检索、可关联。
 * 没有旧格式条目时返回 null（不落盘，注入路径零开销）。
 */
function backfillLegacyIds(raw: string): string | null {
  const lines = raw.split('\n')
  if (!hasLegacyEntries(raw)) return null
  const graph = loadGraph()
  const out = lines.map((line) => {
    if (ENTRY_LINE.test(line) || !LEGACY_ENTRY_LINE.test(line)) return line
    const m = line.match(LEGACY_ENTRY_LINE) as RegExpMatchArray
    const id = nextEntryId(graph)
    return `- (${id}) ${m[1] ? `[${m[1]}] ` : ''}${m[2]}`
  })
  // nextId 已推进，必须随回写一起持久化，否则后续 append 会与新补的 id 撞号
  saveGraph(graph)
  return out.join('\n')
}

export function nextEntryId(graph: MemoryGraph): string {
  const id = 'm' + graph.nextId
  graph.nextId++
  return id
}

/* ---------------- 检索：分词 + 词频倒排 + 图扩展 ---------------- */

/**
 * 分词：拉丁词整词（≥2 字符）+ CJK 连续段切 2-gram（单字整段保留）。
 * 比"子串包含"公平：短查询词不会因为撞进别的长词而误命中。
 */
export function tokenize(s: string): string[] {
  const out: string[] = []
  for (const m of s.matchAll(/[a-z0-9_]{2,}/gi)) out.push(m[0].toLowerCase())
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0]
    if (seg.length === 1) out.push(seg)
    else for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2))
  }
  return out
}

/** 检索打分：查询 token 命中数 × 稀有度（出现该 token 的条目越少分越高）+ 图一跳邻居减半 */
export function scoreEntries(query: string, entries: Entry[], graph: MemoryGraph): { entry: Entry; score: number }[] {
  const queryTokens = [...new Set(tokenize(query))]
  if (!queryTokens.length) return []
  // 文档频率：token 在多少条记忆里出现
  const df = new Map<string, number>()
  const entryTokens = entries.map((e) => {
    const toks = new Set(tokenize(e.text + ' ' + e.date))
    for (const t of toks) df.set(t, (df.get(t) ?? 0) + 1)
    return toks
  })
  const base = new Map<string, number>()
  entries.forEach((e, i) => {
    let s = 0
    for (const q of queryTokens) {
      if (!entryTokens[i].has(q)) continue
      // idf 近似：越稀有的 token 命中越值钱（log 压缩，避免极端值）
      s += 1 + 1 / Math.log2(2 + (df.get(q) ?? 1))
    }
    if (s > 0) base.set(e.id, s)
  })
  // 图扩展：直接命中的条目的邻居带一半分（关联记忆大概率也相关）
  for (const edge of graph.edges) {
    const aHit = base.get(edge.a)
    const bHit = base.get(edge.b)
    if (aHit && !base.has(edge.b)) base.set(edge.b, aHit / 2)
    if (bHit && !base.has(edge.a)) base.set(edge.a, bHit / 2)
  }
  return [...base.entries()]
    .map(([id, score]) => ({ entry: entries.find((e) => e.id === id)!, score }))
    .filter((x) => x.entry)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
}

/**
 * 构建注入进 system prompt 的记忆块（检索式）：
 * 与当前任务最相关的条目 + 最新的几条，去重后按 相关 → 最近 排序。
 * 文件不大时直接整份注入（便宜路径）。
 */
export function buildMemoryInjection(query: string, budget: number): string {
  let raw = readMemory().trim()
  if (!raw) return ''
  // 升级兼容：旧格式条目没有 id，会在注入与检索里消失。这里补 id 并回写一次，
  // 之后文件里不再有旧格式行，后续调用零开销。失败不阻断注入，走下方临时 id 兜底。
  // 注意：只有确实存在旧格式行才加锁——注入路径每一步都会走到这里，
  // 无条件加锁会在主线程自旋等另一进程（桌面/CLI 共用 home），且会白白写盘。
  if (hasLegacyEntries(raw)) {
    try {
      const backfilled = withMemoryWriteLock(() => {
        // 锁内重读：拿锁之前另一进程可能刚 append，用锁外快照回写会把它的内容整份覆盖
        const current = readMemory()
        if (!hasLegacyEntries(current)) return null
        const updated = backfillLegacyIds(current)
        if (updated !== null) writeMemory(updated)
        return updated
      })
      if (backfilled !== null) raw = backfilled.trim()
    } catch {
      /* 回写失败保留原 raw：无 id 条目仍能以临时 id 进入本次注入 */
    }
  }
  if (raw.length <= budget) return raw

  const entries = parseEntries(raw)
  // 兜底：回写失败时给无 id 条目分配仅本次注入使用的临时 id，保证旧记忆仍可见
  for (let i = 0; i < entries.length; i++) {
    if (!entries[i].id) entries[i].id = `m0_${i}`
  }
  // 图损坏只影响检索扩展，不能阻断整个会话；写操作仍会明确拒绝覆盖。
  let graph: MemoryGraph
  try {
    graph = loadGraph()
  } catch {
    graph = { nextId: 1, edges: [] }
  }
  const relevant = scoreEntries(query, entries, graph)
    .slice(0, 10)
    .map((h) => h.entry)
  const recent = entries.slice(-5)
  const seen = new Set<string>()
  const picked: Entry[] = []
  for (const e of [...relevant, ...recent]) {
    if (!e.id || seen.has(e.id)) continue
    seen.add(e.id)
    picked.push(e)
  }

  const line = (e: Entry): string => '- (' + e.id + ') [' + e.date + '] ' + e.text
  const out: string[] = [
    '(记忆已超过注入上限，按相关度 + 最近注入；完整记忆用 memory 工具 action=read 查看，action=rewrite 精简)',
    ...picked.map(line)
  ]
  let total = out.join('\n').length
  while (total > budget && out.length > 2) {
    total -= out[out.length - 1].length
    out.pop()
  }
  return out.join('\n')
}

/* ---------------- nudge：该记而未记的提醒（按会话维度） ---------------- */

/**
 * nudge 与「本 run 已写过记忆」都按会话隔离：并行会话各自提醒，互不抑制。
 * 唯一残留的进程级兜底：调用方没带 sessionId 时（插件工具的 ctx / 脚本）无法定位会话，
 * 只能全局记账并清空所有待提醒——目前只有 smoke 与插件场景会走到这条路径。
 */
const memoryWrittenBySession = new Map<string, boolean>()
/** 无 sessionId 的写入兜底：由下一次 noteRunEnd 消费后清零 */
let memoryWrittenUnscoped = false
const nudgePendingBySession = new Map<string, boolean>()

/** memory 工具写入时调用（append / rewrite / user 写入都算）；带 sessionId 时只清该会话的待提醒 */
export function noteMemoryWrite(sessionId?: string): void {
  if (sessionId) {
    memoryWrittenBySession.set(sessionId, true)
    nudgePendingBySession.delete(sessionId)
    return
  }
  memoryWrittenUnscoped = true
  nudgePendingBySession.clear()
}

/** run 结束时调用：用过工具但全程没写记忆 → 下一轮提醒一次（只提醒一次，不唠叨） */
export function noteRunEnd(sessionId: string, usedTools: boolean): void {
  const written = memoryWrittenBySession.get(sessionId) === true || memoryWrittenUnscoped
  memoryWrittenBySession.delete(sessionId)
  memoryWrittenUnscoped = false
  if (usedTools && !written) nudgePendingBySession.set(sessionId, true)
}

/** 下一轮 system prompt 是否附带 nudge；消费即清零 */
export function consumeNudge(sessionId: string): boolean {
  const v = nudgePendingBySession.get(sessionId) === true
  nudgePendingBySession.delete(sessionId)
  return v
}
