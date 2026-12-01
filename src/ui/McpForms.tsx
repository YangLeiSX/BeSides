import { useEffect, useState } from 'react'
import { api, type McpServerConfig } from '../core/ipc'
import { formatHeaderLines, parseHeaderLines } from '../core/mcp-headers'
import { Field } from './Form'
import { Icon } from './Icon'

export function AddMcpForm({ onAdded }: { onAdded: () => Promise<void> | void }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'http' | 'stdio'>('http')
  const [url, setUrl] = useState('')
  const [headers, setHeaders] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')

  const submit = async () => {
    if (!id.trim() || !name.trim()) return
    const transport: McpServerConfig['transport'] =
      kind === 'http'
        ? { type: 'http', url, headers: parseHeaderLines(headers) }
        : { type: 'stdio', command, args: args.split(/\s+/).filter(Boolean), env: {} }
    await api.saveServer({ id, name, enabled: true, transport })
    setId('')
    setName('')
    setHeaders('')
    await onAdded()
  }

  return (
    <div className="mcp-form">
      <div className="provider-grid">
        <Field label="ID">
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="my-server" />
        </Field>
        <Field label="名称">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="显示名称" />
        </Field>
        <Field label="类型">
          <select value={kind} onChange={(e) => setKind(e.target.value as 'http' | 'stdio')}>
            <option value="http">HTTP / SSE</option>
            <option value="stdio">STDIO</option>
          </select>
        </Field>
      </div>
      {kind === 'http' ? (
        <>
          <Field label="URL">
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://host/mcp" />
          </Field>
          <Field label="Headers" hint="每行一个，例如 Authorization: Bearer <token>；值会保存在本机。">
            <textarea
              rows={3}
              value={headers}
              onChange={(e) => setHeaders(e.target.value)}
              placeholder={'Authorization: Bearer ...\nX-API-Key: ...'}
            />
          </Field>
        </>
      ) : (
        <div className="provider-grid">
          <Field label="命令">
            <input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="uvx" />
          </Field>
          <Field label="参数">
            <input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--from pkg tool" />
          </Field>
        </div>
      )}
      <div className="form-actions">
        <button className="btn primary" onClick={() => void submit()}>
          <Icon name="plus" size={15} /> 添加服务
        </button>
      </div>
    </div>
  )
}

export function HeaderEditor({ server, onSaved }: { server: McpServerConfig; onSaved: () => Promise<void> | void }) {
  const headersKey = server.transport.type === 'http' ? JSON.stringify(server.transport.headers ?? {}) : ''
  const [text, setText] = useState(
    server.transport.type === 'http' ? formatHeaderLines(server.transport.headers) : '',
  )
  const [saved, setSaved] = useState(false)

  // Re-sync the editor when the saved headers change out from under it (the
  // parent refreshes after every save elsewhere); `headersKey` is the identity.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    setText(server.transport.type === 'http' ? formatHeaderLines(server.transport.headers) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headersKey])
  /* eslint-enable react-hooks/set-state-in-effect */

  if (server.transport.type !== 'http') return null

  const save = async () => {
    if (server.transport.type !== 'http') return
    await api.saveServer({
      ...server,
      transport: { ...server.transport, headers: parseHeaderLines(text) },
    })
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1600)
    await onSaved()
  }

  return (
    <div className="header-editor">
      <Field label="Headers" hint="每行一个 Key: Value。保存后会清空旧的 MCP 会话并重新握手。">
        <textarea
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={'Authorization: Bearer ...\nX-API-Key: ...'}
        />
      </Field>
      <div className="form-actions">
        <button className="btn primary" onClick={() => void save()}>
          <Icon name={saved ? 'check' : 'link'} size={15} /> {saved ? '已保存' : '保存 Headers'}
        </button>
      </div>
    </div>
  )
}
