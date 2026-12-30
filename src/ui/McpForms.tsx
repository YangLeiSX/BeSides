import { useEffect, useState } from 'react'
import { api, type McpServerConfig } from '../core/ipc'
import { formatEnvLines, parseEnvLines } from '../core/mcp-env'
import { parseArgsInput } from '../core/mcp-args'
import { formatHeaderLines, parseHeaderLines } from '../core/mcp-headers'
import { IS_ANDROID } from '../core/platform'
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
  const [env, setEnv] = useState('')

  const submit = async () => {
    const cleanId = id.trim()
    const cleanName = name.trim()
    if (!cleanId || !cleanName) return
    const transport: McpServerConfig['transport'] =
      kind === 'http'
        ? { type: 'http', url, headers: parseHeaderLines(headers) }
        : {
            type: 'stdio',
            command,
            args: parseArgsInput(args),
            env: parseEnvLines(env),
          }
    await api.saveServer({ id: cleanId, name: cleanName, enabled: true, transport })
    setId('')
    setName('')
    setHeaders('')
    setEnv('')
    await onAdded()
  }

  return (
    <div className="mcp-form">
      <div className="provider-grid">
        <Field label="ID" hint="用于工具命名空间，最长 64 字符；建议使用字母、数字、_ 或 -">
          <input
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="my-server"
            maxLength={64}
          />
        </Field>
        <Field label="名称">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="显示名称" />
        </Field>
        <Field label="类型">
          <select value={kind} onChange={(e) => setKind(e.target.value as 'http' | 'stdio')}>
            <option value="http">HTTP / SSE</option>
            {!IS_ANDROID && <option value="stdio">STDIO</option>}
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
        <>
          <div className="provider-grid">
            <Field label="命令">
              <input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="uvx 或绝对路径"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </Field>
            <Field label="参数">
              <input
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder="--from pkg tool"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </Field>
          </div>
          <Field
            label="环境变量"
            hint="每行一个 KEY=VALUE，例如 API_KEY=...；传给 STDIO 子进程，值会明文保存在本机。"
          >
            <textarea
              rows={3}
              value={env}
              onChange={(e) => setEnv(e.target.value)}
              placeholder={'API_KEY=...\nBASE_URL=https://...'}
            />
          </Field>
        </>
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

export function EnvEditor({ server, onSaved }: { server: McpServerConfig; onSaved: () => Promise<void> | void }) {
  const envKey = server.transport.type === 'stdio' ? JSON.stringify(server.transport.env ?? {}) : ''
  const [text, setText] = useState(
    server.transport.type === 'stdio' ? formatEnvLines(server.transport.env) : '',
  )
  const [saved, setSaved] = useState(false)

  // Re-sync the editor when the saved env changes out from under it (the
  // parent refreshes after every save elsewhere); `envKey` is the identity.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    setText(server.transport.type === 'stdio' ? formatEnvLines(server.transport.env) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envKey])
  /* eslint-enable react-hooks/set-state-in-effect */

  if (server.transport.type !== 'stdio') return null

  const save = async () => {
    if (server.transport.type !== 'stdio') return
    await api.saveServer({
      ...server,
      transport: { ...server.transport, env: parseEnvLines(text) },
    })
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1600)
    await onSaved()
  }

  return (
    <div className="header-editor">
      <Field
        label="环境变量"
        hint="每行一个 KEY=VALUE。保存后会清空旧的 MCP 会话并重新握手；值会明文保存在本机。"
      >
        <textarea
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={'API_KEY=...\nBASE_URL=https://...'}
        />
      </Field>
      <div className="form-actions">
        <button className="btn primary" onClick={() => void save()}>
          <Icon name={saved ? 'check' : 'link'} size={15} /> {saved ? '已保存' : '保存环境变量'}
        </button>
      </div>
    </div>
  )
}
