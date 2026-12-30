import { api, type McpServerConfig, type McpToolInfo } from '../core/ipc'
import { LOCAL_TOOLS } from '../core/local-tools'
import { HISTORY_TOOL_SCHEMAS } from '../core/history-tools'
import { IS_ANDROID } from '../core/platform'
import type { Settings } from '../core/settings'
import { AddMcpForm, EnvEditor, HeaderEditor } from '../ui/McpForms'
import { Section } from '../ui/Form'
import { Icon } from '../ui/Icon'

function maskTransport(transport: McpServerConfig['transport']): unknown {
  const mask = (values: Record<string, string> | undefined) =>
    Object.fromEntries(
      Object.entries(values ?? {}).map(([key, value]) => [key, value ? '***' : '']),
    )
  if (transport.type === 'stdio') return { ...transport, env: mask(transport.env) }
  return { ...transport, headers: mask(transport.headers) }
}

export function McpPage({
  tools,
  toolErrors,
  servers,
  settings,
  refreshAll,
}: {
  tools: McpToolInfo[]
  toolErrors: Record<string, string>
  servers: McpServerConfig[]
  settings: Settings
  refreshAll: () => Promise<void>
}) {
  const historyTools = settings.enableHistoryTool ? HISTORY_TOOL_SCHEMAS : []
  const toolCount = tools.length + LOCAL_TOOLS.length + historyTools.length
  return (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>MCP 服务</h2>
                <p>
                  {IS_ANDROID
                    ? 'Streamable HTTP，工具名自动按服务命名空间隔离'
                    : 'Streamable HTTP 与 STDIO，工具名自动按服务命名空间隔离'}
                </p>
              </div>

              <Section
                title={`工具 · ${toolCount}`}
                desc="本地与历史工具始终可用，MCP 工具按服务命名空间隔离"
                actions={
                  <button className="btn" onClick={() => void refreshAll()}>
                    <Icon name="refresh" size={15} /> 刷新
                  </button>
                }
              >
                <div className="tool-cloud">
                  {LOCAL_TOOLS.map((t) => (
                    <span className="tool-chip local" key={t.name} title={t.description}>
                      <Icon name="spark" size={13} />
                      {t.name}
                    </span>
                  ))}
                  {historyTools.map((t) => (
                    <span className="tool-chip local" key={t.name} title={t.description}>
                      <Icon name="search" size={13} />
                      {t.name}
                    </span>
                  ))}
                  {tools.map((t) => (
                    <span className="tool-chip" key={t.name} title={t.description}>
                      <Icon name="tool" size={13} />
                      {t.name}
                    </span>
                  ))}
                </div>
                {Object.entries(toolErrors).map(([id, message]) => (
                  <div className="alert-row" key={id}>
                    <Icon name="x" size={14} />
                    <div>
                      <strong>{servers.find((s) => s.id === id)?.name ?? id}</strong>
                      <span>{message}</span>
                    </div>
                  </div>
                ))}
                <div className="field-hint">
                  高亮的是内置工具：时间、计算、系统信息，以及历史对话检索；其余工具由 MCP 服务提供。
                </div>
              </Section>

              {servers.map((s) => (
                <section className="section server-card" key={s.id}>
                  <div className="server-head">
                    <span className={`dot${s.enabled ? ' on' : ''}`} />
                    <div className="server-title">
                      <strong>{s.name}</strong>
                      <span>{s.id}</span>
                    </div>
                    <span className="badge">{s.transport.type === 'http' ? 'HTTP' : 'STDIO'}</span>
                    {toolErrors[s.id] && <span className="badge danger-badge">连接失败</span>}
                    <button
                      className={`switch small${s.enabled ? ' on' : ''}`}
                      role="switch"
                      aria-checked={s.enabled}
                      onClick={() => void api.saveServer({ ...s, enabled: !s.enabled }).then(refreshAll)}
                    >
                      <span />
                    </button>
                    <button
                      className="icon-btn danger"
                      aria-label="删除服务"
                      onClick={() => void api.removeServer(s.id).then(refreshAll)}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                  {toolErrors[s.id] && (
                    <div className="server-error">
                      <Icon name="x" size={13} />
                      <span>{toolErrors[s.id]}</span>
                    </div>
                  )}
                  <details className="server-details">
                    <summary>传输配置、Headers 与环境变量</summary>
                    <div className="server-detail-body">
                      <pre>{JSON.stringify(maskTransport(s.transport), null, 2)}</pre>
                      <HeaderEditor server={s} onSaved={refreshAll} />
                      <EnvEditor server={s} onSaved={refreshAll} />
                    </div>
                  </details>
                </section>
              ))}

              <Section
                title="添加 MCP 服务"
                desc={IS_ANDROID ? 'HTTP 端点（Android 不支持本地 STDIO 进程）' : 'HTTP 端点或本地 STDIO 命令'}
              >
                <AddMcpForm onAdded={refreshAll} />
              </Section>
            </div>
          </div>
  )
}
