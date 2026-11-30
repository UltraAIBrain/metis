import { memo, useEffect, useRef, useState } from 'react'
import type { WebviewTag } from 'electron'
import type { DirEntry, SessionView } from '@shared/types'
import { store } from '../../store'
import { baseName } from '../../util'
import { RowIcon } from '../../file-icons'
import { DiffView } from '../DiffView'
import { Markdown } from '../Markdown'

/**
 * 面板内嵌工作空间：目录树懒加载（每层一个 IPC），点文件打开内容预览
 * （markdown 渲染 / HTML 经本地静态服务器在 webview 中渲染 / 源码文本 /
 * 文档与图片引导系统打开），也可切换看对 HEAD 的 diff。
 * 浏览状态（目录缓存 / 展开项 / 选中文件 / 预览内容 / 页签）按会话存在模块级快照里：
 * 切会话或收起面板后回来，文件预览不该被清空重来。
 */

type Entries = DirEntry[] | 'loading' | 'error'

/** 一个会话的工作空间浏览状态快照 */
interface FilesSnapshot {
  dirs: Record<string, Entries>
  expanded: Set<string>
  selected: string | null
  view: 'preview' | 'source' | 'diff'
  preview: { loading: boolean; text: string | null; tooLarge: boolean } | null
  htmlUrl: string | null
  diff: { text: string; loading: boolean }
}

/** 会话 id → 上次离开时的浏览状态（内存态，不落盘） */
const snapshots = new Map<string, FilesSnapshot>()
/** 最多记住最近这么多个会话的浏览状态：预览正文可能有 256KB，避免长跑后无界增长 */
const MAX_SNAPSHOTS = 30

function rememberSnapshot(id: string, snap: FilesSnapshot): void {
  // 重新插入以刷新「最近使用」顺序
  snapshots.delete(id)
  snapshots.set(id, snap)
  while (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value
    if (oldest === undefined) break
    snapshots.delete(oldest)
  }
}

type PreviewKind = 'md' | 'html' | 'text' | 'image' | 'doc'

const MD_RE = /\.(md|markdown)$/i
const HTML_RE = /\.(html?|xhtml)$/i
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i
const DOC_RE = /\.(pdf|docx?|xlsx?|pptx?|zip|7z|rar|gz|exe|dll|woff2?|ttf|otf|mp4|mp3|wav|avi|mov)$/i

function previewKind(rel: string): PreviewKind {
  if (MD_RE.test(rel)) return 'md'
  if (HTML_RE.test(rel)) return 'html'
  if (IMAGE_RE.test(rel)) return 'image'
  if (DOC_RE.test(rel)) return 'doc'
  return 'text'
}

