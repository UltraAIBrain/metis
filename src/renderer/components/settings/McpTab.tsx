import { useEffect, useState } from 'react'
import { store, useSlice } from '../../store'

/**
 * MCP 设置页：与插件页分离——MCP 是外部 server（stdio/HTTP/SSE），
 * 有独立的信任门控、OAuth 授权与 sampling 策略，配置分用户级/项目级两层，
 * 与"用户显式安装的本地插件"职责不同。
 */
export function McpTab(): JSX.Element {
  const session = useSlice((s) => s.session)
  const [mcp, setMcp] = useState<import('@shared/types').McpServerStatus[]>([])
  const [mcpBusy, setMcpBusy] = useState(false)

  useEffect(() => {
    void store.mcpStatus().then(setMcp)
  }, [session?.id, session?.cwd])

  const reloadMcp = async (): Promise<void> => {
    setMcpBusy(true)
    setMcp(await store.mcpStatus(true))
    setMcpBusy(false)
  }

  return (
    <>
      <div className="field">
        <label>MCP Servers</label>
        {mcp.length ? (
          <div className="plugin-list">
            {mcp.map((server) => (
              <div className={`plugin-item ${server.error ? 'off' : ''}`} key={server.name}>
                <div className="plugin-head">
                  <span className="plugin-name">{server.name}</span>
                  <span className="plugin-ver">
                    {server.error
                      ? '连接失败'
                      : `${server.transport.toUpperCase()} · ${server.tools.length} 工具${
                          server.resources ? ` · ${server.resources} 资源` : ''
                        }${server.prompts ? ` · ${server.prompts} 提示词` : ''}`}
                  </span>
                </div>
                {server.tools.length > 0 && (
                  <div className="plugin-tools">
                    {server.tools.map((tool) => (
                      <code key={tool}>{tool}</code>
                    ))}
                  </div>
                )}
                {server.error && <div className="plugin-error">{server.error}</div>}
                {server.authUrl && (
                  <div className="plugin-error">
                    <a href={server.authUrl} target="_blank" rel="noreferrer">
                      打开 OAuth 授权页面
                    </a>
                    {' · '}
                    <button
                      className="link-btn"
                      type="button"
                      disabled={mcpBusy}
                      onClick={() => {
                        setMcpBusy(true)
                        void store
                          .authorizeMcp(server.name)
                          .then((ok) => {
                            if (ok) return store.mcpStatus(true)
                            return undefined
                          })
                          .then((next) => {
                            if (next) setMcp(next)
                          })
                          .finally(() => setMcpBusy(false))
                      }}
                    >
                      我已完成授权
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="field-hint">
            还没有 MCP server。用户级配置：<code>~/.metis/mcp.json</code>；项目级：<code>.metis/mcp.json</code>（需信任项目）。
          </p>
        )}
        <div className="plugin-actions">
          <button className="link-btn" type="button" disabled={mcpBusy} onClick={() => void reloadMcp()}>
            {mcpBusy ? '正在重连…' : '重新加载 MCP'}
          </button>
        </div>
      </div>

      <div className="field">
        <label>怎么配</label>
        <p className="field-hint">
          MCP server 由 <code>~/.metis/mcp.json</code>（用户级）与 <code>.metis/mcp.json</code>（项目级，
          需先信任项目）声明，支持 stdio / streamable HTTP / 旧版 SSE 三种传输。server 的工具以
          <code> mcp__server__tool</code> 进入工具清单；反向的 sampling / elicitation 请求按
          设置 → 运行 的策略把关。单个 server 连接失败只降级它自己。
        </p>
      </div>
    </>
  )
}
