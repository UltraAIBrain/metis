import { useState } from 'react'
import { store, useSlice } from '../../store'

const SAMPLE = `// plugin.json
{ "name": "web-tools", "version": "0.1.0",
  "description": "抓取网页正文", "main": "index.js" }

// index.js
module.exports = {
  instructions: '需要查资料时用 fetch_text。',
  tools: [{
    name: 'fetch_text',
    description: '抓取网页并返回纯文本',
    parameters: { type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'] },
    async run(input, ctx) {
      const res = await fetch(input.url, { signal: ctx.signal })
      return { content: await res.text() }
    }
  }]
}`

/** 解析 GitHub 仓库地址（规则与主进程 parseGitHubUrl 一致），仅用于安装确认框展示 */
function parseRepoUrl(raw: string): { owner: string; repo: string; ref?: string; subpath?: string } | null {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    if (!/^(www\.)?github\.com$/i.test(url.hostname)) return null
    const seg = url.pathname.split('/').filter(Boolean)
    if (seg.length < 2) return null
    const info: { owner: string; repo: string; ref?: string; subpath?: string } = {
      owner: seg[0],
      repo: seg[1].replace(/\.git$/i, '')
    }
    if (seg[2] === 'tree' && seg[3]) {
      info.ref = decodeURIComponent(seg[3])
      if (seg.length > 4) info.subpath = seg.slice(4).map(decodeURIComponent).join('/')
    }
    return info
  } catch {
    return null
  }
}

/** 确认框里的来源描述：owner/repo（分支 · 子目录）；解析不了就原样展示完整地址 */
function describeRepo(url: string): string {
  const t = parseRepoUrl(url)
  if (!t) return url
  const bits = [`${t.owner}/${t.repo}`]
  if (t.ref) bits.push(`分支/标签 ${t.ref}`)
  if (t.subpath) bits.push(`子目录 ${t.subpath}`)
  return bits.join(' · ')
}

export function PluginsTab(): JSX.Element {
  const plugins = useSlice((s) => s.plugins)
  const [repoUrl, setRepoUrl] = useState('')
  const [installing, setInstalling] = useState(false)
  const [installError, setInstallError] = useState<string | null>(null)
  /** 安装成功提示：主进程安装后默认停用，引导用户去列表里启用 */
  const [installDone, setInstallDone] = useState(false)
  /** 待确认安装的仓库地址：点安装先进确认，确认后才真正调 IPC */
  const [confirmRepo, setConfirmRepo] = useState<string | null>(null)
  /** 两步卸载：待确认的插件 id */
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  /** 第一步：把地址送进确认框（不直接安装——装了就等于在本机执行插件代码） */
  const requestInstall = (): void => {
    const url = repoUrl.trim()
    if (!url || installing) return
    setInstallError(null)
    setInstallDone(false)
    setConfirmRepo(url)
  }

  const installFromGitHub = async (url: string): Promise<void> => {
    if (!url || installing) return
    setInstalling(true)
    setInstallError(null)
    const err = await store.installPluginFromGitHub(url)
    setInstalling(false)
    setConfirmRepo(null)
    if (err) setInstallError(err)
    else {
      setRepoUrl('')
      setInstallDone(true)
    }
  }

  const remove = async (id: string): Promise<void> => {
    setConfirmRemove(null)
    await store.removePlugin(id)
  }

  return (
    <>
      <div className="field">
        <label>已安装插件</label>
        {plugins.length ? (
          <div className="plugin-list">
            {plugins.map((p) => (
              <div className={`plugin-item ${p.enabled ? '' : 'off'}`} key={p.id}>
                <div className="plugin-head">
                  <span className="plugin-name">{p.name}</span>
                  <span className="plugin-ver">v{p.version}</span>
                  <button
                    className={`switch ${p.enabled ? 'on' : ''}`}
                    type="button"
                    onClick={() => void store.togglePlugin(p.id, !p.enabled)}
                    title={p.enabled ? '停用' : '启用'}
                  >
                    <span className="switch-thumb" />
                  </button>
                  {confirmRemove === p.id ? (
                    <>
                      <button className="link-btn danger" type="button" onClick={() => void remove(p.id)}>
                        确认卸载
                      </button>
                      <button className="link-btn" type="button" onClick={() => setConfirmRemove(null)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button className="link-btn danger" type="button" onClick={() => setConfirmRemove(p.id)}>
                      卸载
                    </button>
                  )}
                </div>
                <div className="plugin-desc">{p.description || '没有描述'}</div>
                {p.tools.length > 0 && (
                  <div className="plugin-tools">
                    {p.tools.map((t) => (
                      <code key={t}>{t}</code>
                    ))}
                  </div>
                )}
                {p.error && <div className="plugin-error">{p.error}</div>}
              </div>
            ))}
          </div>
        ) : (
          <p className="field-hint">还没有安装插件。插件可以给代理加新工具或补充提示词。</p>
        )}

        <div className="plugin-actions">
          <button className="btn-ghost small" type="button" onClick={() => void store.installPlugin('file')}>
            安装插件文件…
          </button>
          <button className="btn-ghost small" type="button" onClick={() => void store.installPlugin('dir')}>
            安装插件目录…
          </button>
          <button className="link-btn" type="button" onClick={() => void store.reloadPlugins()}>
            重新加载
          </button>
          <button className="link-btn" type="button" onClick={() => void store.openPluginsDir()}>
            打开插件目录
          </button>
        </div>
      </div>

      <div className="field">
        <label>从 GitHub 安装</label>
        <div className="plugin-github">
          <input
            value={repoUrl}
            placeholder="https://github.com/owner/repo"
            onChange={(e) => setRepoUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') requestInstall()
            }}
            spellCheck={false}
          />
          <button
            className="btn-ghost small"
            type="button"
            disabled={installing || !repoUrl.trim()}
            onClick={requestInstall}
          >
            {installing ? '安装中…' : '安装'}
          </button>
        </div>
        {confirmRepo && (
          <div className="plugin-item skills-creating">
            <label className="skills-editor-label">确认安装这个插件？</label>
            <div className="plugin-desc">来源：{describeRepo(confirmRepo)}</div>
            <div className="plugin-error">
              插件是本地 JS 代码——安装只是把文件落盘，会在上方列表里以「停用」状态出现，启用后才会被主进程加载执行。只安装可信来源。
            </div>
            <div className="plugin-actions">
              <button
                className="btn-primary"
                type="button"
                disabled={installing}
                onClick={() => void installFromGitHub(confirmRepo)}
              >
                {installing ? '安装中…' : '确认安装'}
              </button>
              <button className="btn-ghost" type="button" onClick={() => setConfirmRepo(null)}>
                取消
              </button>
            </div>
          </div>
        )}
        <p className={`field-hint ${installError ? 'err' : ''}`}>
          {installError ??
            (installDone
              ? '已安装并停用，请在上方列表中启用。'
              : '支持仓库根地址，也支持 /tree/分支/子目录 定位子包。默认取默认分支，仓库里需要有 plugin.json。')}
        </p>
      </div>

      <div className="field">
        <label>插件怎么写</label>
        <p className="field-hint">
          插件是本地 JS 代码——安装只落盘，需在列表里启用后才会被主进程加载执行，只装可信来源。
          它可以用 <code>tools</code> 注册新工具（同样受工作目录守卫约束），也可以用 <code>instructions</code> 给模型补充说明。
        </p>
        <pre className="plugin-sample">{SAMPLE}</pre>
      </div>
    </>
  )
}
