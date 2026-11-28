import { useCallback, useEffect, useRef, useState } from 'react'
import { chunkText, embedTexts } from './core/kb'
import {
  api,
  type Conversation,
  type KnowledgeBase,
  type McpServerConfig,
  type McpToolInfo,
} from './core/ipc'
import { buildMemoryXml, MEMORY_TYPES, type MemoryEntry, type MemoryType } from './core/memory'
import { runMemoryPipeline } from './core/memory-pipeline'
import { adapters, type ProviderConfig } from './core/providers'
import type { ChatRequest, Message, StreamEvent, ToolSchema } from './core/types'

type Page = 'chat' | 'settings' | 'mcp' | 'kb' | 'memory'

interface ProviderSetting extends ProviderConfig {
  model: string
}
interface Settings {
  providers: ProviderSetting[]
  activeId: string
  systemPrompt: string
  embedding: { baseUrl: string; apiKey: string; model: string }
  envPath: string
  mineruBaseUrl: string
  providerTools: string[]
  enableMemory: boolean
}

const DEFAULT_SETTINGS: Settings = {
  providers: [],
  activeId: '',
  systemPrompt: '',
  embedding: { baseUrl: '', apiKey: '', model: 'bge-m3' },
  envPath: 'D:\\Sides\\.env',
  mineruBaseUrl: 'http://127.0.0.1:7860/',
  providerTools: [],
  enableMemory: true,
}

const STORAGE_KEY = 'besides.settings.v1'
const uid = () => (globalThis.crypto?.randomUUID?.() ?? String(Date.now() + Math.random()))

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {
    // ignore
  }
  return DEFAULT_SETTINGS
}

function maskTransport(transport: McpServerConfig['transport']): unknown {
  if (transport.type === 'stdio') return transport
  const headers = Object.fromEntries(
    Object.entries(transport.headers ?? {}).map(([key, value]) => [key, value ? '***' : '']),
  )
  return { ...transport, headers }
}

function resultText(value: unknown): string {
  if (value && typeof value === 'object') {
    const v = value as {
      content?: Array<{ text?: string }>
      result?: { content?: Array<{ text?: string }> }
    }
    const parts = v.content ?? v.result?.content
    if (Array.isArray(parts)) {
      return parts.map((p) => p.text ?? '').join('\n') || JSON.stringify(value)
    }
  }
  return JSON.stringify(value)
}

