import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { BranchInfo, Message, SessionSummary, SessionView, ThinkingEffort } from '@shared/types'
import { paths } from '../paths'
import { atomicWriteFile } from '../atomic-write'
import { withFileLock } from '../file-lock'

export interface SessionEntry {
  type: 'message'
  id: string
  parentId: string | null
  ts: number
  /**
   * 会话内单调序号（= 追加时的 entryCount+1）。旧格式行没有此字段，读取时按行序补——
   * 有了它，fork/clone 将来可以只引用父文件的 (序号, 字节偏移) 而不必拷贝历史。
   */
  ord?: number
  message: Message
}

export interface SessionMeta {
  id: string
  title: string
  cwd: string
  createdAt: number
  updatedAt: number
  leafId: string | null
  entryCount: number
  /** 会话级模型选择：为空时沿用全局默认 */
  profileId?: string
  model?: string
  /** 会话级思考强度：为空时沿用全局默认 */
  thinking?: ThinkingEffort
  /** 置顶：排序时优先，不受最近更新时间影响 */
  pinned?: boolean
  /** 所属项目：项目由工作目录唯一确定 */
  projectId?: string
  /** 用户书签：messageId -> label */
  labels?: Record<string, string>
  /** 克隆来源会话 */
  parentSession?: string
}

export function newId(prefix: string): string {
  // 随机部分改用加密安全随机源：Math.random 可预测，且同毫秒并发生成有撞号风险。
  // 保持与旧实现相同的 5 位 base36 字符集（[0-9a-z]）与长度，assertSessionId 等格式校验不受影响。
  const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
  let rand = ''
  for (const byte of randomBytes(5)) rand += ALPHABET[byte % 36]
  return `${prefix}_${Date.now().toString(36)}${rand}`
}

/** 会话的子任务过程记录文件（不进 SessionStore 是因为它不是会话数据，只是附属回放材料） */
export function subagentsFile(sessionId: string): string {
  return paths.subagents(assertSessionId(sessionId))
}

export function assertSessionId(raw: unknown): string {
  const id = String(raw ?? '')
  if (!/^s_[a-z0-9]+$/i.test(id)) throw new Error('无效的会话 ID')
  return id
}

function deriveTitle(messages: Message[]): string {
  const first = messages.find((m) => m.role === 'user') as { text: string } | undefined
  if (!first) return ''
  const line = first.text.replace(/\s+/g, ' ').trim()
  return line.length > 46 ? `${line.slice(0, 46)}…` : line
}

interface StatSnapshot {
  mtimeMs: number
  size: number
  /** 原子写（tmp + rename）会换 inode：同毫秒等长改写时仅靠 mtime + size 会漏判 */
  ino: number
}

interface EntriesCache {
  stat: StatSnapshot
  entries: SessionEntry[]
}

interface MetaCache {
  stat: StatSnapshot
  meta: SessionMeta
}

/**
 * 会话存储：每个会话一个 JSONL 追加文件 + 一个 meta 文件。
 * 每条消息记录 parentId，因此天然支持树形分支（pi 的核心特性）：
 * 切换 leaf 就能回到任意历史点继续，旧分支不会被覆盖。
 *
 * meta 与 entries 带进程内缓存，以 mtime + size 校验是否失效：
 * 一次运行里每条消息都要读全量历史，不缓存的话长会话会反复解析整个 JSONL。
 */
export class SessionStore {
  /** entries 缓存上限：缓存的是全量解析结果，不设上限会随打开过的会话数无界增长 */
  private static readonly ENTRIES_CACHE_MAX = 16
  /**
   * meta 缓存上限单独放宽，不与 entries 共用 16。
   * list() 每次遍历全部会话并逐个 readdir 顺序调 meta()：若上限仍是 16，
   * 会话数超过 16 时 list() 自己的读取顺序就会把缓存按序刷掉，下一次 list() 全部 miss，
   * 而渲染层每条 message_added 都会 refreshSessions() → IPC sessionsList，
   * 等于每个事件都在主线程做 O(N) 次 statSync + JSON.parse。
   * meta 只有几百字节，256 条的内存代价可以忽略；失效判定仍靠 stat 比对，不会读到陈旧值。
   */
  private static readonly META_CACHE_MAX = 256

  private entriesCache = new Map<string, EntriesCache>()
  private metaCache = new Map<string, MetaCache>()

  constructor(private root: string) {
    mkdirSync(root, { recursive: true })
  }