const KIND_LABEL: Record<PreviewKind, string> = {
  md: 'Markdown 文档',
  html: 'HTML 页面',
  text: '文本 / 源代码',
  image: '图片',
  doc: '文档（应用内不解析）'
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

const joinRel = (dir: string, name: string): string => (dir === '' ? name : `${dir}/${name}`)

export const FilesPane = memo(function FilesPane({
  session,
  target
}: {
  session: SessionView
  /** 产物定位请求：nonce 变化时展开祖先目录并选中该文件 */
  target?: { rel: string; nonce: number }
}): JSX.Element {
  const sessionId = session.id
  const [dirs, setDirs] = useState<Record<string, Entries>>({ '': 'loading' })
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<'preview' | 'source' | 'diff'>('preview')
  const [preview, setPreview] = useState<{ loading: boolean; text: string | null; tooLarge: boolean } | null>(null)
  /** HTML 渲染预览：本地回环静态服务器地址（webview 加载，相对资源可解析） */
  const [htmlUrl, setHtmlUrl] = useState<string | null>(null)
  const htmlRef = useRef<WebviewTag | null>(null)
  const [diff, setDiff] = useState<{ text: string; loading: boolean }>({ text: '', loading: false })
  const reqRef = useRef(0)
  const diffRequest = useRef(0)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  /** 每次渲染记录当前值：切会话/卸载时的清理函数拿它落快照（闭包里拿不到最新 state） */
  const latest = useRef<FilesSnapshot>({ dirs, expanded, selected, view, preview, htmlUrl, diff })
  latest.current = { dirs, expanded, selected, view, preview, htmlUrl, diff }

  /** 读根目录：首次进入会话、或快照里没有可用根目录时补一次 */
  const fetchRoot = (id: number, sid: string): void => {
    store
      .fetchDir(sid, '')
      .then((list) => {
        if (reqRef.current !== id || sessionRef.current !== sid) return
        setDirs((d) => ({ ...d, '': list }))
      })
      .catch((err) => {
        if (reqRef.current !== id || sessionRef.current !== sid) return
        setDirs((d) => ({ ...d, '': 'error' }))
        store.notify('error', `读取目录失败：${(err as Error).message}`)
      })
  }

  // 切会话 / 收起面板（卸载）前把本会话的浏览状态存起来，回来时原样恢复
  useEffect(() => {
    const id = sessionId
    return () => {
      rememberSnapshot(id, latest.current)
    }
  }, [sessionId])

  useEffect(() => {
    const id = ++reqRef.current
    diffRequest.current++
    const saved = snapshots.get(sessionId)
    if (saved) {
      setDirs(saved.dirs)
      setExpanded(saved.expanded)
      setSelected(saved.selected)
      setView(saved.view)
      setPreview(saved.preview)
      setHtmlUrl(saved.htmlUrl)
      setDiff(saved.diff)
      // 快照是在读取中途存下的（根目录还没落地）就补读一次，其余目录沿用缓存
      if (!saved.dirs[''] || saved.dirs[''] === 'loading' || saved.dirs[''] === 'error') fetchRoot(id, sessionId)
      return () => {
        reqRef.current++
        diffRequest.current++
      }
    }
    setDirs({ '': 'loading' })
    setExpanded(new Set(['']))
    setSelected(null)
    setPreview(null)
    setHtmlUrl(null)
    setView('preview')
    setDiff({ text: '', loading: false })
    fetchRoot(id, sessionId)
    return () => {
      reqRef.current++
      diffRequest.current++
    }
  }, [sessionId])

  const toggleDir = (rel: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(rel)) next.delete(rel)
      else next.add(rel)
      return next
    })
    void loadDir(rel)
  }

  /** 读取一层目录（已缓存则直接返回；定位产物时要按祖先逐层展开，所以返回 Promise）。
      force = 跳过缓存强制重读：agent 刚写入的文件不在旧列表里 */
  const loadDir = (rel: string, force = false): Promise<void> => {
    // 'error' 状态不缓存拦截：一次 IPC 失败不能让该目录永远无法重试
    if (!force && dirs[rel] && dirs[rel] !== 'error') return Promise.resolve()
    const request = reqRef.current
    setDirs((d) => ({ ...d, [rel]: 'loading' }))
    return store
      .fetchDir(sessionId, rel)
      .then((list) => {
        if (request !== reqRef.current || sessionRef.current !== sessionId) return
        setDirs((d) => ({ ...d, [rel]: list }))
      })
      .catch((err) => {
        if (request !== reqRef.current || sessionRef.current !== sessionId) return
        setDirs((d) => ({ ...d, [rel]: 'error' }))
        store.notify('error', `读取目录失败：${(err as Error).message}`)
      })
  }

  const loadFile = async (rel: string, forcePreview = false): Promise<void> => {
    setSelected(rel)
    setHtmlUrl(null)
    const kind = previewKind(rel)
    // 仅首次展开默认「预览」；在文件间切换时保留用户所在的页签（否则 diff 视图会被顶回）。
    // 「源码」只对 HTML 有意义：切到别的文件要回到预览，否则页签全灭、内容落进兜底分支
    if (forcePreview || selected === null || (view === 'source' && kind !== 'html')) setView('preview')

    // 预览：markdown / 文本读内容；HTML 走静态服务器渲染；图片与文档类不解析，引导系统打开
    if (kind === 'md' || kind === 'text' || kind === 'html') {
      setPreview({ loading: true, text: null, tooLarge: false })
    } else {
      setPreview({ loading: false, text: null, tooLarge: false })
    }

    // diff 仍然并行拉取（切到「变更」页签时无需再等）
    const request = ++diffRequest.current
    setDiff({ text: '', loading: true })
    store
      .fetchDiff(sessionId, rel)
      .then((text) => {
        if (request !== diffRequest.current || sessionRef.current !== sessionId) return
        setDiff({ text, loading: false })
      })
      .catch(() => {
        if (request !== diffRequest.current || sessionRef.current !== sessionId) return
        setDiff({ text: '', loading: false })
      })

    if (kind === 'html') {
      // 渲染地址与源码文本并行取：预览页签用 webview 渲染，源码页签用 text；
      // 静态服务器不可用（url 为 null）时自动回退为源码文本预览
      const [url, file] = await Promise.all([store.previewUrl(sessionId, rel), store.readFile(sessionId, rel)])
      if (request !== diffRequest.current || sessionRef.current !== sessionId) return
      setHtmlUrl(url)
      setPreview({ loading: false, text: file?.text ?? null, tooLarge: !file })
      return
    }
    if (kind !== 'md' && kind !== 'text') return
    try {
      const file = await store.readFile(sessionId, rel)
      if (request !== diffRequest.current || sessionRef.current !== sessionId) return
      if (!file) {
        // fsRead 对超过 256KB 或含 NUL（二进制）的文件返回 null
        setPreview({ loading: false, text: null, tooLarge: true })
        return
      }
      setPreview({ loading: false, text: file.text, tooLarge: false })
    } catch {
      if (request !== diffRequest.current || sessionRef.current !== sessionId) return
      setPreview({ loading: false, text: null, tooLarge: false })
      store.notify('error', '读取文件失败')
    }
  }

  const selectFile = async (rel: string): Promise<void> => {
    if (selected === rel) {
      // 再点一次收起
      setSelected(null)
      setPreview(null)
      setHtmlUrl(null)
      setDiff({ text: '', loading: false })
      return
    }
    await loadFile(rel)
  }

  /** 面板发来的产物定位：逐层展开祖先目录后选中文件（与点击的区别是不做折叠切换） */
  const revealPath = async (rel: string): Promise<void> => {
    const parts = rel.split('/').filter(Boolean)
    const ancestors = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
    if (ancestors.length) setExpanded((prev) => new Set([...prev, ...ancestors]))
    // 祖先目录可继续用缓存，但目标文件的父目录必须强制重读：
    // 常驻挂载后新写的文件不在旧列表里，缓存命中会让树上既没有该行也没有高亮
    for (const dir of ancestors.slice(0, -1)) await loadDir(dir)
    await loadDir(ancestors.length ? ancestors[ancestors.length - 1] : '', true)
    await loadFile(rel, true)
  }

  /** 整树强制重读：清空目录缓存后依次重读根目录与当前展开的目录（新文件、已删文件都要刷新） */
  const refreshTree = async (): Promise<void> => {
    const keep = [...expanded]
    setDirs({})
    await loadDir('', true)
    for (const dir of keep) if (dir) await loadDir(dir, true)
  }

  useEffect(() => {
    if (!target) return
    // 工具参数里的 Windows 反斜杠与 ./ 前缀要归一成文件树的相对路径，否则定位不到行
    const rel = target.rel.replace(/\\/g, '/').replace(/^\.\//, '')
    void revealPath(rel)
    // 只按请求序号触发：同一条定位不该因为重渲染而重放
  }, [target?.nonce])

  const renderRows = (dirRel: string, depth: number): JSX.Element[] => {
    const entries = dirs[dirRel]
    if (entries === 'loading') {
      return [
        <div key={`${dirRel}#loading`} className="panel-empty" style={{ paddingLeft: 18 + depth * 14 }}>
          读取中…
        </div>
      ]
    }
    if (entries === 'error') {
      return [
        <div key={`${dirRel}#error`} className="panel-empty" style={{ paddingLeft: 18 + depth * 14 }}>
          读取失败
        </div>
      ]
    }
    if (!entries?.length) {
      return [
        <div key={`${dirRel}#empty`} className="panel-empty" style={{ paddingLeft: 18 + depth * 14 }}>
          空目录
        </div>
      ]
    }
    return entries.map((e) => {
      const rel = joinRel(dirRel, e.name)
      if (e.kind === 'dir') {
        const open = expanded.has(rel)
        return (
          <div key={rel}>
            <button className="tree-row" type="button" style={{ paddingLeft: 10 + depth * 14 }} onClick={() => toggleDir(rel)}>
              <span className={`chev ${open ? 'open' : ''}`}>▸</span>
              <RowIcon name={e.name} isDir open={open} />
              <span className="tree-name">{e.name}</span>
            </button>
            {open && renderRows(rel, depth + 1)}
          </div>
        )
      }
      return (
        <button
          key={rel}
          className={`tree-row ${selected === rel ? 'tree-selected' : ''}`}
          type="button"
          title={rel}
          style={{ paddingLeft: 10 + depth * 14 + 14 }}
          onClick={() => void selectFile(rel)}
        >
          <RowIcon name={e.name} isDir={false} />
          <span className="tree-name">{e.name}</span>
          <span className="tree-size">{formatSize(e.size)}</span>
        </button>
      )
    })
  }

  return (
    <div className={`panel-pane pane-files ${selected ? 'pane-has-file' : 'pane-solo'}`}>
      <div className="pane-tree">
        <div className="tree-root" title={session.cwd}>
          <span className="tree-root-name">{baseName(session.cwd) || session.cwd}</span>
          {/* 常驻挂载后树不会自己长出新文件：给一个手动的整树重读入口 */}
          <button className="tree-refresh" type="button" title="重新读取目录（显示新写入的文件）" onClick={() => void refreshTree()}>
            ↻
          </button>
        </div>
        {renderRows('', 0)}
      </div>

      {selected && (
        <div className="pane-file">
          {/* 头部拆两行：文件名 + 操作按钮、页签。并排布局下预览列较窄，
              单行放不下名称与全部按钮，窄面板回退为上下排列时同样适用 */}
          <div className="pane-file-head">
            <span className="panel-file-name" title={selected}>
              {selected}
            </span>
            <div className="pane-file-actions">
              {HTML_RE.test(selected) && view !== 'diff' && (
                <button
                  className="pane-btn"
                  type="button"
                  title="重新加载预览（文件改动后刷新）"
                  onClick={() => {
                    const wv = htmlRef.current
                    if (wv && htmlUrl) wv.reload?.()
                  }}
                >
                  ↻
                </button>
              )}
              <button className="pane-btn" type="button" onClick={() => void store.openWorkspaceFile(sessionId, selected)}>
                系统打开
              </button>
              <button className="pane-btn" type="button" onClick={() => void selectFile(selected)}>
                收起
              </button>
            </div>
          </div>
          <div className="pane-file-tabs">
            <div className="pane-seg" role="tablist">
              <button
                className={`pane-seg-btn ${view === 'preview' ? 'active' : ''}`}
                type="button"
                onClick={() => setView('preview')}
              >
                预览
              </button>
              <button
                className={`pane-seg-btn ${view === 'diff' ? 'active' : ''}`}
                type="button"
                onClick={() => setView('diff')}
              >
                变更
              </button>
              {HTML_RE.test(selected) && (
                <button
                  className={`pane-seg-btn ${view === 'source' ? 'active' : ''}`}
                  type="button"
                  onClick={() => setView('source')}
                >
                  源码
                </button>
              )}
            </div>
          </div>
          {view === 'diff' ? (
            <div className="panel-diff">
              {diff.loading ? (
                <div className="panel-empty">读取差异…</div>
              ) : diff.text ? (
                <DiffView diff={diff.text} />
              ) : (
                <div className="panel-empty">对 HEAD 无差异（可能是未跟踪的新文件）</div>
              )}
            </div>
          ) : view === 'preview' && HTML_RE.test(selected) && htmlUrl ? (
            /* HTML 渲染预览：webview 加载本地回环静态服务器，相对路径资源可解析；
               guest 独立进程 + 沙箱，权限默认全拒（与面板浏览器同一套守卫） */
            <div className="file-html">
              <webview ref={htmlRef} src={htmlUrl} />
            </div>
          ) : (
            <div className="panel-diff file-preview-box">
              {preview?.loading ? (
                <div className="panel-empty">读取文件…</div>
              ) : preview?.text != null ? (
                MD_RE.test(selected) ? (
                  <div className="file-md">
                    <Markdown text={preview.text} />
                  </div>
                ) : (
                  <pre className="file-preview">{preview.text}</pre>
                )
              ) : (
                <div className="panel-empty">
                  {preview?.tooLarge
                    ? '文件超过 256 KB 或含二进制内容，应用内不预览；'
                    : `这是 ${KIND_LABEL[previewKind(selected)]}，`}
                  用「系统打开」查看。
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
})