export default function App() {
  const [page, setPage] = useState<Page>('chat')
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [tools, setTools] = useState<McpToolInfo[]>([])
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>([])
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [activeBase, setActiveBase] = useState(0)
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [kbSearch, setKbSearch] = useState('')
  const [kbHits, setKbHits] = useState<Array<{ text: string; filename: string; score: number }>>([])
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState('')
  const bootstrapped = useRef(false)
  const autoSent = useRef(false)
  const autoLogged = useRef(false)
  const kbRan = useRef(false)
  const mcpRan = useRef(false)

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  }, [settings])

  const refreshAll = useCallback(async () => {
    try {
      const [cs, ts, ms, bs, ss] = await Promise.all([
        api.listConversations(),
        api.listTools(),
        api.listMemories(),
        api.listBases(),
        api.listServers(),
      ])
      setConversations(cs)
      setTools(ts)
      setMemories(ms)
      setBases(bs)
      setServers(ss)
    } catch (e) {
      setError(String(e))
    }
  }, [])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  const openConversation = async (id: string) => {
    setActiveId(id)
    const raw = await api.getConversation(id)
    setMessages(raw ? (JSON.parse(raw) as Message[]) : [])
  }

  const newConversation = () => {
    setActiveId('')
    setMessages([])
    setPage('chat')
  }

  const deleteConversation = async (id: string) => {
    await api.deleteConversation(id)
    if (id === activeId) {
      setActiveId('')
      setMessages([])
    }
    setConversations(await api.listConversations())
  }

  const send = async () => {
    const text = input.trim()
    if (!text || busy) return
    const provider = settings.providers.find((p) => p.id === settings.activeId)
    if (!provider) {
      setError('请先在设置中配置并选择一个模型供应商')
      return
    }
    if (!provider.model.trim()) {
      setError('当前供应商没有填写模型 ID，请在设置中补全')
      return
    }
    const userMessage: Message = {
      id: uid(),
      role: 'user',
      parts: [{ type: 'text', text }],
      createdAt: Date.now(),
    }
    let convo: Message[] = [...messages, userMessage]
    let ok = true
    const targetId = activeId || uid()
    setMessages(convo)
    setInput('')
    setBusy(true)
    setError('')
    try {
      const toolSchemas: ToolSchema[] = tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema as Record<string, unknown>,
      }))
      for (const type of settings.providerTools) {
        toolSchemas.push({
          name: `provider:${type}`,
          description: `供应商原生工具 ${type}`,
          parameters: { type: 'object', properties: {} },
          providerTool: { type },
        })
      }
      if (activeBase) {
        toolSchemas.push({
          name: 'query_knowledge_base',
          description: '检索知识库中的相关片段',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        })
      }
      const memoryXml = buildMemoryXml(memories as unknown as MemoryEntry[])
      const systemText = [settings.systemPrompt, memoryXml].filter(Boolean).join('\n')

      for (let step = 0; step < 8; step += 1) {
        const requestMessages: Message[] =
          step === 0 && systemText
            ? [
                {
                  id: 'system',
                  role: 'system',
                  parts: [{ type: 'text', text: systemText }],
                  createdAt: 0,
                },
                ...convo,
              ]
            : convo
        const request: ChatRequest = {
          model: provider.model,
          messages: requestMessages,
          tools: toolSchemas.length ? toolSchemas : undefined,
        }
        const generator = adapters[provider.protocol].stream(request, provider)
        let answer = ''
        let streamError = ''
        const calls: Array<{ id: string; name: string; args: unknown }> = []
        for await (const event of generator as AsyncGenerator<StreamEvent>) {
          if (event.type === 'text_delta') {
            answer += event.text
            setMessages([
              ...convo,
              {
                id: 'streaming',
                role: 'assistant',
                parts: [{ type: 'text', text: answer }],
                createdAt: Date.now(),
              },
            ])
          } else if (event.type === 'tool_call') {
            calls.push({ id: event.id, name: event.name, args: event.args })
          } else if (event.type === 'error') {
            streamError = event.message
            setError(event.message)
          }
        }
        if (streamError && !answer && calls.length === 0) {
          // Never persist a fake empty assistant turn for a failed request.
          ok = false
          break
        }
        if (calls.length === 0) {
          convo = [
            ...convo,
            { id: uid(), role: 'assistant', parts: [{ type: 'text', text: answer }], createdAt: Date.now() },
          ]
          setMessages(convo)
          break
        }
        convo = [
          ...convo,
          {
            id: uid(),
            role: 'assistant',
            parts: [
              { type: 'text', text: answer },
              ...calls.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, args: c.args })),
            ],
            createdAt: Date.now(),
          },
        ]
        for (const call of calls) {
          let content = 'unknown tool'
          let isError = false
          try {
            if (call.name === 'query_knowledge_base') {
              const query = String((call.args as { query?: string })?.query ?? '')
              const vector = (await embedTexts([query], settings.embedding))[0] ?? []
              const hits = await api.searchBase(activeBase, vector, 5)
              content = JSON.stringify(hits)
            } else {
              const tool = tools.find((t) => t.name === call.name)
              if (tool) {
                const result = await api.callTool(tool.serverId, tool.remoteName, call.args as Record<string, unknown>)
                content = resultText(result)
              }
            }
          } catch (e) {
            isError = true
            content = `tool error: ${String(e)}`
          }
          convo = [
            ...convo,
            {
              id: uid(),
              role: 'tool',
              parts: [{ type: 'tool_result', id: call.id, name: call.name, content, isError }],
              createdAt: Date.now(),
            },
          ]
        }
        setMessages(convo)
      }
      const last = convo[convo.length - 1]
      if (last?.role === 'tool') {
        convo = [
          ...convo,
          {
            id: uid(),
            role: 'assistant',
            parts: [{ type: 'text', text: '已达到工具调用步数上限，停止继续调用。' }],
            createdAt: Date.now(),
          },
        ]
        setMessages(convo)
      }
    } catch (e) {
      ok = false
      setError(String(e))
    } finally {
      if (!activeId) setActiveId(targetId)
      try {
        await api.saveConversation(targetId, text.slice(0, 30), JSON.stringify(convo))
        setConversations(await api.listConversations())
      } catch (e) {
        setError(`会话保存失败: ${String(e)}`)
      }
      if (ok && settings.enableMemory) {
        void runMemoryPipeline(convo, provider, provider.model)
          .then(() => refreshAll())
          .catch((e) => setError(`记忆整理失败: ${String(e)}`))
      }
      setBusy(false)
    }
  }

  const loadEnv = async (silent = false) => {
    try {
      const env = await api.loadEnv(settings.envPath)
      const baseUrl = (env.LLM_BASE_URL ?? '').trim()
      const model = (env.LLM_MODEL_ID ?? '').trim()
      if (!baseUrl || !model) {
        throw new Error('.env 缺少 LLM_BASE_URL 或 LLM_MODEL_ID')
      }
      const provider: ProviderSetting = {
        id: 'env-llm',
        name: `Env · ${model}`,
        protocol: 'openai-chat',
        baseUrl,
        apiKey: (env.LLM_API_KEY ?? '').trim(),
        models: [model],
        model,
      }
      setSettings((s) => ({
        ...s,
        providers: [provider, ...s.providers.filter((p) => p.id !== provider.id)],
        activeId: provider.id,
        embedding: {
          baseUrl: env.EMBED_BASE_URL?.trim() || s.embedding.baseUrl,
          apiKey: env.EMBED_API_KEY?.trim() || s.embedding.apiKey,
          model: env.EMBED_MODEL_ID?.trim() || s.embedding.model,
        },
        mineruBaseUrl: env.MINERU_BASE_URL?.trim() || s.mineruBaseUrl,
      }))
      setError('')
      setTestResult(`已从 .env 载入 ${model}`)
      return provider
    } catch (e) {
      if (!silent) setError(`读取 .env 失败：${String(e)}`)
      return null
    }
  }

  // First run: pull the provider from .env so chat works without manual setup.
  useEffect(() => {
    if (bootstrapped.current) return
    bootstrapped.current = true
    if (settings.providers.length === 0) {
      void loadEnv(true)
    } else if (!settings.providers.some((p) => p.id === settings.activeId)) {
      setSettings((s) => ({ ...s, activeId: s.providers[0]?.id ?? '' }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Dev-only end-to-end probe that drives the real send() path:
  //   $env:VITE_BESIDES_SELFTEST='1'; npm run tauri dev
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.activeId || busy || autoSent.current) return
    autoSent.current = true
    setInput('只回复两个字母：ok')
  }, [settings.activeId, busy])

  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (input !== '只回复两个字母：ok' || busy) return
    void send()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, busy])

  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (busy || messages.length < 2 || autoLogged.current) return
    autoLogged.current = true
    void (async () => {
      const last = messages[messages.length - 1]
      const text = last.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
      const conversations = await api.listConversations().catch(() => [])
      const stored = conversations.find((c) => c.id === activeId)
      await api.writeDebugLog(
        'selftest.log',
        [
          `provider=${settings.activeId}`,
          `messages=${messages.length}`,
          `lastRole=${last.role}`,
          `lastText=${JSON.stringify(text.slice(0, 80))}`,
          `savedConversation=${stored ? 'yes' : 'no'}`,
          `error=${error || 'none'}`,
        ].join('\n'),
      )
    })()
  }, [busy, messages, settings.activeId, activeId, error])

  // Dev-only KB probe: real embeddings -> SQLite add -> cosine search -> cleanup.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.embedding.baseUrl || !settings.embedding.model || kbRan.current) return
    kbRan.current = true
    void (async () => {
      const lines: string[] = []
      let baseId = 0
      try {
        baseId = await api.createBase('selftest-kb', settings.embedding.model)
        lines.push(`createBase=${baseId}`)
        const texts = [
          'BeSides 使用 Tauri v2 和 React 构建桌面应用。',
          '知识库使用 bge-m3 远程嵌入模型。',
          'MinerU 负责解析 PDF 与扫描件。',
        ]
        const vectors = await embedTexts(texts, settings.embedding)
        lines.push(`vectors=${vectors.length}x${vectors[0]?.length ?? 0}`)
        const count = await api.addDocument(baseId, 'selftest.txt', texts, vectors)
        lines.push(`addDocument=${count}`)
        const query = (await embedTexts(['嵌入模型是什么'], settings.embedding))[0] ?? []
        const hits = await api.searchBase(baseId, query, 2)
        lines.push(
          `hits=${JSON.stringify(
            hits.map((h) => ({ file: h.filename, score: Number(h.score.toFixed(3)), text: h.text.slice(0, 18) })),
          )}`,
        )
      } catch (e) {
        lines.push(`exception=${String(e)}`)
      } finally {
        if (baseId) {
          try {
            await api.deleteBase(baseId)
            lines.push('cleaned up')
          } catch (e) {
            lines.push(`cleanup failed=${String(e)}`)
          }
        }
      }
      await api.writeDebugLog('selftest-kb.log', lines.join('\n'))
    })()
  }, [settings.embedding])

  // Dev-only MCP probe: register both MinerU servers, list tools, upload one file.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.mineruBaseUrl || mcpRan.current) return
    mcpRan.current = true
    void (async () => {
      const lines: string[] = []
      const base = settings.mineruBaseUrl.replace(/\/+$/, '')
      try {
        await api.saveServer({
          id: 'selftest-gradio',
          name: 'selftest gradio',
          enabled: true,
          transport: { type: 'http', url: `${base}/gradio_api/mcp/`, headers: {} },
        })
        const dir = await api.uploadDir()
        await api.saveServer({
          id: 'selftest-upload',
          name: 'selftest upload',
          enabled: true,
          transport: {
            type: 'stdio',
            command: 'uvx',
            args: ['--from', 'gradio[mcp]', 'gradio', 'upload-mcp', `${base}/`, dir],
            env: {},
          },
        })
        const listed = await api.listTools()
        lines.push(`tools=${JSON.stringify(listed.map((t) => t.name))}`)
        const uploadTool = listed.find((t) => t.remoteName === 'upload_file_to_gradio')
        if (uploadTool) {
          const path = await api.writeUploadFile('selftest.txt', Array.from(new TextEncoder().encode('hello mineru')))
          const uploaded = await api.callTool(uploadTool.serverId, uploadTool.remoteName, { file: path })
          lines.push(`upload=${resultText(uploaded).slice(0, 120)}`)
        } else {
          lines.push('upload tool missing')
        }
      } catch (e) {
        lines.push(`exception=${String(e)}`)
      } finally {
        await api.removeServer('selftest-upload').catch(() => undefined)
        await api.removeServer('selftest-gradio').catch(() => undefined)
      }
      await api.writeDebugLog('selftest-mcp.log', lines.join('\n'))
    })()
  }, [settings.mineruBaseUrl])

  const testConnection = async () => {
    const provider = settings.providers.find((p) => p.id === settings.activeId)
    if (!provider) {
      setTestResult('')
      setError('请先选择一个模型供应商')
      return
    }
    setTesting(true)
    setTestResult('测试中…')
    setError('')
    try {
      const request: ChatRequest = {
        model: provider.model,
        messages: [
          {
            id: 'test',
            role: 'user',
            parts: [{ type: 'text', text: '只回复两个字母：ok' }],
            createdAt: Date.now(),
          },
        ],
      }
      let text = ''
      let failure = ''
      for await (const event of adapters[provider.protocol].stream(request, provider)) {
        if (event.type === 'text_delta') text += event.text
        if (event.type === 'error') failure = event.message
      }
      if (failure) {
        setTestResult(`连接失败：${failure}`)
        setError(failure)
      } else {
        setTestResult(`连接成功：${(text.trim() || '(空回复)').slice(0, 60)}`)
      }
    } catch (e) {
      setTestResult(`连接失败：${String(e)}`)
      setError(String(e))
    } finally {
      setTesting(false)
    }
  }

  const addDocument = async (file: File, mineru: boolean) => {
    if (!activeBase) {
      setError('请先创建并选择一个知识库')
      return
    }
    try {
      setError('')
      let texts: string[]
      if (mineru) {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const path = await api.writeUploadFile(file.name, Array.from(bytes))
        const uploadTool = tools.find((t) => t.remoteName === 'upload_file_to_gradio')
        const convertTool = tools.find((t) => t.remoteName === 'convert_handler')
        if (!uploadTool || !convertTool) throw new Error('MinerU MCP 工具未就绪，请先在 MCP 页面注册并刷新工具')
        // The official Gradio uploader takes `file` (absolute local path), not `path`.
        const uploaded = await api.callTool(uploadTool.serverId, uploadTool.remoteName, { file: path })
        if ((uploaded as { isError?: boolean })?.isError) {
          throw new Error(`MinerU 上传失败：${resultText(uploaded)}`)
        }
        const url = String(
          (uploaded as { url?: string; path?: string })?.url ??
            (uploaded as { path?: string })?.path ??
            resultText(uploaded),
        )
        const converted = await api.callTool(convertTool.serverId, convertTool.remoteName, { file_path: url })
        if ((converted as { isError?: boolean })?.isError) {
          throw new Error(`MinerU 转换失败：${resultText(converted)}`)
        }
        texts = chunkText(resultText(converted))
      } else {
        texts = chunkText(await file.text())
      }
      const embeddings = await embedTexts(texts, settings.embedding)
      const count = await api.addDocument(activeBase, file.name, texts, embeddings)
      setError(`已写入 ${count} 个分块`)
    } catch (e) {
      setError(String(e))
    }
  }

  const runKbSearch = async () => {
    if (!activeBase || !kbSearch.trim()) return
    try {
      const vector = (await embedTexts([kbSearch], settings.embedding))[0] ?? []
      setKbHits(await api.searchBase(activeBase, vector, 5))
    } catch (e) {
      setError(String(e))
    }
  }

  const registerMineru = async () => {
    try {
      const base = settings.mineruBaseUrl.replace(/\/+$/, '')
      const dir = await api.uploadDir()
      await api.saveServer({
        id: 'mineru-gradio',
        name: 'MinerU Gradio',
        enabled: true,
        transport: { type: 'http', url: `${base}/gradio_api/mcp/`, headers: {} },
      })
      await api.saveServer({
        id: 'mineru-upload',
        name: 'MinerU Upload',
        enabled: true,
        transport: {
          type: 'stdio',
          command: 'uvx',
          args: ['--from', 'gradio[mcp]', 'gradio', 'upload-mcp', `${base}/`, dir],
          env: {},
        },
      })
      await refreshAll()
      setError('')
    } catch (e) {
      setError(String(e))
    }
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <header>BeSides</header>
        <nav>
          {(['chat', 'settings', 'mcp', 'kb', 'memory'] as Page[]).map((p) => (
            <button key={p} className={page === p ? 'active' : ''} onClick={() => setPage(p)}>
              {{ chat: '聊天', settings: '设置', mcp: 'MCP', kb: '知识库', memory: '记忆' }[p]}
            </button>
          ))}
        </nav>
        <div className="conv-list">
          <button className="primary" onClick={newConversation} style={{ width: '100%' }}>
            + 新对话
          </button>
          {conversations.map((c) => (
            <div
              key={c.id}
              className="conv-item"
              onClick={() => {
                if (!busy) void openConversation(c.id)
              }}
            >
              <span>{c.title || '未命名'}</span>
              <button
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation()
                  void deleteConversation(c.id)
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      </aside>

      <main className="main">
        {page === 'chat' && (
          <>
            <div className="topbar">
              <span>模型：</span>
              <select
                value={settings.activeId}
                onChange={(e) => setSettings({ ...settings, activeId: e.target.value })}
              >
                {settings.providers.map((p) => (
                  <option key={p.id} value={p.id}>{p.name} / {p.model}</option>
                ))}
              </select>
              <span>知识库：</span>
              <select value={activeBase} onChange={(e) => setActiveBase(Number(e.target.value))}>
                <option value={0}>不绑定</option>
                {bases.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
              <button onClick={() => void refreshAll()}>刷新工具</button>
            </div>
            <div className="messages">
              {messages.map((m) => (
                <div key={m.id} className={`msg ${m.role}`}>
                  {m.parts.map((p, i) =>
                    p.type === 'text' ? (
                      <div key={i}>{p.text}</div>
                    ) : p.type === 'tool_call' ? (
                      <div key={i} className="hint">调用工具：{p.name}</div>
                    ) : (
                      <div key={i}>工具结果：{p.content.slice(0, 500)}</div>
                    ),
                  )}
                </div>
              ))}
              {error && <div className="error">{error}</div>}
            </div>
            <div className="composer">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send()
                  }
                }}
                placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
              />
              <button className="primary" disabled={busy} onClick={() => void send()}>
                {busy ? '生成中…' : '发送'}
              </button>
            </div>
          </>
        )}

        {page === 'settings' && (
          <div className="page">
            <h2>设置</h2>
            <div className="card">
              <div className="row">
                <label>.env 路径</label>
                <input value={settings.envPath} onChange={(e) => setSettings({ ...settings, envPath: e.target.value })} />
                <button onClick={() => void loadEnv()}>从 .env 加载</button>
                <button disabled={testing} onClick={() => void testConnection()}>
                  {testing ? '测试中…' : '测试连接'}
                </button>
              </div>
              <div className="hint">密钥只保存在本机 localStorage，不会写进代码库。</div>
              {testResult && <div className={testResult.startsWith('连接成功') ? 'hint' : 'error'}>{testResult}</div>}
            </div>
            {settings.providers.map((p) => (
              <div className="card" key={p.id}>
                <div className="row"><label>名称</label><input value={p.name} onChange={(e) => {
                  setSettings({ ...settings, providers: settings.providers.map((x) => x.id === p.id ? { ...x, name: e.target.value } : x) })
                }} /></div>
                <div className="row">
                  <label>协议</label>
                  <select value={p.protocol} onChange={(e) => {
                    setSettings({ ...settings, providers: settings.providers.map((x) => x.id === p.id ? { ...x, protocol: e.target.value as ProviderConfig['protocol'] } : x) })
                  }}>
                    <option value="openai-chat">OpenAI Chat Completions</option>
                    <option value="openai-responses">OpenAI Responses</option>
                    <option value="anthropic">Anthropic Messages</option>
                  </select>
                </div>
                <div className="row"><label>Base URL</label><input value={p.baseUrl} onChange={(e) => {
                  setSettings({ ...settings, providers: settings.providers.map((x) => x.id === p.id ? { ...x, baseUrl: e.target.value } : x) })
                }} /></div>
                <div className="row"><label>API Key</label><input type="password" value={p.apiKey} onChange={(e) => {
                  setSettings({ ...settings, providers: settings.providers.map((x) => x.id === p.id ? { ...x, apiKey: e.target.value } : x) })
                }} /></div>
                <div className="row"><label>模型</label><input value={p.model} onChange={(e) => {
                  setSettings({ ...settings, providers: settings.providers.map((x) => x.id === p.id ? { ...x, model: e.target.value } : x) })
                }} /></div>
                <button onClick={() => setSettings({ ...settings, providers: settings.providers.filter((x) => x.id !== p.id) })}>删除</button>
              </div>
            ))}
            <button onClick={() => {
              const id = uid()
              setSettings({
                ...settings,
                providers: [...settings.providers, {
                  id, name: '新供应商', protocol: 'openai-chat', baseUrl: '', apiKey: '',
                  models: [], model: '',
                }],
                activeId: id,
              })
            }}>+ 添加供应商</button>
            <div className="card">
              <h3>系统提示词</h3>
              <textarea style={{ width: '100%', height: 100 }} value={settings.systemPrompt}
                onChange={(e) => setSettings({ ...settings, systemPrompt: e.target.value })} />
              <div className="row">
                <label>
                  <input
                    type="checkbox"
                    checked={settings.enableMemory}
                    onChange={(e) => setSettings({ ...settings, enableMemory: e.target.checked })}
                  />
                  对话后自动整理长期记忆
                </label>
              </div>
            </div>
            <div className="card">
              <h3>嵌入（bge-m3）</h3>
              <div className="row"><label>Base URL</label><input value={settings.embedding.baseUrl} onChange={(e) =>
                setSettings({ ...settings, embedding: { ...settings.embedding, baseUrl: e.target.value } })} /></div>
              <div className="row"><label>API Key</label><input type="password" value={settings.embedding.apiKey} onChange={(e) =>
                setSettings({ ...settings, embedding: { ...settings.embedding, apiKey: e.target.value } })} /></div>
              <div className="row"><label>模型</label><input value={settings.embedding.model} onChange={(e) =>
                setSettings({ ...settings, embedding: { ...settings.embedding, model: e.target.value } })} /></div>
            </div>
            <div className="card">
              <h3>供应商原生服务端工具</h3>
              <div className="hint">逗号分隔，例如 deepseek_web_search, deepseek_read_url。必须直连官方 API endpoint。</div>
              <input
                style={{ width: '100%' }}
                value={settings.providerTools.join(', ')}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    providerTools: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                  })
                }
              />
            </div>
            <div className="card">
              <h3>MinerU 服务地址</h3>
              <input
                style={{ width: '100%' }}
                value={settings.mineruBaseUrl}
                onChange={(e) => setSettings({ ...settings, mineruBaseUrl: e.target.value })}
              />
            </div>
            {error && <div className="error">{error}</div>}
          </div>
        )}

        {page === 'mcp' && (
          <div className="page">
            <h2>MCP 服务</h2>
            <button onClick={() => void refreshAll()}>刷新工具</button>
            <button onClick={() => void registerMineru()}>一键注册 MinerU MCP</button>
            <div className="hint">会注册 gradio（HTTP）与 upload_file_to_gradio（STDIO，需要 uvx）两个服务。</div>
            <div className="card">
              <h3>已注册工具（{tools.length}）</h3>
              {tools.map((t) => <span className="tool-chip" key={t.name}>{t.name}</span>)}
            </div>
            {servers.map((s) => (
              <div className="card" key={s.id}>
                <div className="row">
                  <input type="checkbox" checked={s.enabled} onChange={(e) => {
                    void api.saveServer({ ...s, enabled: e.target.checked }).then(refreshAll)
                  }} />
                  <strong>{s.name}</strong>
                  <span className="hint">{s.id}</span>
                  <button onClick={() => void api.removeServer(s.id).then(refreshAll)}>删除</button>
                </div>
                <pre>{JSON.stringify(maskTransport(s.transport), null, 2)}</pre>
              </div>
            ))}
            <div className="card">
              <h3>添加 MCP 服务</h3>
              <AddMcpForm onAdded={refreshAll} />
            </div>
            {error && <div className="error">{error}</div>}
          </div>
        )}

        {page === 'kb' && (
          <div className="page">
            <h2>知识库</h2>
            <div className="card">
              <div className="row">
                <input id="kb-name" placeholder="知识库名称" />
                <button onClick={async () => {
                  const el = document.getElementById('kb-name') as HTMLInputElement | null
                  if (!el?.value.trim()) return
                  await api.createBase(el.value.trim(), settings.embedding.model)
                  el.value = ''
                  await refreshAll()
                }}>创建</button>
              </div>
            </div>
            {bases.map((b) => (
              <div className="card" key={b.id}>
                <div className="row">
                  <strong>{b.name}</strong> <span className="hint">{b.embeddingModel}</span>
                  <button
                    onClick={async () => {
                      if (!confirm(`删除知识库「${b.name}」及其全部分块？`)) return
                      await api.deleteBase(b.id)
                      if (activeBase === b.id) setActiveBase(0)
                      await refreshAll()
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
            <div className="card">
              <h3>导入文档</h3>
              <input type="file" id="kb-file" />
              <div className="row">
                <button onClick={() => {
                  const el = document.getElementById('kb-file') as HTMLInputElement | null
                  const file = el?.files?.[0]
                  if (file) void addDocument(file, false)
                }}>文本 / Markdown 导入</button>
                <button onClick={() => {
                  const el = document.getElementById('kb-file') as HTMLInputElement | null
                  const file = el?.files?.[0]
                  if (file) void addDocument(file, true)
                }}>用 MinerU 解析导入</button>
              </div>
            </div>
            <div className="card">
              <h3>检索</h3>
              <div className="row">
                <input value={kbSearch} onChange={(e) => setKbSearch(e.target.value)} placeholder="查询" />
                <button onClick={() => void runKbSearch()}>搜索</button>
              </div>
              {kbHits.map((h, i) => (
                <div className="card" key={i}>
                  <span className="hint">{h.filename} · {h.score.toFixed(3)}</span>
                  <div>{h.text.slice(0, 500)}</div>
                </div>
              ))}
            </div>
            {error && <div className="error">{error}</div>}
          </div>
        )}

        {page === 'memory' && (
          <div className="page">
            <h2>长期记忆</h2>
            <button onClick={() => void refreshAll()}>刷新</button>
            <div className="card">
              <h3>手动添加</h3>
              <div className="row">
                <select id="mem-type" defaultValue="identity">
                  {MEMORY_TYPES.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <input id="mem-content" placeholder="记忆内容" style={{ flex: 1 }} />
                <button
                  onClick={async () => {
                    const type = (document.getElementById('mem-type') as HTMLSelectElement | null)?.value as
                      | MemoryType
                      | undefined
                    const content = (document.getElementById('mem-content') as HTMLInputElement | null)?.value.trim()
                    if (!type || !content) return
                    const entry: MemoryEntry = {
                      id: `mem_${Date.now()}`,
                      type,
                      content,
                      source: 'manual',
                      scope: 'global',
                      status: 'active',
                      createdAt: Date.now(),
                    }
                    await api.saveMemory(entry as unknown as Record<string, unknown>)
                    const el = document.getElementById('mem-content') as HTMLInputElement | null
                    if (el) el.value = ''
                    await refreshAll()
                  }}
                >
                  添加
                </button>
              </div>
            </div>
            {memories.map((m) => (
              <div className="card" key={String(m.id)}>
                <div className="row">
                  <span className="hint">{String(m.type)} · {String(m.scope)} · {String(m.status)}</span>
                  <button
                    onClick={async () => {
                      await api.deleteMemory(String(m.id))
                      await refreshAll()
                    }}
                  >
                    删除
                  </button>
                </div>
                <div>{String(m.content)}</div>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  )
}

function AddMcpForm({ onAdded }: { onAdded: () => Promise<void> | void }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'http' | 'stdio'>('http')
  const [url, setUrl] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')

  const submit = async () => {
    if (!id.trim() || !name.trim()) return
    const transport: McpServerConfig['transport'] =
      kind === 'http'
        ? { type: 'http', url, headers: {} }
        : { type: 'stdio', command, args: args.split(/\s+/).filter(Boolean), env: {} }
    await api.saveServer({ id, name, enabled: true, transport })
    setId('')
    setName('')
    await onAdded()
  }

  return (
    <>
      <div className="row"><label>ID</label><input value={id} onChange={(e) => setId(e.target.value)} /></div>
      <div className="row"><label>名称</label><input value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="row">
        <label>类型</label>
        <select value={kind} onChange={(e) => setKind(e.target.value as 'http' | 'stdio')}>
          <option value="http">HTTP / SSE</option>
          <option value="stdio">STDIO</option>
        </select>
      </div>
      {kind === 'http' ? (
        <div className="row"><label>URL</label><input value={url} onChange={(e) => setUrl(e.target.value)} /></div>
      ) : (
        <>
          <div className="row"><label>命令</label><input value={command} onChange={(e) => setCommand(e.target.value)} /></div>
          <div className="row"><label>参数</label><input value={args} onChange={(e) => setArgs(e.target.value)} /></div>
        </>
      )}
      <button className="primary" onClick={() => void submit()}>添加</button>
    </>
  )
}