  private statOf(file: string): StatSnapshot {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino }
  }

  /**
   * 简单 LRU 写入：Map 迭代序即插入序，先删后插把该会话排到最新，
   * 超上限时淘汰最旧（最久未访问）的一项。
   */
  private cacheSet<K>(cache: Map<string, K>, id: string, value: K, max: number): void {
    cache.delete(id)
    cache.set(id, value)
    if (cache.size > max) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }

  /** 命中缓存时同样重排访问序，保证淘汰的是"最久未访问"而不是"最早写入" */
  private cacheTouch<K>(cache: Map<string, K>, id: string, value: K): void {
    cache.delete(id)
    cache.set(id, value)
  }

  private jsonl(id: string): string {
    return join(this.root, `${assertSessionId(id)}.jsonl`)
  }

  private metaFile(id: string): string {
    return join(this.root, `${assertSessionId(id)}.meta.json`)
  }

  private lockFile(id: string): string {
    return join(this.root, `${assertSessionId(id)}.lock`)
  }

  private withLock<T>(id: string, fn: () => T): T {
    return withFileLock(this.lockFile(id), fn)
  }

  /**
   * 追加前自愈：上次进程崩溃可能留下半行（最后一字节不是换行）。
   * 不处理的话新条目会拼在残行后面，两行同时损坏。
   */
  private ensureNewlineTerminated(file: string): void {
    try {
      const st = statSync(file)
      if (st.size === 0) return
      const fd = openSync(file, 'r')
      try {
        const buf = Buffer.alloc(1)
        readSync(fd, buf, 0, 1, st.size - 1)
        if (buf[0] !== 0x0a) appendFileSync(file, '\n', 'utf8')
      } finally {
        closeSync(fd)
      }
    } catch {
      /* 文件刚被并发删除等边缘情况：交给 append 本身的错误路径 */
    }
  }

  /**
   * 子任务过程文件的追加：与主历史共用同一把会话锁——
   * 桌面端与 CLI 并发跑同一会话的子任务时，行不会交错损坏。
   */
  appendSubagentLine(sessionId: string, line: string): void {
    this.withLock(sessionId, () => {
      const file = subagentsFile(sessionId)
      this.ensureNewlineTerminated(file)
      appendFileSync(file, `${line.endsWith('\n') ? line : `${line}\n`}`, 'utf8')
    })
  }

  /** 绕过进程内缓存读取最新 meta；所有读改写事务必须在文件锁内调用。 */
  private readMetaFromDisk(id: string): SessionMeta {
    const file = this.metaFile(id)
    const meta = JSON.parse(readFileSync(file, 'utf8')) as SessionMeta
    if (meta.id !== id) throw new Error('会话元数据 ID 不一致')
    this.cacheSet(this.metaCache, id, { stat: this.statOf(file), meta }, SessionStore.META_CACHE_MAX)
    return meta
  }

  private updateMeta(id: string, mutate: (meta: SessionMeta) => void): SessionMeta {
    return this.withLock(id, () => {
      const meta = this.readMetaFromDisk(id)
      try {
        mutate(meta)
        this.writeMeta(meta)
        return meta
      } catch (err) {
        // 读入的 meta 已进入缓存；写失败时必须丢弃，避免内存领先于磁盘。
        this.metaCache.delete(id)
        throw err
      }
    })
  }

  private commitAppendedEntry(
    id: string,
    entry: SessionEntry,
    before: StatSnapshot,
    cachedBefore: EntriesCache | undefined
  ): void {
    const current = this.entriesCache.get(id)
    if (!current) return
    const after = this.statOf(this.jsonl(id))
    if (current.stat.mtimeMs === after.mtimeMs && current.stat.size === after.size) return
    if (cachedBefore && cachedBefore.stat.mtimeMs === before.mtimeMs && cachedBefore.stat.size === before.size) {
      cachedBefore.entries.push(entry)
      cachedBefore.stat = after
      this.cacheSet(this.entriesCache, id, cachedBefore, SessionStore.ENTRIES_CACHE_MAX)
      return
    }
    // 缓存基线落后于磁盘（另一进程写过）：下次按文件重新解析，避免出现缺口。
    this.entriesCache.delete(id)
  }

  list(): SessionSummary[] {
    if (!existsSync(this.root)) return []
    const out: SessionSummary[] = []
    for (const file of readdirSync(this.root)) {
      if (!file.endsWith('.meta.json')) continue
      try {
        const meta = this.meta(file.slice(0, -'.meta.json'.length))
        out.push({
          id: meta.id,
          title: meta.title || '未命名会话',
          cwd: meta.cwd,
          createdAt: meta.createdAt,
          updatedAt: meta.updatedAt,
          messageCount: meta.entryCount ?? 0,
          pinned: meta.pinned === true,
          projectId: meta.projectId
        })
      } catch {
        /* 损坏的 meta 直接跳过，不影响其他会话 */
      }
    }
    // 置顶优先，其余按最近更新
    return out.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }

  create(cwd: string, preset?: { profileId?: string; model?: string; projectId?: string }): SessionMeta {
    const meta: SessionMeta = {
      id: newId('s'),
      title: '',
      cwd,
      projectId: preset?.projectId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      leafId: null,
      entryCount: 0,
      profileId: preset?.profileId,
      model: preset?.model
    }
    writeFileSync(this.jsonl(meta.id), '', 'utf8')
    this.writeMeta(meta)
    return meta
  }

  /** 会话是否已经开始（有过任何一条消息）。开始后目录就锁定了。 */
  hasStarted(sessionId: string): boolean {
    return (this.meta(sessionId).entryCount ?? 0) > 0
  }

  /** 修改会话绑定的提供商与模型；只影响这个会话之后的请求。 */
  setModel(sessionId: string, profileId: string, model: string): void {
    this.updateMeta(sessionId, (meta) => {
      meta.profileId = profileId || undefined
      meta.model = model.trim() || undefined
    })
  }

  /** 置顶 / 取消置顶 */
  setPinned(sessionId: string, pinned: boolean): void {
    this.updateMeta(sessionId, (meta) => {
      meta.pinned = pinned || undefined
    })
  }

  /** 给消息打标签；label 为空则清除。 */
  setLabel(sessionId: string, messageId: string, label?: string): void {
    this.updateMeta(sessionId, (meta) => {
      const labels = { ...(meta.labels ?? {}) }
      const value = label?.trim().slice(0, 60)
      if (value) labels[messageId] = value
      else delete labels[messageId]
      meta.labels = Object.keys(labels).length ? labels : undefined
    })
  }

  labels(sessionId: string): Record<string, string> {
    return { ...(this.meta(sessionId).labels ?? {}) }
  }

  /** 修改会话的思考强度；只影响这个会话之后的请求。 */
  setThinking(sessionId: string, thinking: ThinkingEffort | undefined): void {
    this.updateMeta(sessionId, (meta) => {
      meta.thinking = thinking
    })
  }


  exists(id: string): boolean {
    return existsSync(this.metaFile(id))
  }

  meta(id: string): SessionMeta {
    const file = this.metaFile(id)
    const st = this.statOf(file)
    const cached = this.metaCache.get(id)
    if (cached && cached.stat.ino === st.ino && cached.stat.mtimeMs === st.mtimeMs && cached.stat.size === st.size) {
      this.cacheTouch(this.metaCache, id, cached)
      return cached.meta
    }
    const meta = JSON.parse(readFileSync(file, 'utf8')) as SessionMeta
    if (meta.id !== id) throw new Error('会话元数据 ID 不一致')
    this.cacheSet(this.metaCache, id, { stat: st, meta }, SessionStore.META_CACHE_MAX)
    return meta
  }

  entries(id: string): SessionEntry[] {
    const file = this.jsonl(id)
    if (!existsSync(file)) {
      this.entriesCache.delete(id)
      return []
    }
    const st = this.statOf(file)
    const cached = this.entriesCache.get(id)
    if (cached && cached.stat.ino === st.ino && cached.stat.mtimeMs === st.mtimeMs && cached.stat.size === st.size) {
      this.cacheTouch(this.entriesCache, id, cached)
      return cached.entries
    }
    const raw = readFileSync(file, 'utf8')
    const out: SessionEntry[] = []
    // 行号即序号基线：每个物理行（含空行/损坏行）都占一个 ord，保证追加序号与行位置一致
    let lineNo = 0
    for (const line of raw.split('\n')) {
      lineNo++
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const entry = JSON.parse(trimmed) as SessionEntry
        if (entry?.type === 'message' && entry.message) {
          // 旧格式行没有 ord：按物理行号补齐，读旧数据与读新数据同构
          if (typeof entry.ord !== 'number') entry.ord = lineNo
          out.push(entry)
        }
      } catch {
        /* 单行损坏不影响其余历史 */
      }
    }
    this.cacheSet(this.entriesCache, id, { stat: st, entries: out }, SessionStore.ENTRIES_CACHE_MAX)
    return out
  }

  append(sessionId: string, message: Message): SessionEntry {
    return this.withLock(sessionId, () => {
      const meta = this.readMetaFromDisk(sessionId)
      const entry: SessionEntry = {
        type: 'message',
        id: message.id,
        parentId: meta.leafId,
        ts: message.ts,
        ord: (meta.entryCount ?? 0) + 1,
        message
      }
      const file = this.jsonl(sessionId)
      this.ensureNewlineTerminated(file)
      const before = this.statOf(file)
      const cachedBefore = this.entriesCache.get(sessionId)
      try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
        meta.leafId = message.id
        meta.entryCount = (meta.entryCount ?? 0) + 1
        meta.updatedAt = Date.now()
        if (!meta.title) {
          const title = deriveTitle(this.pathMessages(meta, this.entries(sessionId)))
          if (title) meta.title = title
        }
        this.writeMeta(meta)
      } catch (err) {
        // JSONL 与 meta 不是同一文件：meta 写失败时回滚本次追加，避免重启后丢叶指针。
        try {
          truncateSync(file, before.size)
        } catch {
          /* 回滚失败时保留原始异常；下次启动 sanitize 会处理未配对工具调用 */
        }
        this.entriesCache.delete(sessionId)
        this.metaCache.delete(sessionId)
        throw err
      }
      this.commitAppendedEntry(sessionId, entry, before, cachedBefore)
      return entry
    })
  }

  setLeaf(sessionId: string, leafId: string | null): void {
    this.withLock(sessionId, () => {
      const meta = this.readMetaFromDisk(sessionId)
      if (leafId && !this.entries(sessionId).some((e) => e.id === leafId)) return
      try {
        meta.leafId = leafId
        meta.updatedAt = Date.now()
        this.writeMeta(meta)
      } catch (err) {
        this.metaCache.delete(sessionId)
        throw err
      }
    })
  }

  /**
   * 追加一个"新根"条目（parentId = null）并把当前分支切过去——上下文压缩专用：
   * 摘要成为独立分支的起点，原对话分支原样保留，可用分支切换回到旧根。
   */
  appendRoot(sessionId: string, message: Message): SessionEntry {
    return this.withLock(sessionId, () => {
      const meta = this.readMetaFromDisk(sessionId)
      const entry: SessionEntry = {
        type: 'message',
        id: message.id,
        parentId: null,
        ts: message.ts,
        ord: (meta.entryCount ?? 0) + 1,
        message
      }
      const file = this.jsonl(sessionId)
      this.ensureNewlineTerminated(file)
      const before = this.statOf(file)
      const cachedBefore = this.entriesCache.get(sessionId)
      try {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
        meta.leafId = message.id
        meta.entryCount = (meta.entryCount ?? 0) + 1
        meta.updatedAt = Date.now()
        this.writeMeta(meta)
      } catch (err) {
        try {
          truncateSync(file, before.size)
        } catch {
          /* 保留原始异常 */
        }
        this.entriesCache.delete(sessionId)
        this.metaCache.delete(sessionId)
        throw err
      }
      this.commitAppendedEntry(sessionId, entry, before, cachedBefore)
      return entry
    })
  }

  /** 把当前分支复制成独立会话；原会话和分支结构不变。 */
  clone(sessionId: string): SessionView {
    const source = this.view(sessionId)
    const meta = this.meta(sessionId)
    const created = this.create(meta.cwd, {
      profileId: meta.profileId,
      model: meta.model,
      projectId: meta.projectId
    })
    this.updateMeta(created.id, (next) => {
      next.parentSession = sessionId
      next.thinking = meta.thinking
    })
    for (const message of source.messages) this.append(created.id, message)
    if (meta.labels) {
      this.updateMeta(created.id, (next) => {
        next.labels = { ...meta.labels }
      })
    }
    this.rename(created.id, `${source.title || '会话'} 副本`)
    return this.view(created.id)
  }

  rename(sessionId: string, title: string): void {
    this.withLock(sessionId, () => {
      const meta = this.readMetaFromDisk(sessionId)
      try {
        meta.title = title.trim().slice(0, 80) || deriveTitle(this.pathMessages(meta, this.entries(sessionId))) || '未命名会话'
        meta.updatedAt = Date.now()
        this.writeMeta(meta)
      } catch (err) {
        this.metaCache.delete(sessionId)
        throw err
      }
    })
  }

  remove(sessionId: string): void {
    this.withLock(sessionId, () => {
      for (const f of [this.jsonl(sessionId), this.metaFile(sessionId), subagentsFile(sessionId)]) {
        if (existsSync(f)) rmSync(f, { force: true })
      }
      this.entriesCache.delete(sessionId)
      this.metaCache.delete(sessionId)
    })
  }

  view(sessionId: string): SessionView {
    const meta = this.meta(sessionId)
    const entries = this.entries(sessionId)
    const byId = new Map(entries.map((e) => [e.id, e]))
    const path = this.pathEntries(meta.leafId, byId)

    const children = new Map<string | null, SessionEntry[]>()
    for (const e of entries) {
      const list = children.get(e.parentId) ?? []
      list.push(e)
      children.set(e.parentId, list)
    }
    for (const list of children.values()) list.sort((a, b) => a.ts - b.ts)

    const branch: Record<string, BranchInfo> = {}
    for (const e of path) {
      const siblings = children.get(e.parentId) ?? [e]
      if (siblings.length > 1) {
        branch[e.id] = { index: siblings.findIndex((s) => s.id === e.id), count: siblings.length }
      }
    }

    return {
      id: meta.id,
      title: meta.title || deriveTitle(path.map((e) => e.message)) || '新会话',
      cwd: meta.cwd,
      projectId: meta.projectId,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      leafId: meta.leafId,
      profileId: meta.profileId,
      model: meta.model,
      thinking: meta.thinking,
      messages: path.map((e) => e.message),
      branch,
      labels: meta.labels
    }
  }

  /** 切换某条消息的兄弟分支，并把 leaf 落到目标分支的最深处。 */
  switchBranch(sessionId: string, entryId: string, direction: -1 | 1): SessionView {
    const entries = this.entries(sessionId)
    const target = entries.find((e) => e.id === entryId)
    if (target) {
      const siblings = entries.filter((e) => e.parentId === target.parentId).sort((a, b) => a.ts - b.ts)
      const idx = siblings.findIndex((s) => s.id === entryId)
      const next = siblings[idx + direction]
      if (next) this.setLeaf(sessionId, this.deepestLeaf(next.id, entries))
    }
    return this.view(sessionId)
  }

  fork(sessionId: string, messageId: string): SessionView {
    this.setLeaf(sessionId, messageId)
    return this.view(sessionId)
  }

  /** 在编辑器中切换工作目录后，同步会话 cwd。 */
  setCwd(sessionId: string, cwd: string): void {
    this.updateMeta(sessionId, (meta) => {
      meta.cwd = cwd
    })
  }

  /** 迁移或移动会话时更新所属项目。 */
  setProject(sessionId: string, projectId: string | undefined): void {
    this.updateMeta(sessionId, (meta) => {
      meta.projectId = projectId
    })
  }

  private deepestLeaf(startId: string, entries: SessionEntry[]): string {
    const kidsOf = new Map<string | null, SessionEntry[]>()
    for (const e of entries) {
      const list = kidsOf.get(e.parentId) ?? []
      list.push(e)
      kidsOf.set(e.parentId, list)
    }
    let current = startId
    for (let guard = 0; guard < 5000; guard++) {
      const kids = kidsOf.get(current)
      if (!kids?.length) return current
      kids.sort((a, b) => a.ts - b.ts)
      current = kids[kids.length - 1].id
    }
    return current
  }

  private pathEntries(leafId: string | null, byId: Map<string, SessionEntry>): SessionEntry[] {
    const out: SessionEntry[] = []
    let cursor = leafId
    const seen = new Set<string>()
    while (cursor) {
      if (seen.has(cursor)) break
      seen.add(cursor)
      const entry = byId.get(cursor)
      if (!entry) break
      out.push(entry)
      cursor = entry.parentId
    }
    return out.reverse()
  }

  private pathMessages(meta: SessionMeta, entries: SessionEntry[]): Message[] {
    const byId = new Map(entries.map((e) => [e.id, e]))
    return this.pathEntries(meta.leafId, byId).map((e) => e.message)
  }

  private writeMeta(meta: SessionMeta): void {
    const file = this.metaFile(meta.id)
    atomicWriteFile(file, JSON.stringify(meta, null, 2))
    try {
      this.cacheSet(this.metaCache, meta.id, { stat: this.statOf(file), meta }, SessionStore.META_CACHE_MAX)
    } catch {
      // 文件已成功落盘；缓存读取失败不能让调用方误以为事务失败。
      this.metaCache.delete(meta.id)
    }
  }
}
