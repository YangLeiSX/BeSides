import {
  Children,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import { chunkText, embedTexts } from './core/kb'
import { buildChatMapItems, type ChatMapItem } from './core/chat-map'
import {
  clampImageTurns,
  filesToImages,
  IMAGE_KEEP_MAX,
  IMAGE_KEEP_MIN,
  MAX_IMAGES,
  trimHistoryImages,
  type ImageAttachment,
} from './core/images'
import {
  api,
  type Conversation,
  type KbFile,
  type KnowledgeBase,
  type McpServerConfig,
  type McpToolInfo,
} from './core/ipc'
import { formatHeaderLines, parseHeaderLines } from './core/mcp-headers'
import {
  filterSemanticHits,
  groupHistoryHits,
  highlightParts,
  indexHistory,
  mergeHistoryHits,
  type MergedHistoryHit,
} from './core/history'
import {
  HISTORY_TOOL_SCHEMAS,
  isHistoryTool,
  runHistoryTool,
  toMillis,
} from './core/history-tools'
import { LOCAL_TOOLS, findLocalTool, localToolSchemas } from './core/local-tools'
import {
  buildMemoryXml,
  MEMORY_RULES_ZH,
  MEMORY_TYPES,
  type MemoryEntry,
  type MemoryType,
} from './core/memory'
import { enqueueMemoryPipeline, runMemoryGatekeeper } from './core/memory-pipeline'
import { MEMORY_TOOL_SCHEMAS, isMemoryTool, runMemoryTool } from './core/memory-tools'
import { adapters, type ProviderConfig } from './core/providers'
import { generateTitle } from './core/title'
import { detectModelMeta, inferModelMeta } from './core/model-meta'
import { getFetch, joinUrl } from './core/http'
import type {
  ChatRequest,
  ImagePart,
  Message,
  MessagePart,
  ReasoningEffort,
  StreamEvent,
  ToolSchema,
} from './core/types'

type Page = 'chat' | 'history' | 'settings' | 'mcp' | 'kb' | 'memory'
type HistoryTab = 'search' | 'archived' | 'trash' | 'memory'
type ThemeMode = 'system' | 'light' | 'dark'

interface ModelSetting {
  id: string
  model: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsReasoning?: boolean
  reasoningEffort?: ReasoningEffort
}

interface ProviderSetting extends ProviderConfig {
  models: ModelSetting[]
}

interface Settings {
  providers: ProviderSetting[]
  /** Model entry id, unique across all providers. */
  activeModelId: string
  /** Empty means "follow the active chat model". */
  utilityModelId: string
  systemPrompt: string
  embedding: { baseUrl: string; apiKey: string; model: string }
  mineruBaseUrl: string
  providerTools: string[]
  enableMemory: boolean
  /** Let the model call memory_save / memory_archive. */
  enableMemoryTools: boolean
  /** Let the model call search_conversations / read_conversation. */
  enableHistoryTool: boolean
  /** How many recent image-bearing user messages keep their images per request. */
  historyImageTurns: number
}

const DEFAULT_SETTINGS: Settings = {
  providers: [],
  activeModelId: '',
  utilityModelId: '',
  systemPrompt: '',
  embedding: { baseUrl: '', apiKey: '', model: 'bge-m3' },
  mineruBaseUrl: 'http://127.0.0.1:7860/',
  providerTools: [],
  enableMemory: true,
  enableMemoryTools: true,
  enableHistoryTool: true,
  historyImageTurns: 2,
}

const STORAGE_KEY = 'besides.settings.v1'
const THEME_KEY = 'besides.theme.v1'
const MEMORY_LABEL: Record<string, string> = {
  identity: '身份',
  workflow: '习惯',
  voice: '语气',
  instruction: '指令',
}
const uid = () => (globalThis.crypto?.randomUUID?.() ?? String(Date.now() + Math.random()))
const IN_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

const NAV: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: 'chat', label: '聊天', icon: 'chat' },
  { id: 'history', label: '历史与归档', icon: 'search' },
  { id: 'settings', label: '设置', icon: 'settings' },
  { id: 'mcp', label: 'MCP 服务', icon: 'plug' },
  { id: 'kb', label: '知识库', icon: 'library' },
  { id: 'memory', label: '长期记忆', icon: 'brain' },
]

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return migrateSettings(JSON.parse(raw) as Record<string, unknown>)
  } catch {
    // ignore
  }
  return DEFAULT_SETTINGS
}

type LegacyProvider = Record<string, unknown> & {
  models?: unknown
  model?: unknown
  contextWindow?: unknown
  maxOutputTokens?: unknown
  supportsReasoning?: unknown
  reasoningEffort?: unknown
}

function migrateSettings(raw: Record<string, unknown>): Settings {
  const rawProviders = Array.isArray(raw.providers) ? (raw.providers as LegacyProvider[]) : []
  const providers: ProviderSetting[] = rawProviders.map((p) => {
    const rawModels = Array.isArray(p.models) ? p.models : []
    const looksStructured =
      rawModels.length > 0 && typeof rawModels[0] === 'object' && rawModels[0] !== null
    const baseMeta = {
      contextWindow: typeof p.contextWindow === 'number' ? p.contextWindow : undefined,
      maxOutputTokens: typeof p.maxOutputTokens === 'number' ? p.maxOutputTokens : undefined,
      supportsReasoning:
        typeof p.supportsReasoning === 'boolean' ? p.supportsReasoning : undefined,
      reasoningEffort: p.reasoningEffort as ReasoningEffort | undefined,
    }
    const models: ModelSetting[] = looksStructured
      ? (rawModels as Array<Record<string, unknown>>).map((m) => ({
          id: String(m.id ?? uid()),
          model: String(m.model ?? m.name ?? ''),
          contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : baseMeta.contextWindow,
          maxOutputTokens:
            typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : baseMeta.maxOutputTokens,
          supportsReasoning:
            typeof m.supportsReasoning === 'boolean'
              ? m.supportsReasoning
              : baseMeta.supportsReasoning,
          reasoningEffort: (m.reasoningEffort as ReasoningEffort | undefined) ?? baseMeta.reasoningEffort,
        }))
      : [
          ...new Set([
            ...(typeof p.model === 'string' && p.model ? [p.model] : []),
            ...rawModels.map(String),
          ]),
        ]
          .filter((id) => id.trim())
          .map((model) => ({ id: uid(), model, ...baseMeta }))
    return {
      id: String(p.id ?? uid()),
      name: String(p.name ?? '供应商'),
      protocol: (p.protocol as ProviderConfig['protocol']) ?? 'openai-chat',
      baseUrl: String(p.baseUrl ?? ''),
      apiKey: String(p.apiKey ?? ''),
      models,
    }
  })

  const findModel = (id: string) =>
    providers.flatMap((p) => p.models.map((m) => ({ p, m }))).find(({ m }) => m.id === id)

  let activeModelId = typeof raw.activeModelId === 'string' ? raw.activeModelId : ''
  if (!findModel(activeModelId)) {
    const legacyProvider = providers.find((p) => p.id === raw.activeId)
    activeModelId = (legacyProvider ?? providers[0])?.models[0]?.id ?? ''
  }

  let utilityModelId = typeof raw.utilityModelId === 'string' ? raw.utilityModelId : ''
  if (!findModel(utilityModelId)) {
    utilityModelId = ''
    const legacyProvider = providers.find((p) => p.id === raw.utilityProviderId)
    const legacyModel = typeof raw.utilityModel === 'string' ? raw.utilityModel.trim() : ''
    if (legacyProvider) {
      if (legacyModel) {
        let match = legacyProvider.models.find((m) => m.model === legacyModel)
        if (!match) {
          match = { id: uid(), model: legacyModel }
          legacyProvider.models.push(match)
        }
        utilityModelId = match.id
      } else {
        // Old settings could point at a provider without a model; use its default
        // instead of silently falling back to the chat model.
        utilityModelId = legacyProvider.models[0]?.id ?? ''
      }
    }
  }

  return {
    providers,
    activeModelId,
    utilityModelId,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
    embedding:
      raw.embedding && typeof raw.embedding === 'object'
        ? { ...DEFAULT_SETTINGS.embedding, ...(raw.embedding as Settings['embedding']) }
        : DEFAULT_SETTINGS.embedding,
    mineruBaseUrl:
      typeof raw.mineruBaseUrl === 'string' ? raw.mineruBaseUrl : DEFAULT_SETTINGS.mineruBaseUrl,
    providerTools: Array.isArray(raw.providerTools) ? raw.providerTools.map(String) : [],
    enableMemory: typeof raw.enableMemory === 'boolean' ? raw.enableMemory : true,
    enableMemoryTools:
      typeof raw.enableMemoryTools === 'boolean' ? raw.enableMemoryTools : true,
    enableHistoryTool:
      typeof raw.enableHistoryTool === 'boolean' ? raw.enableHistoryTool : true,
    historyImageTurns: clampImageTurns(
      typeof raw.historyImageTurns === 'number' ? raw.historyImageTurns : 2,
    ),
  }
}

function findModelSelection(
  settings: Settings,
  id: string,
): { provider: ProviderSetting; model: ModelSetting } | null {
  for (const provider of settings.providers) {
    const model = provider.models.find((m) => m.id === id)
    if (model) return { provider, model }
  }
  return null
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

function formatTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatDate(ts: number): string {
  if (!ts) return ''
  const d = new Date(toMillis(ts))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')} ${formatTime(d.getTime())}`
}

/** Days left before the 30-day trash retention window expires. */
function trashDaysLeft(deletedAt: number): number {
  const expires = toMillis(deletedAt) + 30 * 86_400_000
  return Math.max(0, Math.ceil((expires - Date.now()) / 86_400_000))
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Resolve after the browser painted the previous state update. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 0)
    }
  })
}

function messageText(m: Message): string {
  return m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
}

type IconName =
  | 'chat'
  | 'settings'
  | 'plug'
  | 'library'
  | 'brain'
  | 'plus'
  | 'send'
  | 'sun'
  | 'moon'
  | 'monitor'
  | 'trash'
  | 'refresh'
  | 'copy'
  | 'check'
  | 'upload'
  | 'search'
  | 'x'
  | 'cpu'
  | 'tool'
  | 'spark'
  | 'link'
  | 'chevron'
  | 'stop'
  | 'edit'
  | 'branch'
  | 'archive'
  | 'list'
  | 'image'

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  }
  switch (name) {
    case 'chat':
      return (
        <svg {...common}>
          <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.5 9.5 0 0 1-3.2-.6L3 21l1.7-4.7A8.2 8.2 0 0 1 3.5 11.5a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 8.5 8.4Z" />
        </svg>
      )
    case 'settings':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
        </svg>
      )
    case 'plug':
      return (
        <svg {...common}>
          <path d="M9 3v5M15 3v5M7 8h10v3a5 5 0 0 1-5 5 5 5 0 0 1-5-5V8ZM12 16v5" />
        </svg>
      )
    case 'library':
      return (
        <svg {...common}>
          <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5v-13Z" />
          <path d="M4 17.5A2.5 2.5 0 0 1 6.5 15H20" />
        </svg>
      )
    case 'brain':
      return (
        <svg {...common}>
          <path d="M9.5 4.5a3 3 0 0 0-5 2.2 3 3 0 0 0-1 5.6 3 3 0 0 0 2.4 4.6A3 3 0 0 0 12 19V6a3 3 0 0 0-2.5-1.5Z" />
          <path d="M14.5 4.5a3 3 0 0 1 5 2.2 3 3 0 0 1 1 5.6 3 3 0 0 1-2.4 4.6A3 3 0 0 1 12 19" />
        </svg>
      )
    case 'plus':
      return (
        <svg {...common}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      )
    case 'send':
      return (
        <svg {...common}>
          <path d="M12 19V5M6 11l6-6 6 6" />
        </svg>
      )
    case 'sun':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      )
    case 'moon':
      return (
        <svg {...common}>
          <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z" />
        </svg>
      )
    case 'monitor':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      )
    case 'trash':
      return (
        <svg {...common}>
          <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v5M14 11v5" />
        </svg>
      )
    case 'refresh':
      return (
        <svg {...common}>
          <path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" />
        </svg>
      )
    case 'copy':
      return (
        <svg {...common}>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15V6a2 2 0 0 1 2-2h9" />
        </svg>
      )
    case 'check':
      return (
        <svg {...common}>
          <path d="m5 12 4.5 4.5L19 7" />
        </svg>
      )
    case 'upload':
      return (
        <svg {...common}>
          <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
        </svg>
      )
    case 'search':
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      )
    case 'x':
      return (
        <svg {...common}>
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      )
    case 'cpu':
      return (
        <svg {...common}>
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M10 2v4M14 2v4M10 18v4M14 18v4M2 10h4M2 14h4M18 10h4M18 14h4" />
        </svg>
      )
    case 'tool':
      return (
        <svg {...common}>
          <path d="M14.7 6.3a4 4 0 0 0 5 5L21 21H3l7.6-7.6a4 4 0 0 0 4.1-7.1Z" />
        </svg>
      )
    case 'spark':
      return (
        <svg {...common}>
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
        </svg>
      )
    case 'link':
      return (
        <svg {...common}>
          <path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1" />
          <path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1" />
        </svg>
      )
    case 'chevron':
      return (
        <svg {...common}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      )
    case 'stop':
      return (
        <svg {...common}>
          <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'edit':
      return (
        <svg {...common}>
          <path d="M4 20h4L19 9a2.1 2.1 0 0 0-4-4L4 16v4Z" />
          <path d="m13.5 6.5 4 4" />
        </svg>
      )
    case 'branch':
      return (
        <svg {...common}>
          <circle cx="6" cy="5" r="2" />
          <circle cx="6" cy="19" r="2" />
          <circle cx="18" cy="9" r="2" />
          <path d="M6 7v10M6 13a5 5 0 0 0 5-5h5" />
        </svg>
      )
    case 'archive':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="4" rx="1" />
          <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
        </svg>
      )
    case 'list':
      return (
        <svg {...common}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <circle cx="4.5" cy="6" r="1" />
          <circle cx="4.5" cy="12" r="1" />
          <circle cx="4.5" cy="18" r="1" />
        </svg>
      )
    case 'image':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 15-5-5-9 9" />
        </svg>
      )
  }
}

function LogoMark({ size = 36 }: { size?: number }) {
  return (
    <svg
      className="logo-mark"
      width={size}
      height={size}
      viewBox="0 0 80 80"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="12" y="16" width="23" height="48" rx="6" fill="var(--logo-ink)" />
      <rect
        x="41"
        y="31"
        width="27"
        height="33"
        rx="7"
        fill="var(--logo-clay)"
        transform="rotate(-5 54.5 47.5)"
      />
    </svg>
  )
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1400)
    } catch {
      // clipboard unavailable
    }
  }
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{lang || 'code'}</span>
        <button onClick={() => void copy()}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }) {
  if (className) return <code className={className}>{children}</code>
  return <code className="inline-code">{children}</code>
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  const first = Children.toArray(children)[0]
  if (!isValidElement<{ className?: string; children?: ReactNode }>(first)) {
    return <pre>{children}</pre>
  }
  const className = first.props.className ?? ''
  const lang = /language-([\w-]+)/.exec(className)?.[1] ?? ''
  const code = String(first.props.children ?? '').replace(/\n$/, '')
  return <CodeBlock lang={lang} code={code} />
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  )
}

function RichText({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          pre: MarkdownPre,
          code: MarkdownCode,
          table: MarkdownTable,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="field">
      <label>{label}</label>
      {children}
      {hint && <div className="field-hint">{hint}</div>}
    </div>
  )
}

function Section({
  title,
  desc,
  actions,
  children,
}: {
  title: string
  desc?: string
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="section">
      <header className="section-head">
        <div>
          <h3>{title}</h3>
          {desc && <p>{desc}</p>}
        </div>
        {actions && <div className="section-actions">{actions}</div>}
      </header>
      <div className="section-body">{children}</div>
    </section>
  )
}

export default function App() {
  const [page, setPage] = useState<Page>('chat')
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [theme, setTheme] = useState<ThemeMode>(
    () => (localStorage.getItem(THEME_KEY) as ThemeMode | null) ?? 'system',
  )
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [archivedConversations, setArchivedConversations] = useState<Conversation[]>([])
  const [trashedConversations, setTrashedConversations] = useState<Conversation[]>([])
  const [historyTab, setHistoryTab] = useState<HistoryTab>('search')
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyHits, setHistoryHits] = useState<MergedHistoryHit[]>([])
  const [historySearching, setHistorySearching] = useState(false)
  const [historySelection, setHistorySelection] = useState<Set<string>>(new Set())
  const [historyConfirm, setHistoryConfirm] = useState<'' | 'purge' | 'empty'>('')
  const [indexStats, setIndexStats] = useState<{ messages: number; indexed: number } | null>(null)
  const [indexing, setIndexing] = useState(false)
  const [focusMessageId, setFocusMessageId] = useState('')
  const [mapOpen, setMapOpen] = useState(false)
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadingConversation, setLoadingConversation] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tools, setTools] = useState<McpToolInfo[]>([])
  const [toolErrors, setToolErrors] = useState<Record<string, string>>({})
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>([])
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [activeBase, setActiveBase] = useState(0)
  const [selectedBase, setSelectedBase] = useState(0)
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [kbSearch, setKbSearch] = useState('')
  const [pendingFile, setPendingFile] = useState<File | null>(null)
  const [pendingPath, setPendingPath] = useState('')
  const [newBaseName, setNewBaseName] = useState('')
  const [newBaseModel, setNewBaseModel] = useState('')
  const [importing, setImporting] = useState(false)
  const [importStage, setImportStage] = useState('')
  const [importName, setImportName] = useState('')
  const [importStarted, setImportStarted] = useState(0)
  const [importElapsed, setImportElapsed] = useState(0)
  const importCancelled = useRef(false)
  const titledRef = useRef<Set<string>>(new Set())
  const [kbHits, setKbHits] = useState<Array<{ text: string; filename: string; score: number }>>([])
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState('')
  const [metaStatus, setMetaStatus] = useState<Record<string, string>>({})
  const [modelOptions, setModelOptions] = useState<Record<string, string[]>>({})
  const [modelFetchStatus, setModelFetchStatus] = useState<Record<string, string>>({})
  const [copiedId, setCopiedId] = useState('')
  const bootstrapped = useRef(false)
  const autoSent = useRef(false)
  const autoLogged = useRef(false)
  const kbRan = useRef(false)
  const mcpRan = useRef(false)
  const historyRan = useRef(false)
  /** Increments whenever the visible conversation changes; stale runs stop publishing. */
  const viewTokenRef = useRef(0)
  /** Ignores results from conversation loads that were superseded by another click. */
  const loadTokenRef = useRef(0)
  /** A just-created KB id that must survive the stale `bases` state. */
  const pendingBaseRef = useRef<number | null>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  /** Whether the transcript should keep following streaming output. */
  const stickToBottom = useRef(true)
  const [following, setFollowing] = useState(true)
  const scrollFrame = useRef(0)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const historyInputRef = useRef<HTMLInputElement>(null)
  const indexBooted = useRef(false)
  const activeSelection = findModelSelection(settings, settings.activeModelId)
  const activeProvider = activeSelection?.provider
  const activeModel = activeSelection?.model
  const utilitySelection = settings.utilityModelId
    ? findModelSelection(settings, settings.utilityModelId)
    : null
  const utilityProvider = utilitySelection?.provider ?? activeProvider
  const utilityModel = utilitySelection?.model ?? activeModel

  /** Keep the ref and the rendered "回到底部" hint in sync. */
  const markFollowing = (next: boolean) => {
    stickToBottom.current = next
    setFollowing((prev) => (prev === next ? prev : next))
  }

  /** Only a real scroll can pause follow mode; token deltas never touch it. */
  const onMessagesScroll = () => {
    const el = messagesRef.current
    if (!el) return
    // Update the ref synchronously so a token arriving before the next frame
    // cannot snap the reader back down.
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    if (scrollFrame.current) return
    scrollFrame.current = window.requestAnimationFrame(() => {
      scrollFrame.current = 0
      setFollowing(stickToBottom.current)
    })
  }

  const scrollToBottom = () => {
    const el = messagesRef.current
    if (!el) return
    markFollowing(true)
    el.scrollTop = el.scrollHeight
  }

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  }, [settings])

  useEffect(() => {
    localStorage.setItem(THEME_KEY, theme)
    const apply = () => {
      const resolved =
        theme === 'system'
          ? window.matchMedia('(prefers-color-scheme: light)').matches
            ? 'light'
            : 'dark'
          : theme
      document.documentElement.dataset.theme = resolved
    }
    apply()
    if (theme !== 'system') return
    const media = window.matchMedia('(prefers-color-scheme: light)')
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  useEffect(() => {
    const el = messagesRef.current
    // Streaming rewrites `messages` on every token; never drag a reader back
    // down once they scrolled away.
    if (!el || !stickToBottom.current) return
    el.scrollTop = el.scrollHeight
    // Images decode after layout; re-pin once the height settles.
    const timers = [120, 500].map((ms) =>
      window.setTimeout(() => {
        if (stickToBottom.current) el.scrollTop = el.scrollHeight
      }, ms),
    )
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [messages])

  useEffect(() => {
    const onImage = () => {
      const el = messagesRef.current
      if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
    }
    window.addEventListener('besides:image-loaded', onImage)
    return () => window.removeEventListener('besides:image-loaded', onImage)
  }, [])

  useEffect(
    () => () => {
      if (scrollFrame.current) window.cancelAnimationFrame(scrollFrame.current)
    },
    [],
  )

  useEffect(() => {
    const el = messagesRef.current
    if (!el) return
    markFollowing(true)
    el.scrollTop = el.scrollHeight
  }, [page])

  // The chat DOM unmounts when another page is shown; coming back must land at
  // the end of the transcript, not the top. Deliberately does not depend on
  // `focusMessageId`: clearing a history jump must not yank the view back down.
  useEffect(() => {
    if (page !== 'chat' || focusMessageId) return
    const el = messagesRef.current
    if (el) {
      markFollowing(true)
      el.scrollTop = el.scrollHeight
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, loadingConversation])

  useEffect(() => {
    if (!mapOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMapOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mapOpen])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  const reloadConversations = useCallback(async () => {
    const [activeRows, archivedRows, trashedRows] = await Promise.all([
      api.listConversations('active'),
      api.listConversations('archived'),
      api.listConversations('trash'),
    ])
    setConversations(activeRows)
    setArchivedConversations(archivedRows)
    setTrashedConversations(trashedRows)
  }, [])

  const refreshAll = useCallback(async () => {
    try {
      const [activeRows, archivedRows, trashedRows, toolRes, memRows, baseRows, serverRows] =
        await Promise.all([
          api.listConversations('active'),
          api.listConversations('archived'),
          api.listConversations('trash'),
          api.listTools(),
          api.listMemories(),
          api.listBases(),
          api.listServers(),
        ])
      setConversations(activeRows)
      setArchivedConversations(archivedRows)
      setTrashedConversations(trashedRows)
      setTools(toolRes.tools)
      setToolErrors(toolRes.errors)
      setMemories(memRows)
      setBases(baseRows)
      setServers(serverRows)
    } catch (e) {
      setError(String(e))
    }
  }, [])

  const runIndexing = useCallback(
    async (silent = true) => {
      const model = settings.embedding.model.trim()
      if (!model || !settings.embedding.baseUrl.trim()) return
      if (indexing) return
      setIndexing(true)
      try {
        const result = await indexHistory(settings.embedding, 40)
        setIndexStats(await api.historyIndexStats(model))
        if (!silent && result.processed > 0) {
          setNotice(`已建立 ${result.processed} 条历史消息的语义索引`)
        }
      } catch (e) {
        if (!silent) setNotice(`语义索引暂不可用：${String(e)}`)
      } finally {
        setIndexing(false)
      }
    },
    [settings.embedding, indexing],
  )

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // Backfill the semantic index once per launch; keyword search works without it.
  useEffect(() => {
    const model = settings.embedding.model.trim()
    if (!model || !settings.embedding.baseUrl.trim() || indexBooted.current) return
    indexBooted.current = true
    void (async () => {
      try {
        setIndexStats(await api.historyIndexStats(model))
      } catch {
        // stats are cosmetic
      }
      void runIndexing(true)
    })()
  }, [settings.embedding, runIndexing])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPage('history')
        setHistoryTab('search')
        window.setTimeout(() => historyInputRef.current?.focus(), 40)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Scroll to the message a history result points at.
  useEffect(() => {
    if (!focusMessageId) return
    const target = messagesRef.current?.querySelector(
      `[data-msg-id="${focusMessageId.replace(/"/g, '\\"')}"]`,
    )
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    const timer = window.setTimeout(() => setFocusMessageId(''), 2400)
    return () => window.clearTimeout(timer)
  }, [messages, focusMessageId, page])

  // Selections belong to one tab; switching tabs must not carry them over.
  useEffect(() => {
    setHistorySelection(new Set())
    setHistoryConfirm('')
    if (historyTab !== 'trash') return
    // Trash has a retention window; sweep expired rows when the user looks at it.
    void (async () => {
      try {
        const removed = await api.purgeExpiredConversations(30)
        if (removed > 0) await reloadConversations()
      } catch {
        // cleanup is best-effort
      }
    })()
  }, [historyTab, reloadConversations])

  // Hybrid search: keyword hits render immediately, vectors join when available.
  useEffect(() => {
    if (page !== 'history' || historyTab !== 'search') return
    const query = historyQuery.trim()
    if (!query) {
      setHistoryHits([])
      setHistorySearching(false)
      return
    }
    let cancelled = false
    setHistorySearching(true)
    const timer = window.setTimeout(async () => {
      try {
        const keyword = await api.searchHistoryFts(query, 60)
        let semantic: typeof keyword = []
        const model = settings.embedding.model.trim()
        if (model && settings.embedding.baseUrl.trim()) {
          try {
            const [vector] = await embedTexts([query], settings.embedding)
            semantic = await api.searchHistoryVectors(model, vector, 60)
          } catch {
            // Keyword results still stand when the embedding endpoint is offline.
          }
        }
        if (!cancelled) setHistoryHits(mergeHistoryHits(keyword, filterSemanticHits(semantic), 60))
      } catch (e) {
        if (!cancelled) setError(String(e))
      } finally {
        if (!cancelled) setHistorySearching(false)
      }
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [historyQuery, historyTab, page, settings.embedding])

  useEffect(() => {
    if (pendingBaseRef.current !== null) {
      // Keep a freshly created base selected until refreshAll publishes it.
      if (bases.some((b) => b.id === pendingBaseRef.current)) pendingBaseRef.current = null
      return
    }
    if (bases.some((b) => b.id === selectedBase)) return
    setSelectedBase(bases[0]?.id ?? 0)
  }, [bases, selectedBase])

  useEffect(() => {
    if (!importing) return
    const timer = window.setInterval(() => {
      setImportElapsed(Math.floor((Date.now() - importStarted) / 1000))
    }, 500)
    return () => window.clearInterval(timer)
  }, [importing, importStarted])

  const openConversation = async (id: string, focusMsgId = '') => {
    const token = ++loadTokenRef.current
    setLoadingConversation(true)
    setError('')
    setNotice('')
    try {
      const raw = await api.getConversation(id, true)
      if (token !== loadTokenRef.current) return
      const parsed = raw ? (JSON.parse(raw) as Message[]) : []
      if (!Array.isArray(parsed)) throw new Error('会话数据格式无效')
      viewTokenRef.current += 1
      // A history jump reads from the middle; following would fight the jump.
      markFollowing(!focusMsgId)
      setActiveId(id)
      setMessages(parsed)
      setFocusMessageId(focusMsgId)
    } catch (e) {
      if (token === loadTokenRef.current) setError(`会话读取失败: ${String(e)}`)
    } finally {
      if (token === loadTokenRef.current) setLoadingConversation(false)
    }
  }

  const newConversation = () => {
    loadTokenRef.current += 1
    viewTokenRef.current += 1
    setLoadingConversation(false)
    setActiveId('')
    markFollowing(true)
    setMessages([])
    setPage('chat')
    setError('')
    setNotice('')
    inputRef.current?.focus()
  }

  const resetActiveConversation = () => {
    loadTokenRef.current += 1
    viewTokenRef.current += 1
    setLoadingConversation(false)
    setActiveId('')
    markFollowing(true)
    setMessages([])
  }

  /** Deletion is soft: the conversation waits in 回收站 for 30 days. */
  const trashConversation = async (id: string) => {
    await api.setConversationState([id], 'trash')
    if (id === activeId) resetActiveConversation()
    await reloadConversations()
  }

  const archiveConversation = async (id: string) => {
    await api.setConversationState([id], 'archive')
    await reloadConversations()
    setNotice('已归档，可在「历史与归档」中找回')
  }

  const applyHistoryAction = async (
    action: 'archive' | 'unarchive' | 'trash' | 'restore' | 'purge',
    ids: string[],
  ) => {
    if (ids.length === 0) return
    if (action === 'purge') await api.purgeConversations(ids)
    else await api.setConversationState(ids, action)
    setHistorySelection(new Set())
    setHistoryConfirm('')
    if (action === 'trash' && ids.includes(activeId)) resetActiveConversation()
    if (action === 'purge' && ids.includes(activeId)) resetActiveConversation()
    await reloadConversations()
    setNotice(
      action === 'purge'
        ? `已彻底删除 ${ids.length} 个对话`
        : action === 'trash'
          ? `已移入回收站 ${ids.length} 个对话`
          : action === 'restore'
            ? `已恢复 ${ids.length} 个对话到最近列表`
            : action === 'archive'
              ? `已归档 ${ids.length} 个对话`
              : `已放回最近对话 ${ids.length} 个`,
    )
  }

  const abortRef = useRef<AbortController | null>(null)

  const maybeGenerateTitle = async (
    convo: Message[],
    targetId: string,
    cfg: ProviderSetting,
    model: string,
  ) => {
    if (!model || titledRef.current.has(targetId)) return
    const users = convo.filter((m) => m.role === 'user')
    if (users.length !== 1) return
    const assistantText = convo
      .filter((m) => m.role === 'assistant')
      .map((m) => messageText(m))
      .join('\n')
      .trim()
    if (!assistantText) return
    titledRef.current.add(targetId)
    try {
      const title = await generateTitle(messageText(users[0]), assistantText, cfg, model)
      if (!title) return
      await api.renameConversation(targetId, title.slice(0, 30))
      await reloadConversations()
    } catch {
      // A title is best-effort; never surface its failure.
    }
  }

  const stop = () => {
    abortRef.current?.abort()
  }

  const runChat = async (base: Message[], targetId: string) => {
    const provider = activeProvider
    const model = activeModel
    if (!provider || !model) {
      setError('请先在设置中添加供应商和模型')
      return
    }
    if (!model.model.trim()) {
      setError('当前模型没有填写模型 ID，请在设置中补全')
      return
    }
    // Sending is an explicit request to watch the new output.
    markFollowing(true)
    let convo: Message[] = base
    let ok = true
    let aborted = false
    let usedMemoryTool = false
    const runToken = ++viewTokenRef.current
    // Token deltas arrive faster than the display refreshes, so coalesce them
    // into one paint per frame instead of one setState per delta. The pending
    // array is captured at flush time, so a frame always paints the newest
    // tokens, and every deterministic exit path goes through `paintNow`.
    let pendingRender: Message[] | null = null
    let renderHandle = 0
    const flushRender = () => {
      renderHandle = 0
      const next = pendingRender
      pendingRender = null
      if (next && viewTokenRef.current === runToken) setMessages(next)
    }
    const render = (next: Message[]) => {
      pendingRender = next
      if (!renderHandle) renderHandle = requestAnimationFrame(flushRender)
    }
    /** Deterministic states (tool rounds, final or aborted messages) paint now. */
    const paintNow = (next: Message[]) => {
      pendingRender = null
      if (renderHandle) {
        cancelAnimationFrame(renderHandle)
        renderHandle = 0
      }
      if (viewTokenRef.current === runToken) setMessages(next)
    }
    const commit = (next: Message[]) => {
      convo = next
      paintNow(next)
    }
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const toolSchemas: ToolSchema[] = [
        ...localToolSchemas(),
        ...(settings.enableHistoryTool ? HISTORY_TOOL_SCHEMAS : []),
        ...(settings.enableMemory && settings.enableMemoryTools ? MEMORY_TOOL_SCHEMAS : []),
        ...tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.inputSchema as Record<string, unknown>,
        })),
      ]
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
      const memoryRules =
        settings.enableMemory && settings.enableMemoryTools ? MEMORY_RULES_ZH : ''
      const systemText = [settings.systemPrompt, memoryRules, memoryXml]
        .filter(Boolean)
        .join('\n')

      for (let step = 0; step < 8; step += 1) {
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        // Only the most recent image-bearing user turns keep their images:
        // re-sending every historical image each turn bloats the request and
        // the bill. The transcript itself stays untouched.
        const requestConvo = trimHistoryImages(convo, settings.historyImageTurns)
        const requestMessages: Message[] = systemText
          ? [
              {
                id: 'system',
                role: 'system',
                parts: [{ type: 'text', text: systemText }],
                createdAt: 0,
              },
              ...requestConvo,
            ]
          : requestConvo
        const request: ChatRequest = {
          model: model.model,
          messages: requestMessages,
          maxTokens: model.maxOutputTokens,
          reasoningEffort: model.reasoningEffort,
          tools: toolSchemas.length ? toolSchemas : undefined,
        }
        const generator = adapters[provider.protocol].stream(request, provider, controller.signal)
        let answer = ''
        let reasoning = ''
        let streamError = ''
        const calls: Array<{ id: string; name: string; args: unknown; argsError?: string }> = []
        const streamingParts = () => {
          const parts: Message['parts'] = []
          if (reasoning) parts.push({ type: 'reasoning', text: reasoning })
          if (answer) parts.push({ type: 'text', text: answer })
          return parts
        }
        try {
          for await (const event of generator as AsyncGenerator<StreamEvent>) {
            if (event.type === 'reasoning_delta') {
              reasoning += event.text
              render([
                ...convo,
                {
                  id: 'streaming',
                  role: 'assistant',
                  parts: streamingParts(),
                  createdAt: Date.now(),
                },
              ])
            } else if (event.type === 'text_delta') {
              answer += event.text
              render([
                ...convo,
                {
                  id: 'streaming',
                  role: 'assistant',
                  parts: streamingParts(),
                  createdAt: Date.now(),
                },
              ])
            } else if (event.type === 'tool_call') {
              calls.push({
                id: event.id,
                name: event.name,
                args: event.args,
                ...(event.argsError ? { argsError: event.argsError } : {}),
              })
            } else if (event.type === 'error') {
              streamError = event.message
              setError(event.message)
            }
          }
        } catch (e) {
          if (controller.signal.aborted) {
            aborted = true
            const partial = streamingParts()
            if (partial.length > 0) {
              commit([
                ...convo,
                { id: uid(), role: 'assistant', parts: partial, createdAt: Date.now() },
              ])
            }
            break
          }
          throw e
        }
        if (controller.signal.aborted) {
          aborted = true
          const partial = streamingParts()
          if (partial.length > 0) {
            commit([
              ...convo,
              { id: uid(), role: 'assistant', parts: partial, createdAt: Date.now() },
            ])
          }
          break
        }
        if (aborted) break
        if (streamError && !answer && calls.length === 0) {
          ok = false
          break
        }
        if (calls.length === 0) {
          commit([
            ...convo,
            {
              id: uid(),
              role: 'assistant',
              parts: streamingParts(),
              createdAt: Date.now(),
            },
          ])
          break
        }
        commit([
          ...convo,
          {
            id: uid(),
            role: 'assistant',
            parts: [
              ...streamingParts(),
              ...calls.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, args: c.args })),
            ],
            createdAt: Date.now(),
          },
        ])
        await nextPaint()

        for (const call of calls) {
          if (controller.signal.aborted) {
            aborted = true
            break
          }

          const toolMessageId = uid()
          commit([
            ...convo,
            {
              id: toolMessageId,
              role: 'tool',
              parts: [
                {
                  type: 'tool_result',
                  id: call.id,
                  name: call.name,
                  content: '',
                  status: 'running',
                },
              ],
              createdAt: Date.now(),
            },
          ])
          await nextPaint()

          let content = 'unknown tool'
          let isError = false
          try {
            if (call.argsError) {
              isError = true
              content = `工具参数无效，未执行：${call.argsError}`
            } else {
              const localTool = findLocalTool(call.name)
              if (localTool) {
                content = await localTool.run(call.args as Record<string, unknown>)
              } else if (settings.enableHistoryTool && isHistoryTool(call.name)) {
                content = await runHistoryTool(
                  call.name,
                  call.args as Record<string, unknown>,
                  { embedding: settings.embedding, excludeConvId: activeId || undefined },
                )
              } else if (
                settings.enableMemory &&
                settings.enableMemoryTools &&
                isMemoryTool(call.name)
              ) {
                usedMemoryTool = true
                content = await runMemoryTool(
                  call.name,
                  call.args as Record<string, unknown>,
                )
              } else if (call.name === 'query_knowledge_base') {
                const query = String((call.args as { query?: string })?.query ?? '')
                const kb = bases.find((b) => b.id === activeBase)
                const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
                if (!embeddingModel) throw new Error('知识库没有可用的嵌入模型')
                const vector =
                  (await embedTexts([query], { ...settings.embedding, model: embeddingModel }))[0] ?? []
                const hits = await api.searchBase(activeBase, vector, 5, embeddingModel)
                content = JSON.stringify(hits)
              } else {
                const tool = tools.find((t) => t.name === call.name)
                if (!tool) {
                  isError = true
                  content = `未知工具：${call.name}`
                } else {
                  const result = await api.callTool(
                    tool.serverId,
                    tool.remoteName,
                    call.args as Record<string, unknown>,
                  )
                  content = resultText(result)
                  if (result && typeof result === 'object' && (result as { isError?: boolean }).isError) {
                    isError = true
                  }
                }
              }
            }
          } catch (e) {
            isError = true
            content = `tool error: ${String(e)}`
          }

          if (controller.signal.aborted) {
            commit(
              convo.map((m) =>
                m.id === toolMessageId
                  ? {
                      ...m,
                      parts: [
                        {
                          type: 'tool_result' as const,
                          id: call.id,
                          name: call.name,
                          content: '已取消',
                          isError: true,
                          status: 'done' as const,
                        },
                      ],
                    }
                  : m,
              ),
            )
            aborted = true
            break
          }

          commit(
            convo.map((m) =>
              m.id === toolMessageId
                ? {
                    ...m,
                    parts: [
                      {
                        type: 'tool_result' as const,
                        id: call.id,
                        name: call.name,
                        content,
                        isError,
                        status: 'done' as const,
                      },
                    ],
                  }
                : m,
            ),
          )
          await nextPaint()
        }
        if (aborted) break
      }
      if (!aborted) {
        const last = convo[convo.length - 1]
        if (last?.role === 'tool') {
          commit([
            ...convo,
            {
              id: uid(),
              role: 'assistant',
              parts: [{ type: 'text', text: '已达到工具调用步数上限，停止继续调用。' }],
              createdAt: Date.now(),
            },
          ])
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        aborted = true
      } else {
        ok = false
        setError(String(e))
      }
    } finally {
      abortRef.current = null
      if (viewTokenRef.current === runToken && !activeId) setActiveId(targetId)
      const lastUser = [...convo].reverse().find((m) => m.role === 'user')
      const title = (lastUser ? messageText(lastUser) : '').slice(0, 30) || '新对话'
      try {
        await api.saveConversation(targetId, title, JSON.stringify(convo))
        await reloadConversations()
        void runIndexing(true)
      } catch (e) {
        setError(`会话保存失败: ${String(e)}`)
      }
      if (!aborted && ok) {
        const bgProvider = utilityProvider ?? provider
        const bgModel = (utilityModel?.model ?? model.model).trim()
        if (settings.enableMemory && bgModel) {
          if (usedMemoryTool) {
            // The agent already wrote memory this turn. Keep the cheap gate as a
            // signal, but do not run a second extraction that can race the tools.
            void runMemoryGatekeeper(convo, bgProvider, bgModel).catch(() => undefined)
          } else {
            // Serialized: two quick turns must not run two pipelines against the
            // same memory snapshot. Failures are best-effort, never a chat banner.
            void enqueueMemoryPipeline(convo, bgProvider, bgModel)
              .then(() => refreshAll())
              .catch(() => undefined)
          }
        }
        if (bgModel) {
          void maybeGenerateTitle(convo, targetId, bgProvider, bgModel)
        }
      }
      setBusy(false)
    }
  }

  const addImages = async (files: File[]) => {
    const list = files.filter((file) => file.type.startsWith('image/'))
    if (list.length === 0) return
    const room = MAX_IMAGES - pendingImages.length
    if (room <= 0) {
      setNotice(`一条消息最多 ${MAX_IMAGES} 张图片`)
      return
    }
    try {
      const used = pendingImages.reduce((total, image) => total + image.bytes, 0)
      const next = await filesToImages(list.slice(0, room), used)
      setPendingImages((prev) => [...prev, ...next])
      setError('')
    } catch (e) {
      setError(String(e))
    }
  }

  const send = async () => {
    const text = input.trim()
    if ((!text && pendingImages.length === 0) || busy || loadingConversation) return
    if (!activeProvider || !activeModel) {
      setError('请先在设置中添加供应商和模型')
      return
    }
    const parts: MessagePart[] = []
    if (text) parts.push({ type: 'text', text })
    for (const image of pendingImages) {
      parts.push({
        type: 'image',
        dataUrl: image.dataUrl,
        mimeType: image.mimeType,
        name: image.name,
      })
    }
    const userMessage: Message = {
      id: uid(),
      role: 'user',
      parts,
      createdAt: Date.now(),
    }
    const next = [...messages, userMessage]
    setMessages(next)
    setInput('')
    setPendingImages([])
    await runChat(next, activeId || uid())
  }

  const regenerate = async () => {
    if (busy || loadingConversation) return
    const idx = messages.map((m) => m.role).lastIndexOf('user')
    if (idx < 0) return
    const base = messages.slice(0, idx + 1)
    setMessages(base)
    await runChat(base, activeId || uid())
  }

  const editAndRerun = async (id: string, text: string) => {
    if (busy || loadingConversation || !text.trim()) return
    const idx = messages.findIndex((m) => m.id === id)
    if (idx < 0) return
    const original = messages[idx]
    const images = original.parts.filter((part): part is ImagePart => part.type === 'image')
    const edited = messages.slice(0, idx + 1).map((m, i) =>
      i === idx
        ? {
            ...m,
            parts: [{ type: 'text' as const, text: text.trim() }, ...images],
          }
        : m,
    )
    setMessages(edited)
    await runChat(edited, activeId || uid())
  }

  const branchFrom = async (id: string) => {
    if (loadingConversation) return
    const idx = messages.findIndex((m) => m.id === id)
    if (idx < 0) return
    const slice = messages.slice(0, idx + 1)
    const newId = uid()
    const title = messageText(slice[idx]).slice(0, 30) || '分支对话'
    await api.saveConversation(newId, title, JSON.stringify(slice))
    loadTokenRef.current += 1
    viewTokenRef.current += 1
    setLoadingConversation(false)
    setActiveId(newId)
    markFollowing(true)
    setMessages(slice)
    await reloadConversations()
    setPage('chat')
    setNotice('已创建分支对话')
  }

  // Keep a valid active model when providers or models change.
  useEffect(() => {
    if (findModelSelection(settings, settings.activeModelId)) return
    const firstModel = settings.providers.flatMap((p) => p.models)[0]
    setSettings((s) => ({ ...s, activeModelId: firstModel?.id ?? '' }))
  }, [settings])

  // Dev-only: the self-test still needs a real endpoint, while the product UI
  // intentionally has no .env import.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (bootstrapped.current) return
    bootstrapped.current = true
    void (async () => {
      try {
        const envPath = import.meta.env.VITE_BESIDES_ENV_PATH ?? 'D:\\Sides\\.env'
        const env = await api.loadEnv(envPath)
        const baseUrl = (env.LLM_BASE_URL ?? '').trim()
        const model = (env.LLM_MODEL_ID ?? '').trim()
        if (!baseUrl || !model) throw new Error('.env 缺少 LLM_BASE_URL 或 LLM_MODEL_ID')
        const meta = inferModelMeta(model, 'openai-chat')
        setSettings((s) => ({
          ...s,
          providers: [
            {
              id: 'env-llm',
              name: `Env · ${model}`,
              protocol: 'openai-chat',
              baseUrl,
              apiKey: (env.LLM_API_KEY ?? '').trim(),
              models: [
                {
                  id: 'env-model',
                  model,
                  contextWindow: meta.contextWindow,
                  maxOutputTokens: meta.maxOutputTokens,
                  supportsReasoning: meta.supportsReasoning,
                  reasoningEffort: 'default',
                },
              ],
            },
            ...s.providers.filter((p) => p.id !== 'env-llm'),
          ],
          activeModelId: 'env-model',
          embedding: {
            baseUrl: env.EMBED_BASE_URL?.trim() || s.embedding.baseUrl,
            apiKey: env.EMBED_API_KEY?.trim() || s.embedding.apiKey,
            model: env.EMBED_MODEL_ID?.trim() || s.embedding.model,
          },
          mineruBaseUrl: env.MINERU_BASE_URL?.trim() || s.mineruBaseUrl,
        }))
      } catch (e) {
        setError(`自测读取 .env 失败：${String(e)}`)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Dev-only end-to-end probe that drives the real send() path.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.activeModelId || busy || autoSent.current) return
    autoSent.current = true
    setInput('只回复两个字母：ok')
  }, [settings.activeModelId, busy])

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
      const conversationsNow = await api.listConversations().catch(() => [])
      const stored = conversationsNow.find((c) => c.id === activeId)
      const reasoningChars = last.parts.reduce(
        (n, p) => n + (p.type === 'reasoning' ? p.text.length : 0),
        0,
      )
      await api.writeDebugLog(
        'selftest.log',
        [
          `model=${settings.activeModelId}`,
          `messages=${messages.length}`,
          `lastRole=${last.role}`,
          `lastText=${JSON.stringify(messageText(last).slice(0, 80))}`,
          `reasoningChars=${reasoningChars}`,
          `savedConversation=${stored ? 'yes' : 'no'}`,
          `error=${error || 'none'}`,
        ].join('\n'),
      )
      window.setTimeout(async () => {
        const latest = await api.listConversations().catch(() => [])
        const current = latest.find((c) => c.id === activeId)
        await api.writeDebugLog('selftest-title.log', `title=${current?.title ?? 'missing'}`)
      }, 8000)
    })()
  }, [busy, messages, settings.activeModelId, activeId, error])

  const testConnection = async () => {
    const provider = activeProvider
    const model = activeModel
    if (!provider || !model) {
      setTestResult('')
      setError('请先选择一个模型')
      return
    }
    setTesting(true)
    setTestResult('测试中…')
    setError('')
    try {
      const request: ChatRequest = {
        model: model.model,
        messages: [
          {
            id: 'test',
            role: 'user',
            parts: [{ type: 'text', text: '只回复两个字母：ok' }],
            createdAt: Date.now(),
          },
        ],
        maxTokens: model.maxOutputTokens,
        reasoningEffort: model.reasoningEffort,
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

  const pendingName =
    pendingFile?.name ?? (pendingPath ? (pendingPath.split(/[\\/]/).pop() ?? '') : '')

  const pickFile = async () => {
    if (!IN_TAURI) {
      document.getElementById('kb-file')?.click()
      return
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const picked = await open({
        multiple: false,
        directory: false,
        filters: [
          { name: '文档', extensions: ['pdf', 'md', 'txt', 'docx', 'png', 'jpg', 'jpeg'] },
        ],
      })
      if (typeof picked === 'string') {
        setPendingPath(picked)
        setPendingFile(null)
      }
    } catch (e) {
      setError(String(e))
    }
  }

  const addDocument = async (mineru: boolean) => {
    if (!selectedBase) {
      setError('请先在“全部知识库”里选择或创建一个知识库')
      return
    }
    if (importing) return
    if (!pendingFile && !pendingPath) {
      setError('请先选择文件')
      return
    }
    importCancelled.current = false
    setImporting(true)
    setImportName(pendingName)
    setImportStage('准备文件')
    setImportStarted(Date.now())
    setImportElapsed(0)
    setError('')
    setNotice('')
    const guard = () => {
      if (importCancelled.current) throw new Error('__cancelled__')
    }
    try {
      let sourcePath = pendingPath
      if (!sourcePath && pendingFile) {
        setImportStage('写入本地临时文件')
        const bytes = new Uint8Array(await pendingFile.arrayBuffer())
        guard()
        sourcePath = await api.writeUploadFileBase64(pendingFile.name, bytesToBase64(bytes))
        guard()
      }
      if (!sourcePath) throw new Error('无法读取所选文件')

      let texts: string[]
      if (mineru) {
        setImportStage('MinerU 上传并解析中，大文件可能需要几分钟')
        const text = await api.mineruConvert(sourcePath, settings.mineruBaseUrl, 2, '', false)
        guard()
        texts = chunkText(text)
      } else {
        setImportStage('读取文本')
        const text = pendingPath ? await api.readTextFile(pendingPath) : await pendingFile!.text()
        guard()
        texts = chunkText(text)
      }

      guard()
      setImportStage(`生成向量（${texts.length} 个分块）`)
      const kb = bases.find((b) => b.id === selectedBase)
      const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
      if (!embeddingModel) throw new Error('该知识库没有可用的嵌入模型')
      const embeddings = await embedTexts(texts, { ...settings.embedding, model: embeddingModel })
      guard()
      setImportStage('写入知识库')
      const count = await api.addDocument(
        selectedBase,
        pendingName,
        texts,
        embeddings,
        embeddingModel,
      )
      setPendingFile(null)
      setPendingPath('')
      setBases(await api.listBases())
      setNotice(`已写入 ${pendingName}：${count} 个分块`)
      setPage('kb')
    } catch (e) {
      if (String(e).includes('__cancelled__')) {
        setNotice('已取消导入')
      } else {
        setError(String(e))
      }
    } finally {
      setImporting(false)
      setImportStage('')
      setImportName('')
    }
  }

  const cancelImport = () => {
    importCancelled.current = true
    setImportStage('正在取消…')
  }

  const runKbSearch = async () => {
    if (!selectedBase || !kbSearch.trim()) return
    try {
      const kb = bases.find((b) => b.id === selectedBase)
      const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
      if (!embeddingModel) throw new Error('该知识库没有可用的嵌入模型')
      const vector =
        (await embedTexts([kbSearch], { ...settings.embedding, model: embeddingModel }))[0] ?? []
      setKbHits(await api.searchBase(selectedBase, vector, 5, embeddingModel))
    } catch (e) {
      setError(String(e))
    }
  }

  // Dev-only KB probe: real embeddings -> SQLite add -> cosine search -> cleanup.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.embedding.baseUrl || !settings.embedding.model || kbRan.current) return
    kbRan.current = true
    void (async () => {
      const lines: string[] = []
      let baseId = 0
      try {
        for (const old of await api.listBases()) {
          if (old.name === 'selftest-kb') await api.deleteBase(old.id).catch(() => undefined)
        }
        baseId = await api.createBase('selftest-kb', settings.embedding.model)
        lines.push(`createBase=${baseId}`)
        const texts = [
          'BeSides 使用 Tauri v2 和 React 构建桌面应用。',
          '知识库使用 bge-m3 远程嵌入模型。',
          'MinerU 负责解析 PDF 与扫描件。',
        ]
        const vectors = await embedTexts(texts, settings.embedding)
        lines.push(`vectors=${vectors.length}x${vectors[0]?.length ?? 0}`)
        const count = await api.addDocument(baseId, 'selftest.txt', texts, vectors, settings.embedding.model)
        lines.push(`addDocument=${count}`)
        const listedFiles = await api.listFiles(baseId)
        lines.push(`files=${JSON.stringify(listedFiles)}`)
        const base = (await api.listBases()).find((b) => b.id === baseId)
        lines.push(`stats=${base?.fileCount ?? '?'}f/${base?.chunkCount ?? '?'}c`)

        const pdf =
          'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA1MyA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDMwIDEyMCBUZCAoSGVsbG8gQmVTaWRlcyBQREYgdGVzdCkgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzNDQgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MTQKJSVFT0YK'
        const pdfPath = await api.writeUploadFileBase64('selftest.pdf', pdf)
        const mineruText = await api.mineruConvert(
          pdfPath,
          settings.mineruBaseUrl,
          2,
          '',
          true,
        )
        lines.push(`mineru=${JSON.stringify(mineruText.slice(0, 60))}`)
        const query = (await embedTexts(['嵌入模型是什么'], settings.embedding))[0] ?? []
        const hits = await api.searchBase(baseId, query, 2, settings.embedding.model)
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

  // Dev-only history probe: keyword + semantic search, archive, trash, restore, purge.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.embedding.baseUrl || !settings.embedding.model || historyRan.current) return
    historyRan.current = true
    void (async () => {
      const lines: string[] = []
      const id = `selftest-history-${Date.now()}`
      try {
        // Remove leftovers from an interrupted self-test run.
        for (const view of ['active', 'archived', 'trash'] as const) {
          for (const conv of await api.listConversations(view)) {
            if (conv.title === '自测历史检索' || conv.id.startsWith('selftest-history-')) {
              await api.purgeConversations([conv.id]).catch(() => undefined)
            }
          }
        }
        const convo = [
          {
            id: 'hu1',
            role: 'user',
            parts: [{ type: 'text', text: '自测历史标记：导航栏宽度是 268px。' }],
            createdAt: Date.now(),
          },
          {
            id: 'ha1',
            role: 'assistant',
            parts: [{ type: 'text', text: '收到，这个标记只用于历史检索自测。' }],
            createdAt: Date.now(),
          },
        ]
        await api.saveConversation(id, '自测历史检索', JSON.stringify(convo))
        const activeRows = await api.listConversations('active')
        lines.push(`saved=${activeRows.find((c) => c.id === id)?.messageCount ?? 'missing'}`)

        const keyword = await api.searchHistoryFts('自测历史标记', 20)
        lines.push(`keyword=${keyword.filter((h) => h.convId === id).length}`)

        const model = settings.embedding.model
        const pending = (await api.historyIndexPending(model, 50)).filter((p) => p.convId === id)
        lines.push(`pending=${pending.length}`)
        try {
          for (const msg of pending) {
            const chunks = chunkText(msg.text)
            const vectors = await embedTexts(chunks, settings.embedding)
            await api.historyPutEmbeddings(id, msg.msgId, model, msg.hash, chunks, vectors)
          }
          const [queryVector] = await embedTexts(['侧边栏有多宽'], settings.embedding)
          const semantic = await api.searchHistoryVectors(model, queryVector, 20)
          lines.push(`semantic=${semantic.filter((h) => h.convId === id).length}`)
          const stats = await api.historyIndexStats(model)
          lines.push(`stats=${stats.indexed}/${stats.messages}`)
        } catch (e) {
          lines.push(`semanticError=${String(e)}`)
        }

        // Same code path the chat tool uses.
        const toolSearch = JSON.parse(
          await runHistoryTool(
            'search_conversations',
            { query: '自测历史标记' },
            { embedding: settings.embedding },
          ),
        ) as { count?: number; results?: Array<{ conversationId?: string }> }
        lines.push(
          `toolSearch=${toolSearch.count ?? 0} hit=${toolSearch.results?.[0]?.conversationId === id}`,
        )
        const toolRead = JSON.parse(
          await runHistoryTool(
            'read_conversation',
            { conversationId: id },
            { embedding: settings.embedding },
          ),
        ) as { messages?: unknown[] }
        lines.push(`toolRead=${toolRead.messages?.length ?? 0}`)

        await api.setConversationState([id], 'archive')
        const inActive = (await api.listConversations('active')).some((c) => c.id === id)
        const inArchive = (await api.listConversations('archived')).some((c) => c.id === id)
        lines.push(`archive active=${inActive} archived=${inArchive}`)

        await api.setConversationState([id], 'trash')
        const inTrash = (await api.listConversations('trash')).some((c) => c.id === id)
        const trashHits = await api.searchHistoryFts('自测历史标记', 20)
        lines.push(
          `trash listed=${inTrash} searchable=${trashHits.some((h) => h.convId === id)}`,
        )

        await api.setConversationState([id], 'restore')
        const restored = (await api.listConversations('active')).some((c) => c.id === id)
        lines.push(`restored=${restored}`)

        await api.purgeConversations([id])
        const gone = !(await api.listConversations('active')).some((c) => c.id === id)
        lines.push(`purged=${gone}`)

        // Real memory write path: add -> duplicate -> versioned archive -> delete.
        const content = `自测记忆 ${Date.now()}`
        const [addedMemory] = await api.applyMemories([
          { action: 'add', type: 'workflow', content, source: 'tool', scope: 'global' },
        ])
        lines.push(`memoryAdd=${addedMemory?.status ?? 'missing'}`)
        if (addedMemory?.id) {
          const [duplicate] = await api.applyMemories([
            { action: 'add', type: 'workflow', content: `${content}。`, source: 'extracted' },
          ])
          lines.push(`memoryDuplicate=${duplicate?.status ?? 'missing'}`)
          const [archived] = await api.applyMemories([
            {
              action: 'archive',
              id: addedMemory.id,
              source: 'tool',
              expectedUpdatedAt: Number(addedMemory.entry?.updatedAt ?? 0),
            },
          ])
          lines.push(`memoryArchive=${archived?.status ?? 'missing'}`)
          await api.deleteMemory(addedMemory.id)
        }
      } catch (e) {
        lines.push(`exception=${String(e)}`)
      }
      await api.writeDebugLog('selftest-history.log', lines.join('\n'))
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
        const listed = (await api.listTools()).tools
        lines.push(`tools=${JSON.stringify(listed.map((t) => t.name))}`)
        const uploadTool = listed.find((t) => t.remoteName === 'upload_file_to_gradio')
        if (uploadTool) {
          const path = await api.writeUploadFileBase64(
            'selftest.txt',
            btoa('hello mineru'),
          )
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

  const title = [...conversations, ...archivedConversations, ...trashedConversations].find(
    (c) => c.id === activeId,
  )?.title || '新对话'
  const toolErrorCount = Object.keys(toolErrors).length
  const historyTools = settings.enableHistoryTool ? HISTORY_TOOL_SCHEMAS : []
  const memoryTools =
    settings.enableMemory && settings.enableMemoryTools ? MEMORY_TOOL_SCHEMAS : []
  const toolCount =
    tools.length + LOCAL_TOOLS.length + historyTools.length + memoryTools.length
  const toolNames = [
    ...tools.map((t) => t.name),
    ...LOCAL_TOOLS.map((t) => t.name),
    ...historyTools.map((t) => t.name),
    ...memoryTools.map((t) => t.name),
  ]
  const legacyMineruServers = servers.filter(
    (s) => s.id === 'mineru-gradio' || s.id === 'mineru-upload',
  )
  const themeLabel = theme === 'system' ? '跟随系统' : theme === 'light' ? '浅色' : '深色'
  const themeIcon: IconName = theme === 'system' ? 'monitor' : theme === 'light' ? 'sun' : 'moon'
  const historyRows = historyTab === 'archived' ? archivedConversations : trashedConversations
  const activeMemories = memories.filter((m) => String(m.status ?? 'active') === 'active')
  const archivedMemories = memories.filter((m) => String(m.status) === 'archived')
  const historyGroups = groupHistoryHits(historyHits)
  const allHistorySelected =
    historyRows.length > 0 && historyRows.every((c) => historySelection.has(c.id))

  const toggleHistoryRow = (id: string) => {
    setHistoryConfirm('')
    setHistorySelection((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllHistory = () => {
    setHistoryConfirm('')
    setHistorySelection(allHistorySelected ? new Set() : new Set(historyRows.map((c) => c.id)))
  }

  const jumpToHit = async (convId: string, msgId: string) => {
    await openConversation(convId, msgId)
    setPage('chat')
  }

  /** Destructive actions need a second click instead of a blocking dialog. */
  const confirmThen = (kind: 'purge' | 'empty', ids: string[]) => {
    if (historyConfirm !== kind) {
      setHistoryConfirm(kind)
      window.setTimeout(
        () => setHistoryConfirm((current) => (current === kind ? '' : current)),
        4000,
      )
      return
    }
    void applyHistoryAction('purge', ids)
  }

  const cycleTheme = () => {
    setTheme((t) => (t === 'system' ? 'light' : t === 'light' ? 'dark' : 'system'))
  }

  const copyMessage = async (m: Message) => {
    try {
      await navigator.clipboard.writeText(messageText(m))
      setCopiedId(m.id)
      setTimeout(() => setCopiedId(''), 1400)
    } catch {
      // clipboard unavailable
    }
  }

  const patchProvider = (id: string, patch: Partial<ProviderSetting>) => {
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }))
  }

  const fetchModels = async (p: ProviderSetting) => {
    if (!p.baseUrl.trim()) {
      setModelFetchStatus((s) => ({ ...s, [p.id]: '先填写 Base URL' }))
      return
    }
    setModelFetchStatus((s) => ({ ...s, [p.id]: '拉取中…' }))
    try {
      const fetchFn = await getFetch()
      const headers: Record<string, string> = {}
      if (p.protocol === 'anthropic') {
        headers['x-api-key'] = p.apiKey
        headers['anthropic-version'] = '2023-06-01'
      } else {
        headers.Authorization = `Bearer ${p.apiKey}`
      }
      const res = await fetchFn(
        joinUrl(p.baseUrl, p.protocol === 'anthropic' ? 'v1/models' : 'models'),
        { method: 'GET', headers },
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { data?: Array<{ id?: string }> }
      const ids = [
        ...new Set((json.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean)),
      ]
      setModelOptions((s) => ({ ...s, [p.id]: ids }))
      setModelFetchStatus((s) => ({
        ...s,
        [p.id]: ids.length ? `已拉取 ${ids.length} 个模型，点模型 ID 可选择` : '接口没有返回模型列表',
      }))
    } catch (e) {
      setModelFetchStatus((s) => ({ ...s, [p.id]: `拉取失败：${String(e)}` }))
    }
  }

  const detectModel = async (p: ProviderSetting, m: ModelSetting) => {
    if (!m.model.trim()) {
      setMetaStatus((s) => ({ ...s, [m.id]: '先填写模型 ID' }))
      return
    }
    setMetaStatus((s) => ({ ...s, [m.id]: '检测中…' }))
    const meta = await detectModelMeta(p, m.model)
    patchModel(p.id, m.id, {
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens,
      supportsReasoning: meta.supportsReasoning,
    })
    setMetaStatus((s) => ({
      ...s,
      [m.id]: `${meta.source === 'remote' ? '来自接口元数据' : '来自本地模型表'}：上下文 ${meta.contextWindow.toLocaleString()} / 输出 ${meta.maxOutputTokens.toLocaleString()}`,
    }))
  }

  const patchModel = (providerId: string, modelId: string, patch: Partial<ModelSetting>) => {
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, ...patch } : m)) }
          : p,
      ),
    }))
  }

  const addModel = (providerId: string) => {
    const modelId = uid()
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: [...p.models, { id: modelId, model: '', reasoningEffort: 'default' }] }
          : p,
      ),
      activeModelId: s.activeModelId || modelId,
    }))
  }

  const removeProvider = (providerId: string) => {
    setSettings((s) => {
      const providers = s.providers.filter((p) => p.id !== providerId)
      const remaining = providers.flatMap((p) => p.models)
      return {
        ...s,
        providers,
        activeModelId: remaining.some((m) => m.id === s.activeModelId)
          ? s.activeModelId
          : (remaining[0]?.id ?? ''),
        utilityModelId: remaining.some((m) => m.id === s.utilityModelId)
          ? s.utilityModelId
          : '',
      }
    })
  }

  const removeModel = (providerId: string, modelId: string) => {
    setSettings((s) => {
      const providers = s.providers.map((p) =>
        p.id === providerId ? { ...p, models: p.models.filter((m) => m.id !== modelId) } : p,
      )
      const remaining = providers.flatMap((p) => p.models)
      return {
        ...s,
        providers,
        activeModelId:
          s.activeModelId === modelId ? (remaining[0]?.id ?? '') : s.activeModelId,
        utilityModelId:
          s.utilityModelId === modelId || !remaining.some((m) => m.id === s.utilityModelId)
            ? ''
            : s.utilityModelId,
      }
    })
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <LogoMark size={36} />
          </div>
          <div className="brand-text">
            <div className="brand-name">BeSides</div>
            <div className="brand-sub">personal assistant</div>
          </div>
        </div>

        <button className="new-chat" onClick={newConversation}>
          <Icon name="plus" size={17} />
          <span>新对话</span>
        </button>

        <nav className="nav">
          {NAV.map((item) => (
            <button
              key={item.id}
              className={`nav-item${page === item.id ? ' active' : ''}`}
              title={item.label}
              onClick={() => setPage(item.id)}
            >
              <Icon name={item.icon} size={17} />
              <span>{item.label}</span>
              {item.id === 'mcp' && tools.length > 0 && <em className="nav-count">{tools.length}</em>}
            </button>
          ))}
        </nav>

        <div className="conv-section">
          <div className="conv-head">
            <span>最近对话</span>
            <span>{conversations.length}</span>
          </div>
          <div className="conv-list">
            {conversations.map((c) => (
              <div
                key={c.id}
                className={`conv-item${c.id === activeId ? ' active' : ''}`}
                onClick={() => {
                  if (!busy) void openConversation(c.id)
                }}
              >
                <span className="conv-title">{c.title || '未命名'}</span>
                <span className="conv-actions">
                  <button
                    className="icon-btn conv-del"
                    disabled={busy}
                    aria-label="归档对话"
                    title="归档"
                    onClick={(e) => {
                      e.stopPropagation()
                      void archiveConversation(c.id)
                    }}
                  >
                    <Icon name="archive" size={14} />
                  </button>
                  <button
                    className="icon-btn conv-del"
                    disabled={busy}
                    aria-label="移入回收站"
                    title="移入回收站"
                    onClick={(e) => {
                      e.stopPropagation()
                      void trashConversation(c.id)
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </span>
              </div>
            ))}
            {conversations.length === 0 && <div className="conv-empty">还没有对话</div>}
          </div>
          <div className="conv-links">
            <button
              onClick={() => {
                setPage('history')
                setHistoryTab('archived')
              }}
            >
              已归档 {archivedConversations.length}
            </button>
            <button
              onClick={() => {
                setPage('history')
                setHistoryTab('trash')
              }}
            >
              回收站 {trashedConversations.length}
            </button>
          </div>
        </div>

        <div className="sidebar-foot">
          <button className="theme-toggle" onClick={cycleTheme} title={`主题：${themeLabel}`}>
            <Icon name={themeIcon} size={16} />
            <span>{themeLabel}</span>
          </button>
          <span className="version">v0.1.0</span>
        </div>
      </aside>

      <main className="main">
        {(error || notice) && (
          <div className={`banner ${error ? 'danger' : 'ok'}`}>
            <span>{error || notice}</span>
            <button
              className="icon-btn"
              aria-label="关闭"
              onClick={() => {
                setError('')
                setNotice('')
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        )}

        {page === 'chat' && (
          <div className="chat">
            <header className="chat-header">
              <div className="chat-heading">
                <div className="chat-title">{title}</div>
                <div className="chat-sub">
                  {messages.length > 0 ? `${messages.length} 条消息` : '开始一段新对话'}
                </div>
              </div>
              <div className="chat-controls">
                <label className="control">
                  <Icon name="cpu" size={15} />
                  <select
                    value={settings.activeModelId}
                    onChange={(e) => setSettings({ ...settings, activeModelId: e.target.value })}
                  >
                    {settings.providers.every((p) => p.models.length === 0) && (
                      <option value="">未配置模型</option>
                    )}
                    {settings.providers.map((p) => (
                      <optgroup key={p.id} label={p.name}>
                        {p.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.model || '未命名模型'}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                <label className="control">
                  <Icon name="library" size={15} />
                  <select value={activeBase} onChange={(e) => setActiveBase(Number(e.target.value))}>
                    <option value={0}>不绑定知识库</option>
                    {bases.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button className="icon-btn" title="刷新工具" onClick={() => void refreshAll()}>
                  <Icon name="refresh" size={16} />
                </button>
                <button
                  className={`icon-btn${mapOpen ? ' active' : ''}`}
                  title="对话大纲"
                  aria-label="对话大纲"
                  onClick={() => setMapOpen((v) => !v)}
                >
                  <Icon name="list" size={16} />
                </button>
                <button
                  className={`control static${toolErrorCount > 0 ? ' warn' : ''}`}
                  onClick={() => setPage('mcp')}
                  title={
                    toolCount > 0
                      ? toolNames.join('\n')
                      : toolErrorCount > 0
                        ? 'MCP 连接失败，点开查看原因'
                        : '没有可用工具'
                  }
                >
                  <Icon name="plug" size={15} />
                  <span>工具 {toolCount}</span>
                </button>
              </div>
            </header>

            <div className="thread-wrap">
              <ChatMap
                messages={messages}
                containerRef={messagesRef}
                open={mapOpen}
                onClose={() => setMapOpen(false)}
              />
              <div className="messages" ref={messagesRef} onScroll={onMessagesScroll}>
              {messages.length === 0 ? (
                <div className="empty">
                  <div className="empty-mark">B</div>
                  <h1>今天想聊点什么？</h1>
                  <p>模型、MCP 工具、知识库和长期记忆都已就位。</p>
                  <div className="suggestions">
                    {[
                      '帮我把这个需求拆成任务清单',
                      '解释一下 MCP 和普通 API 的区别',
                      '用三句话总结今天的会议记录',
                    ].map((s) => (
                      <button
                        key={s}
                        onClick={() => {
                          setInput(s)
                          inputRef.current?.focus()
                        }}
                      >
                        <Icon name="spark" size={14} />
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="thread">
                  {messages.map((m, index) => (
                    <MessageRow
                      key={m.id}
                      message={m}
                      streaming={m.id === 'streaming'}
                      focus={m.id === focusMessageId}
                      copied={copiedId === m.id}
                      isLast={index === messages.length - 1}
                      follow={following}
                      onCopy={() => void copyMessage(m)}
                      onRegenerate={() => void regenerate()}
                      onEdit={(text) => void editAndRerun(m.id, text)}
                      onBranch={() => void branchFrom(m.id)}
                    />
                  ))}
                </div>
              )}
              </div>
              {!following && messages.length > 0 && (
                <button className="to-bottom" onClick={scrollToBottom} aria-label="回到底部">
                  <Icon name="chevron" size={14} />
                  回到底部
                </button>
              )}
            </div>

            <div
              className="composer-wrap"
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types).includes('Files')) {
                  e.preventDefault()
                  setDragging(true)
                }
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                if (e.dataTransfer.files.length > 0) void addImages(Array.from(e.dataTransfer.files))
              }}
            >
              {pendingImages.length > 0 && (
                <div className="attach-strip">
                  {pendingImages.map((image) => (
                    <div className="attach-thumb" key={image.id}>
                      <img src={image.dataUrl} alt={image.name ?? '图片'} />
                      <button
                        className="attach-remove"
                        aria-label="移除图片"
                        onClick={() =>
                          setPendingImages((prev) => prev.filter((item) => item.id !== image.id))
                        }
                      >
                        <Icon name="x" size={11} />
                      </button>
                      <span className="attach-size">
                        {Math.max(1, Math.round(image.bytes / 1024))} KB
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className={`composer${dragging ? ' dragging' : ''}`}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files?.length) void addImages(Array.from(e.target.files))
                    e.target.value = ''
                  }}
                />
                <button
                  className="icon-btn attach-btn"
                  title="添加图片"
                  aria-label="添加图片"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="image" size={17} />
                </button>
                <textarea
                  ref={inputRef}
                  value={input}
                  rows={1}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void send()
                    }
                  }}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData.files)
                    if (files.length > 0) {
                      e.preventDefault()
                      void addImages(files)
                    }
                  }}
                  placeholder={
                    pendingImages.length > 0 ? '给这些图片补充说明（可留空）' : '输入消息，Enter 发送'
                  }
                />
                {busy ? (
                  <button className="send-btn stop" onClick={stop} aria-label="停止生成">
                    <Icon name="stop" size={18} />
                  </button>
                ) : (
                  <button
                    className="send-btn"
                    disabled={(!input.trim() && pendingImages.length === 0) || loadingConversation}
                    onClick={() => void send()}
                    aria-label="发送"
                  >
                    <Icon name="send" size={18} />
                  </button>
                )}
              </div>
              <div className="composer-hint">
                <span>Enter 发送 · Shift+Enter 换行 · 可粘贴或拖入图片</span>
                <span>{activeModel ? activeModel.model || activeProvider?.name : '未选择模型'}</span>
              </div>
            </div>
          </div>
        )}

        {page === 'settings' && (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>设置</h2>
                <p>模型、后台任务与知识库的默认配置</p>
              </div>

              <Section
                title="供应商"
                desc="一个供应商可配置多个模型，共用 Base URL 与 Key"
                actions={
                  <>
                    <button
                      className="btn"
                      disabled={testing || !settings.activeModelId}
                      onClick={() => void testConnection()}
                    >
                      {testing ? '测试中…' : '测试当前模型'}
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        const providerId = uid()
                        const modelId = uid()
                        setSettings((s) => ({
                          ...s,
                          providers: [
                            ...s.providers,
                            {
                              id: providerId,
                              name: '新供应商',
                              protocol: 'openai-chat',
                              baseUrl: '',
                              apiKey: '',
                              models: [{ id: modelId, model: '', reasoningEffort: 'default' }],
                            },
                          ],
                          activeModelId: s.activeModelId || modelId,
                        }))
                      }}
                    >
                      <Icon name="plus" size={15} /> 添加
                    </button>
                  </>
                }
              >
                {testResult && (
                  <div className={`test-result${/成功/.test(testResult) ? ' ok' : testResult ? ' danger' : ''}`}>
                    {testResult}
                  </div>
                )}
                {settings.providers.length === 0 && (
                  <div className="empty-inline">还没有供应商，点右上角添加，手动填写 Base URL、模型和 Key。</div>
                )}
                {settings.providers.map((p) => (
                  <div className="provider-card" key={p.id}>
                    <div className="provider-head">
                      <span
                        className={`dot${p.models.some((m) => m.id === settings.activeModelId) ? ' on' : ''}`}
                      />
                      <input
                        className="provider-name"
                        value={p.name}
                        onChange={(e) => patchProvider(p.id, { name: e.target.value })}
                      />
                      <select
                        value={p.protocol}
                        onChange={(e) => patchProvider(p.id, { protocol: e.target.value as ProviderConfig['protocol'] })}
                      >
                        <option value="openai-chat">Chat Completions</option>
                        <option value="openai-responses">Responses</option>
                        <option value="anthropic">Anthropic</option>
                      </select>
                      <button className="btn small" onClick={() => void fetchModels(p)}>
                        <Icon name="refresh" size={14} /> 拉取模型
                      </button>
                      <button
                        className="icon-btn danger"
                        aria-label="删除供应商"
                        onClick={() => removeProvider(p.id)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                    <div className="provider-grid provider-endpoint">
                      <Field label="Base URL">
                        <input value={p.baseUrl} onChange={(e) => patchProvider(p.id, { baseUrl: e.target.value })} />
                      </Field>
                      <Field label="API Key">
                        <input
                          type="password"
                          value={p.apiKey}
                          onChange={(e) => patchProvider(p.id, { apiKey: e.target.value })}
                        />
                      </Field>
                    </div>
                    {modelFetchStatus[p.id] && (
                      <div className="field-hint">{modelFetchStatus[p.id]}</div>
                    )}
                    <div className="model-list">
                      {p.models.map((m) => (
                        <div className="model-row" key={m.id}>
                          <Field label="模型 ID">
                            <input
                              value={m.model}
                              placeholder="例如 Qwen3.8-Flash-Next"
                              list={`models-${p.id}`}
                              onChange={(e) => patchModel(p.id, m.id, { model: e.target.value })}
                              onBlur={() => {
                                if (m.contextWindow || m.maxOutputTokens) return
                                const meta = inferModelMeta(m.model, p.protocol)
                                patchModel(p.id, m.id, {
                                  contextWindow: meta.contextWindow,
                                  maxOutputTokens: meta.maxOutputTokens,
                                  supportsReasoning: meta.supportsReasoning,
                                })
                              }}
                            />
                          </Field>
                          <Field label="上下文">
                            <input
                              type="number"
                              min={0}
                              value={m.contextWindow ?? ''}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  contextWindow: Number(e.target.value) > 0 ? Number(e.target.value) : undefined,
                                })
                              }
                            />
                          </Field>
                          <Field label="最大输出">
                            <input
                              type="number"
                              min={0}
                              value={m.maxOutputTokens ?? ''}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  maxOutputTokens: Number(e.target.value) > 0 ? Number(e.target.value) : undefined,
                                })
                              }
                            />
                          </Field>
                          <Field label="思考强度">
                            <select
                              value={m.reasoningEffort ?? 'default'}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  reasoningEffort: e.target.value as ReasoningEffort,
                                })
                              }
                            >
                              <option value="default">默认</option>
                              <option value="off">关闭</option>
                              <option value="low">低</option>
                              <option value="medium">中</option>
                              <option value="high">高</option>
                            </select>
                          </Field>
                          <button className="btn small model-detect" onClick={() => void detectModel(p, m)}>
                            <Icon name="spark" size={14} /> 检测
                          </button>
                          <button
                            className="icon-btn danger"
                            aria-label="删除模型"
                            onClick={() => removeModel(p.id, m.id)}
                          >
                            <Icon name="trash" size={15} />
                          </button>
                          {(metaStatus[m.id] || m.supportsReasoning === false) && (
                            <div className="field-hint model-row-hint">
                              {metaStatus[m.id] ?? '本地模型表未标记该模型支持思考强度，非默认值可能被忽略。'}
                            </div>
                          )}
                        </div>
                      ))}
                      <div className="model-actions">
                        <button className="btn small" onClick={() => addModel(p.id)}>
                          <Icon name="plus" size={14} /> 添加模型
                        </button>
                        <span className="field-hint">同一供应商下的模型共用 Base URL 和 API Key。</span>
                      </div>
                    </div>
                    <datalist id={`models-${p.id}`}>
                      {(modelOptions[p.id] ?? []).map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  </div>
                ))}
              </Section>

              <Section title="后台模型" desc="记忆整理与对话标题使用，可以和聊天模型不同">
                <Field label="模型" hint="留空表示跟随当前聊天模型">
                  <select
                    value={settings.utilityModelId}
                    onChange={(e) => setSettings({ ...settings, utilityModelId: e.target.value })}
                  >
                    <option value="">跟随当前聊天模型</option>
                    {settings.providers.map((p) =>
                      p.models.length > 0 ? (
                        <optgroup key={p.id} label={p.name}>
                          {p.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.model || '未命名模型'}
                            </option>
                          ))}
                        </optgroup>
                      ) : null,
                    )}
                  </select>
                </Field>
                <div className="field-hint">
                  聊天可以用大模型，记忆与标题建议用更小更快的模型；失败不会影响聊天。
                </div>
              </Section>

              <Section title="对话" desc="系统提示词与记忆行为">
                <Field label="系统提示词">
                  <textarea
                    rows={4}
                    value={settings.systemPrompt}
                    onChange={(e) => setSettings({ ...settings, systemPrompt: e.target.value })}
                    placeholder="例如：回答简洁，先给结论。"
                  />
                </Field>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">对话后自动整理长期记忆</div>
                    <div className="field-hint">后台运行 Gatekeeper → Extract → Smart Add。</div>
                  </div>
                  <button
                    className={`switch${settings.enableMemory ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableMemory}
                    onClick={() => setSettings({ ...settings, enableMemory: !settings.enableMemory })}
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">允许助手修改记忆</div>
                    <div className="field-hint">
                      提供 memory_save / memory_archive；删除只归档，可在「历史与归档」恢复。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.enableMemoryTools ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableMemoryTools}
                    disabled={!settings.enableMemory}
                    onClick={() =>
                      setSettings({ ...settings, enableMemoryTools: !settings.enableMemoryTools })
                    }
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">允许模型检索历史对话</div>
                    <div className="field-hint">
                      提供 search_conversations 与 read_conversation 两个工具；回收站内容不会被读取。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.enableHistoryTool ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableHistoryTool}
                    onClick={() =>
                      setSettings({ ...settings, enableHistoryTool: !settings.enableHistoryTool })
                    }
                  >
                    <span />
                  </button>
                </div>
                <Field
                  label="历史图片携带轮数"
                  hint="仅最近几条带图的用户消息会随请求携带图片，更早的只在本地保留、不重发给模型。"
                >
                  <select
                    value={String(clampImageTurns(settings.historyImageTurns))}
                    onChange={(e) =>
                      setSettings({ ...settings, historyImageTurns: Number(e.target.value) })
                    }
                  >
                    {Array.from(
                      { length: IMAGE_KEEP_MAX - IMAGE_KEEP_MIN + 1 },
                      (_, i) => IMAGE_KEEP_MIN + i,
                    ).map((n) => (
                      <option key={n} value={String(n)}>
                        最近 {n} 条
                      </option>
                    ))}
                  </select>
                </Field>
              </Section>

              <Section title="嵌入" desc="bge-m3，OpenAI 兼容 /embeddings">
                <div className="provider-grid">
                  <Field label="Base URL">
                    <input
                      value={settings.embedding.baseUrl}
                      onChange={(e) =>
                        setSettings({ ...settings, embedding: { ...settings.embedding, baseUrl: e.target.value } })
                      }
                    />
                  </Field>
                  <Field label="模型" hint="新建知识库默认使用此模型；每个库创建后固定。">
                    <input
                      value={settings.embedding.model}
                      onChange={(e) =>
                        setSettings({ ...settings, embedding: { ...settings.embedding, model: e.target.value } })
                      }
                    />
                  </Field>
                  <Field label="API Key">
                    <input
                      type="password"
                      value={settings.embedding.apiKey}
                      onChange={(e) =>
                        setSettings({ ...settings, embedding: { ...settings.embedding, apiKey: e.target.value } })
                      }
                    />
                  </Field>
                </div>
              </Section>

              <Section title="供应商原生工具" desc="必须直连官方 API endpoint">
                <Field label="工具类型" hint="逗号分隔，例如 deepseek_web_search, deepseek_read_url">
                  <input
                    value={settings.providerTools.join(', ')}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        providerTools: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </Field>
              </Section>

              <Section title="MinerU" desc="知识库解析服务地址">
                <Field label="服务地址">
                  <input
                    value={settings.mineruBaseUrl}
                    onChange={(e) => setSettings({ ...settings, mineruBaseUrl: e.target.value })}
                  />
                </Field>
              </Section>
            </div>
          </div>
        )}

        {page === 'history' && (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>历史与归档</h2>
                <p>关键词与语义混合检索；归档和回收站也在这里批量管理</p>
              </div>

              <div className="tabs">
                <button
                  className={`tab${historyTab === 'search' ? ' active' : ''}`}
                  onClick={() => setHistoryTab('search')}
                >
                  <Icon name="search" size={14} /> 搜索
                </button>
                <button
                  className={`tab${historyTab === 'archived' ? ' active' : ''}`}
                  onClick={() => setHistoryTab('archived')}
                >
                  <Icon name="archive" size={14} /> 已归档
                  <em>{archivedConversations.length}</em>
                </button>
                <button
                  className={`tab${historyTab === 'trash' ? ' active' : ''}`}
                  onClick={() => setHistoryTab('trash')}
                >
                  <Icon name="trash" size={14} /> 回收站
                  <em>{trashedConversations.length}</em>
                </button>
                <button
                  className={`tab${historyTab === 'memory' ? ' active' : ''}`}
                  onClick={() => setHistoryTab('memory')}
                >
                  <Icon name="brain" size={14} /> 记忆归档
                  <em>{archivedMemories.length}</em>
                </button>
              </div>

              {historyTab === 'search' && (
                <Section title="搜索对话" desc="标题和消息正文都会匹配，Ctrl + K 可随时打开">
                  <div className="history-search">
                    <Icon name="search" size={16} />
                    <input
                      ref={historyInputRef}
                      value={historyQuery}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                      placeholder="搜索标题或消息内容，例如「部署脚本」"
                    />
                    {historyQuery && (
                      <button
                        className="icon-btn"
                        aria-label="清空搜索"
                        onClick={() => setHistoryQuery('')}
                      >
                        <Icon name="x" size={14} />
                      </button>
                    )}
                  </div>
                  <div className="history-meta">
                    <span>
                      {historySearching
                        ? '搜索中…'
                        : historyQuery.trim()
                          ? `${historyHits.length} 条结果`
                          : '输入关键词开始搜索'}
                    </span>
                    <span className="history-index">
                      {indexStats && indexStats.messages > 0
                        ? `语义索引 ${indexStats.indexed}/${indexStats.messages}`
                        : '语义索引尚未建立'}
                    </span>
                    <button
                      className="btn small"
                      disabled={indexing}
                      onClick={() => void runIndexing(false)}
                    >
                      <Icon name="refresh" size={13} /> {indexing ? '索引中…' : '补全索引'}
                    </button>
                  </div>

                  {historyGroups.map((group) => (
                    <div className="history-group" key={group.convId}>
                      <div className="history-group-head">
                        <button
                          className="history-conv"
                          onClick={() => void jumpToHit(group.convId, group.items[0].msgId)}
                        >
                          {group.title || '未命名'}
                        </button>
                        {group.archived && <span className="pill">已归档</span>}
                        <span className="history-when">{formatDate(group.updatedAt)}</span>
                      </div>
                      {group.items.map((hit) => (
                        <button
                          className="history-hit"
                          key={`${hit.msgId}-${hit.sources.join('')}`}
                          onClick={() => void jumpToHit(hit.convId, hit.msgId)}
                        >
                          <span className="hit-role">
                            {hit.role === 'title' ? '标题' : hit.role === 'user' ? '你' : 'AI'}
                          </span>
                          <span className="hit-text">
                            {highlightParts(hit.text, historyQuery).map((part, i) =>
                              part.hit ? (
                                <mark key={i}>{part.text}</mark>
                              ) : (
                                <span key={i}>{part.text}</span>
                              ),
                            )}
                          </span>
                          {hit.sources.includes('semantic') && (
                            <span className="hit-src">语义</span>
                          )}
                        </button>
                      ))}
                    </div>
                  ))}
                  {historyQuery.trim() && !historySearching && historyHits.length === 0 && (
                    <div className="history-empty">
                      没有匹配的对话。换个说法试试，或先点「补全索引」。
                    </div>
                  )}
                </Section>
              )}

              {(historyTab === 'archived' || historyTab === 'trash') && (
                <Section
                  title={historyTab === 'archived' ? '已归档' : '回收站'}
                  desc={
                    historyTab === 'archived'
                      ? '归档的对话不会出现在最近列表，搜索仍然能找到'
                      : '保留 30 天后自动清除；彻底删除后无法恢复'
                  }
                  actions={
                    <button className="btn" onClick={() => void reloadConversations()}>
                      <Icon name="refresh" size={14} /> 刷新
                    </button>
                  }
                >
                  <div className="history-toolbar">
                    <label className="history-check">
                      <input
                        type="checkbox"
                        checked={allHistorySelected}
                        onChange={toggleAllHistory}
                      />
                      全选
                    </label>
                    <span className="history-count">
                      {historySelection.size > 0
                        ? `已选 ${historySelection.size} 项`
                        : `${historyRows.length} 个对话`}
                    </span>
                    <span className="history-spacer" />
                    {historyTab === 'archived' ? (
                      <>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() =>
                            void applyHistoryAction('unarchive', [...historySelection])
                          }
                        >
                          <Icon name="archive" size={14} /> 放回最近
                        </button>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() => void applyHistoryAction('trash', [...historySelection])}
                        >
                          <Icon name="trash" size={14} /> 移入回收站
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() =>
                            void applyHistoryAction('restore', [...historySelection])
                          }
                        >
                          恢复
                        </button>
                        <button
                          className={`btn danger${historyConfirm === 'purge' ? ' confirm' : ''}`}
                          disabled={historySelection.size === 0}
                          onClick={() => confirmThen('purge', [...historySelection])}
                        >
                          {historyConfirm === 'purge'
                            ? `确认删除 ${historySelection.size} 项`
                            : '彻底删除'}
                        </button>
                        <button
                          className={`btn danger${historyConfirm === 'empty' ? ' confirm' : ''}`}
                          disabled={trashedConversations.length === 0}
                          onClick={() =>
                            confirmThen(
                              'empty',
                              trashedConversations.map((c) => c.id),
                            )
                          }
                        >
                          {historyConfirm === 'empty' ? '再点一次清空' : '清空回收站'}
                        </button>
                      </>
                    )}
                  </div>

                  <div className="manage-list">
                    {historyRows.map((conv) => (
                      <div
                        className={`manage-row${historySelection.has(conv.id) ? ' selected' : ''}`}
                        key={conv.id}
                      >
                        <input
                          type="checkbox"
                          checked={historySelection.has(conv.id)}
                          onChange={() => toggleHistoryRow(conv.id)}
                        />
                        <button
                          className="manage-title"
                          onClick={() => void jumpToHit(conv.id, '')}
                        >
                          {conv.title || '未命名'}
                        </button>
                        <span className="manage-meta">{conv.messageCount ?? 0} 条消息</span>
                        <span className="manage-meta">{formatDate(conv.updatedAt)}</span>
                        {historyTab === 'trash' && conv.deletedAt && (
                          <span className="manage-meta warn">
                            {trashDaysLeft(conv.deletedAt)} 天后清理
                          </span>
                        )}
                      </div>
                    ))}
                    {historyRows.length === 0 && (
                      <div className="history-empty">
                        {historyTab === 'archived' ? '还没有归档的对话。' : '回收站是空的。'}
                      </div>
                    )}
                  </div>
                </Section>
              )}

              {historyTab === 'memory' && (
                <Section
                  title="记忆归档"
                  desc="被冲突归档或由助手删除的记忆；恢复后会重新注入对话"
                  actions={
                    <button className="btn" onClick={() => void refreshAll()}>
                      <Icon name="refresh" size={14} /> 刷新
                    </button>
                  }
                >
                  <div className="manage-list">
                    {archivedMemories.map((entry) => (
                      <div className="manage-row" key={String(entry.id)}>
                        <span className={`badge mem-${String(entry.type)}`}>
                          {MEMORY_LABEL[String(entry.type)] ?? String(entry.type)}
                        </span>
                        <span className="memory-archived-text" title={String(entry.content)}>
                          {String(entry.content)}
                        </span>
                        <span className="manage-meta">
                          {String(entry.source) === 'manual'
                            ? '手动'
                            : String(entry.source) === 'tool'
                              ? '助手'
                              : '自动'}
                        </span>
                        <span className="manage-meta">
                          {formatDate(Number(entry.updatedAt ?? entry.createdAt ?? 0))}
                        </span>
                        <button
                          className="btn small"
                          onClick={async () => {
                            const [result] = await api.applyMemories([
                              { action: 'restore', id: String(entry.id), source: 'manual' },
                            ])
                            await refreshAll()
                            setNotice(
                              result?.status === 'applied'
                                ? '已恢复记忆'
                                : '恢复失败，记忆可能已被修改',
                            )
                          }}
                        >
                          恢复
                        </button>
                        <button
                          className="btn small danger"
                          onClick={async () => {
                            await api.deleteMemory(String(entry.id))
                            await refreshAll()
                            setNotice('已彻底删除记忆')
                          }}
                        >
                          删除
                        </button>
                      </div>
                    ))}
                    {archivedMemories.length === 0 && (
                      <div className="history-empty">没有归档的记忆。</div>
                    )}
                  </div>
                </Section>
              )}
            </div>
          </div>
        )}

        {page === 'mcp' && (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>MCP 服务</h2>
                <p>Streamable HTTP 与 STDIO，工具名自动按服务命名空间隔离</p>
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
                  {memoryTools.map((t) => (
                    <span className="tool-chip local" key={t.name} title={t.description}>
                      <Icon name="brain" size={13} />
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
                {legacyMineruServers.length > 0 && (
                  <div className="alert-row info">
                    <Icon name="spark" size={14} />
                    <div>
                      <strong>MinerU MCP 已不再需要</strong>
                      <span>
                        知识库解析已改用原生 Gradio API，这两个服务和相关工具可以删除。
                      </span>
                    </div>
                    <button
                      className="btn small"
                      onClick={async () => {
                        for (const s of legacyMineruServers) {
                          await api.removeServer(s.id).catch(() => undefined)
                        }
                        await refreshAll()
                        setNotice('已删除 MinerU MCP 服务')
                      }}
                    >
                      删除
                    </button>
                  </div>
                )}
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
                    <summary>传输配置与 Headers</summary>
                    <div className="server-detail-body">
                      <pre>{JSON.stringify(maskTransport(s.transport), null, 2)}</pre>
                      <HeaderEditor server={s} onSaved={refreshAll} />
                    </div>
                  </details>
                </section>
              ))}

              <Section title="添加 MCP 服务" desc="HTTP 端点或本地 STDIO 命令">
                <AddMcpForm onAdded={refreshAll} />
              </Section>
            </div>
          </div>
        )}

        {page === 'kb' && (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>知识库</h2>
                <p>全局多库，会话可绑定其中一个</p>
              </div>

              <Section
                title="全部知识库"
                desc={`${bases.length} 个库`}
                actions={
                  <button
                    className="btn"
                    onClick={async () => setBases(await api.listBases())}
                  >
                    <Icon name="refresh" size={15} /> 刷新
                  </button>
                }
              >
                <div className="kb-create">
                  <Field label="名称">
                    <input
                      value={newBaseName}
                      onChange={(e) => setNewBaseName(e.target.value)}
                      placeholder="例如 产品文档"
                    />
                  </Field>
                  <Field label="嵌入模型" hint="创建后固定；更换会清空该库分块">
                    <input
                      value={newBaseModel}
                      onChange={(e) => setNewBaseModel(e.target.value)}
                      placeholder={settings.embedding.model || 'bge-m3'}
                    />
                  </Field>
                  <button
                    className="btn primary"
                    onClick={async () => {
                      const name = newBaseName.trim()
                      const model = (newBaseModel.trim() || settings.embedding.model).trim()
                      if (!name) {
                        setError('请填写知识库名称')
                        return
                      }
                      if (!model) {
                        setError('请填写嵌入模型，例如 bge-m3')
                        return
                      }
                      const id = await api.createBase(name, model)
                      pendingBaseRef.current = id
                      setNewBaseName('')
                      setSelectedBase(id)
                      await refreshAll()
                      setError('')
                      setNotice(`已创建「${name}」，嵌入模型 ${model}`)
                    }}
                  >
                    <Icon name="plus" size={15} /> 创建
                  </button>
                </div>
                {bases.map((b) => (
                  <BaseRow
                    key={b.id}
                    base={b}
                    bound={activeBase === b.id}
                    selected={selectedBase === b.id}
                    currentModel={settings.embedding.model}
                    onSelect={() => setSelectedBase(b.id)}
                    onBind={() => {
                      setActiveBase(b.id)
                      setPage('chat')
                      setNotice(`已将「${b.name}」绑定到当前对话`)
                    }}
                    onDelete={async () => {
                      if (!confirm(`删除知识库「${b.name}」及其全部分块？`)) return
                      await api.deleteBase(b.id)
                      if (activeBase === b.id) setActiveBase(0)
                      await refreshAll()
                    }}
                    onChanged={refreshAll}
                    onNotice={setNotice}
                  />
                ))}
                {bases.length === 0 && <div className="empty-inline">还没有知识库，先创建一个。</div>}
              </Section>

              <Section title="导入文档" desc="文本直接切块；PDF 与扫描件交给 MinerU">
                <div className="field-hint">
                  {selectedBase
                    ? `导入到：${bases.find((b) => b.id === selectedBase)?.name ?? selectedBase}。不需要绑定到对话。`
                    : '先在“全部知识库”里创建或选择导入目标。'}
                </div>
                <div className="import-row">
                  <label
                    className="dropzone"
                    htmlFor="kb-file"
                    title={pendingPath || undefined}
                    onClick={(e) => {
                      if (IN_TAURI) {
                        e.preventDefault()
                        void pickFile()
                      }
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault()
                      const file = e.dataTransfer.files?.[0]
                      if (file && !importing) {
                        setPendingFile(file)
                        setPendingPath('')
                      }
                    }}
                  >
                    <span className="dropzone-icon">
                      <Icon name="upload" size={18} />
                    </span>
                    <span className="dropzone-text">
                      <strong>{pendingName || '选择或拖入文件'}</strong>
                      <em>{pendingName ? '已就绪，选择解析方式' : 'PDF / Markdown / 文本'}</em>
                    </span>
                    <input
                      type="file"
                      id="kb-file"
                      disabled={importing}
                      onChange={(e) => {
                        setPendingFile(e.target.files?.[0] ?? null)
                        setPendingPath('')
                      }}
                    />
                  </label>
                  <div className="import-actions">
                    <button
                      className="btn"
                      disabled={!pendingName || !selectedBase || importing}
                      onClick={() => void addDocument(false)}
                    >
                      <Icon name="upload" size={15} /> 文本 / Markdown
                    </button>
                    <button
                      className="btn"
                      disabled={!pendingName || !selectedBase || importing}
                      onClick={() => void addDocument(true)}
                    >
                      <Icon name="spark" size={15} /> 用 MinerU 解析
                    </button>
                  </div>
                  {importing && (
                    <div className="import-progress">
                      <span className="spinner" />
                      <div className="import-progress-text">
                        <strong>{importName || '正在导入'}</strong>
                        <span>
                          {importStage} · 已用 {importElapsed}s
                        </span>
                      </div>
                      <button className="btn small" onClick={cancelImport}>
                        取消
                      </button>
                    </div>
                  )}
                </div>
              </Section>

              <Section
                title="检索"
                desc={
                  selectedBase
                    ? `在「${bases.find((b) => b.id === selectedBase)?.name ?? selectedBase}」中检索前 5 条`
                    : '先选择导入目标'
                }
              >
                <div className="inline-form">
                  <input
                    value={kbSearch}
                    onChange={(e) => setKbSearch(e.target.value)}
                    placeholder="输入查询"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void runKbSearch()
                    }}
                  />
                  <button className="btn" disabled={!selectedBase} onClick={() => void runKbSearch()}>
                    <Icon name="search" size={15} /> 搜索
                  </button>
                </div>
                {kbHits.map((h, i) => (
                  <div className="hit" key={i}>
                    <div className="hit-head">
                      <span>{h.filename}</span>
                      <span className="badge accent">{h.score.toFixed(3)}</span>
                    </div>
                    <p>{h.text.slice(0, 500)}</p>
                  </div>
                ))}
              </Section>
            </div>
          </div>
        )}

        {page === 'memory' && (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>长期记忆</h2>
                <p>identity · workflow · voice · instruction</p>
              </div>

              <Section title="手动添加" desc="稳定的用户事实与偏好">
                <div className="inline-form">
                  <select id="mem-type" defaultValue="identity">
                    {MEMORY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {MEMORY_LABEL[t] ?? t}
                      </option>
                    ))}
                  </select>
                  <input id="mem-content" placeholder="记忆内容" />
                  <button
                    className="btn primary"
                    onClick={async () => {
                      const type = (document.getElementById('mem-type') as HTMLSelectElement | null)?.value as
                        | MemoryType
                        | undefined
                      const content = (document.getElementById('mem-content') as HTMLInputElement | null)?.value.trim()
                      if (!type || !content) return
                      const [result] = await api.applyMemories([
                        { action: 'add', type, content, source: 'manual', scope: 'global' },
                      ])
                      if (result?.status === 'duplicate') setNotice('这条记忆已经存在')
                      const el = document.getElementById('mem-content') as HTMLInputElement | null
                      if (el) el.value = ''
                      await refreshAll()
                    }}
                  >
                    <Icon name="plus" size={15} /> 添加
                  </button>
                </div>
              </Section>

              <Section
                title={`记忆 · ${activeMemories.length}`}
                desc="自动注入到每次对话的系统提示词；归档的记忆不会注入"
                actions={
                  <>
                    {archivedMemories.length > 0 && (
                      <button
                        className="btn"
                        onClick={() => {
                          setPage('history')
                          setHistoryTab('memory')
                        }}
                      >
                        <Icon name="archive" size={14} /> 已归档 {archivedMemories.length}
                      </button>
                    )}
                    <button className="btn" onClick={() => void refreshAll()}>
                      <Icon name="refresh" size={15} /> 刷新
                    </button>
                  </>
                }
              >
                {activeMemories.length === 0 && <div className="empty-inline">还没有记忆。</div>}
                <div className="memory-list">
                  {activeMemories.map((m) => (
                    <div className="memory-item" key={String(m.id)}>
                      <span className={`badge mem-${String(m.type)}`}>
                        {MEMORY_LABEL[String(m.type)] ?? String(m.type)}
                      </span>
                      <p>{String(m.content)}</p>
                      <span className="memory-source">
                        {String(m.source) === 'manual'
                          ? '手动'
                          : String(m.source) === 'tool'
                            ? '助手'
                            : '自动'}
                      </span>
                      <button
                        className="icon-btn danger"
                        aria-label="归档记忆"
                        title="归档（可在历史与归档中恢复）"
                        onClick={async () => {
                          const [result] = await api.applyMemories([
                            {
                              action: 'archive',
                              id: String(m.id),
                              source: 'manual',
                              expectedUpdatedAt: Number(m.updatedAt ?? m.createdAt ?? 0),
                            },
                          ])
                          await refreshAll()
                          if (result?.status === 'applied') {
                            setNotice('已归档，可在「历史与归档」恢复')
                          }
                        }}
                      >
                        <Icon name="archive" size={15} />
                      </button>
                    </div>
                  ))}
                </div>
              </Section>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

function ChatMap({
  messages,
  containerRef,
  open,
  onClose,
}: {
  messages: Message[]
  containerRef: { current: HTMLDivElement | null }
  open: boolean
  onClose: () => void
}) {
  const [active, setActive] = useState('')
  const [marks, setMarks] = useState<
    Array<ChatMapItem & { top: number; height: number }>
  >([])
  const items = buildChatMapItems(messages)
  const itemKey = items.map((item) => item.id).join('|')

  useEffect(() => {
    const el = containerRef.current
    if (!el || items.length === 0) return
    let frame = 0
    const update = () => {
      frame = 0
      const threshold = el.getBoundingClientRect().top + 90
      let current = items[0]?.id ?? ''
      for (const item of items) {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
        if (!node) continue
        if (node.getBoundingClientRect().top <= threshold) current = item.id
        else break
      }
      setActive(current)
    }
    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(update)
    }
    update()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (frame) window.cancelAnimationFrame(frame)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, itemKey])

  // Map each message onto the rail proportionally to its rendered position, so
  // the rail is a compressed picture of the whole transcript.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const compute = () => {
      const rect = el.getBoundingClientRect()
      const total = el.scrollHeight || 1
      const track = Math.max(40, rect.height - 24)
      const next = items.flatMap((item) => {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
        if (!node) return []
        const nodeRect = node.getBoundingClientRect()
        const rawTop = nodeRect.top - rect.top + el.scrollTop
        return [
          {
            ...item,
            top: Math.max(0, (rawTop / total) * track),
            height: Math.max(item.kind === 'tool' ? 2 : 3, (nodeRect.height / total) * track - 2),
          },
        ]
      })
      setMarks(next)
    }
    compute()
    const observer = new ResizeObserver(compute)
    observer.observe(el)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, itemKey, messages])

  if (items.length < 2) return null

  const jump = (id: string) => {
    const el = containerRef.current
    const node = el?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
    if (el && node) {
      const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top
      el.scrollTo({ top: el.scrollTop + delta - 24, behavior: 'smooth' })
      setActive(id)
    }
    onClose()
  }

  return (
    <>
      <div className="chat-map" aria-label="对话大纲">
        <div className="map-track">
          {marks.map((mark) => (
            <button
              key={mark.id}
              className={`map-block ${mark.kind}${mark.error ? ' error' : ''}${mark.running ? ' running' : ''}${mark.id === active ? ' active' : ''}`}
              style={{ top: `${mark.top}px`, height: `${mark.height}px` }}
              title={mark.summary}
              aria-label={mark.summary}
              onClick={() => jump(mark.id)}
            />
          ))}
        </div>
      </div>
      {open && (
        <div className="map-panel" role="dialog" aria-label="对话大纲">
          <div className="map-panel-head">
            <span>对话大纲</span>
            <button className="icon-btn" aria-label="关闭大纲" onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="map-panel-list">
            {items.map((item) => (
              <button
                key={item.id}
                className={`map-row ${item.kind}${item.error ? ' error' : ''}${item.running ? ' running' : ''}${item.id === active ? ' active' : ''}`}
                onClick={() => jump(item.id)}
              >
                <span className="map-role">
                  {item.kind === 'user' ? '你' : item.kind === 'assistant' ? 'AI' : '工具'}
                </span>
                <span className="map-summary">{item.summary}</span>
                {item.error && <span className="map-flag">错误</span>}
                <time>{formatTime(item.at)}</time>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

function MessageImage({ part }: { part: ImagePart }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  return (
    <>
      <button
        className="msg-image"
        onClick={() => setOpen(true)}
        title={part.name ?? '查看大图'}
        aria-label={part.name ?? '查看大图'}
      >
        <img
          src={part.dataUrl}
          alt={part.name ?? '图片'}
          onLoad={() => window.dispatchEvent(new Event('besides:image-loaded'))}
        />
      </button>
      {open && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-label="图片预览"
          onClick={() => setOpen(false)}
        >
          <img src={part.dataUrl} alt={part.name ?? '图片'} />
        </div>
      )}
    </>
  )
}

function MessageRowImpl({
  message,
  streaming,
  focus,
  copied,
  isLast,
  follow,
  onCopy,
  onRegenerate,
  onEdit,
  onBranch,
}: {
  message: Message
  streaming: boolean
  focus: boolean
  copied: boolean
  isLast: boolean
  follow: boolean
  onCopy: () => void
  onRegenerate: () => void
  onEdit: (text: string) => void
  onBranch: () => void
}) {
  const isUser = message.role === 'user'
  const isTool = message.role === 'tool'
  const label = isUser ? '你' : isTool ? '工具' : 'BeSides'
  const hasAnswer = message.parts.some((p) => p.type === 'text' && p.text.trim().length > 0)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  return (
    <article
      className={`msg ${message.role}${focus ? ' focus' : ''}`}
      data-msg-id={message.id}
    >
      <div className={`avatar${isUser ? ' user' : ''}`}>
        {isUser ? '你' : isTool ? <Icon name="tool" size={15} /> : 'B'}
      </div>
      <div className="msg-main">
        <div className="msg-meta">
          <span className="msg-label">{label}</span>
          {message.createdAt > 0 && <time>{formatTime(message.createdAt)}</time>}
          {!streaming && !isTool && (
            <>
              <button className="msg-copy" onClick={onCopy} aria-label="复制">
                <Icon name={copied ? 'check' : 'copy'} size={13} />
                {copied ? '已复制' : '复制'}
              </button>
              {isUser && (
                <button
                  className="msg-copy"
                  onClick={() => {
                    setDraft(messageText(message))
                    setEditing(true)
                  }}
                >
                  <Icon name="edit" size={13} />
                  编辑
                </button>
              )}
              {isUser && (
                <button className="msg-copy" onClick={onBranch}>
                  <Icon name="branch" size={13} />
                  分支
                </button>
              )}
              {!isUser && isLast && (
                <button className="msg-copy" onClick={onRegenerate}>
                  <Icon name="refresh" size={13} />
                  重新生成
                </button>
              )}
              {isUser && isLast && (
                <button className="msg-copy" onClick={onRegenerate}>
                  <Icon name="refresh" size={13} />
                  重新生成
                </button>
              )}
            </>
          )}
          {streaming && <span className="typing" />}
        </div>
        {isUser && editing ? (
          <div className="msg-edit">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={Math.min(10, Math.max(2, draft.split('\n').length))}
              autoFocus
            />
            <div className="msg-edit-actions">
              <button
                className="btn small primary"
                onClick={() => {
                  const next = draft.trim()
                  if (!next) return
                  setEditing(false)
                  onEdit(next)
                }}
              >
                保存并重新生成
              </button>
              <button className="btn small" onClick={() => setEditing(false)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="msg-body">
            {message.parts.map((p, i) => {
              if (p.type === 'text') {
                if (!p.text) return null
                return <RichText key={i} text={p.text} />
              }
              if (p.type === 'image') {
                return <MessageImage key={i} part={p} />
              }
              if (p.type === 'reasoning') {
                return (
                  <ReasoningBlock
                    key={i}
                    text={p.text}
                    streaming={streaming}
                    hasAnswer={hasAnswer}
                    follow={follow}
                  />
                )
              }
              if (p.type === 'tool_call') {
                return (
                  <details className="tool-block" key={i}>
                    <summary>
                      <Icon name="plug" size={13} />
                      <span>
                        调用 <b>{p.name}</b>
                      </span>
                      <Icon name="chevron" size={13} />
                    </summary>
                    <pre>{JSON.stringify(p.args ?? {}, null, 2)}</pre>
                  </details>
                )
              }
              if (p.type === 'tool_result') {
                if (p.status === 'running') {
                  return (
                    <div className="tool-running" key={i}>
                      <span className="spinner" />
                      <span>
                        正在调用 <b>{p.name}</b>…
                      </span>
                    </div>
                  )
                }
                return (
                  <details className="tool-block" key={i}>
                    <summary>
                      <Icon name="tool" size={13} />
                      <span>
                        工具结果 <b>{p.name}</b>
                      </span>
                      {p.isError && <span className="badge danger-badge">错误</span>}
                      <Icon name="chevron" size={13} />
                    </summary>
                    <pre>{p.content}</pre>
                  </details>
                )
              }
            })}
          </div>
        )}
      </div>
    </article>
  )
}

/**
 * Committed rows keep their object identity between streaming flushes, so memo
 * skips re-rendering (and re-parsing the markdown of) every older message while
 * the last row streams. The comparator ignores the handler props on purpose:
 * they are fresh closures each render, but they always dispatch on the same
 * message id, so skipping them cannot change behaviour.
 */
const MessageRow = memo(
  MessageRowImpl,
  (a, b) =>
    a.message === b.message &&
    a.streaming === b.streaming &&
    a.focus === b.focus &&
    a.copied === b.copied &&
    a.isLast === b.isLast &&
    a.follow === b.follow,
)

function ReasoningBlock({
  text,
  streaming,
  hasAnswer,
  follow,
}: {
  text: string
  streaming: boolean
  hasAnswer: boolean
  follow: boolean
}) {
  const [open, setOpen] = useState(streaming && !hasAnswer)
  const collapsed = useRef(false)
  useEffect(() => {
    if (streaming && !hasAnswer) {
      setOpen(true)
      collapsed.current = false
      return
    }
    // The answer started. Collapse as usual, but hold off while the reader has
    // scrolled up into the reasoning text; closing then would move the page
    // under them. Once they return to the bottom, fold it.
    if (follow && !collapsed.current) {
      setOpen(false)
      collapsed.current = true
    }
  }, [streaming, hasAnswer, follow])
  return (
    <details
      className={`reasoning${streaming && !hasAnswer ? ' live' : ''}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <Icon name="spark" size={13} />
        <span>{streaming && !hasAnswer ? '正在思考' : '思考过程'}</span>
        <em>{text.length} 字</em>
        <Icon name="chevron" size={13} />
      </summary>
      <div className="reasoning-body">
        <RichText text={text} />
      </div>
    </details>
  )
}

function AddMcpForm({ onAdded }: { onAdded: () => Promise<void> | void }) {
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

function HeaderEditor({ server, onSaved }: { server: McpServerConfig; onSaved: () => Promise<void> | void }) {
  const headersKey = server.transport.type === 'http' ? JSON.stringify(server.transport.headers ?? {}) : ''
  const [text, setText] = useState(
    server.transport.type === 'http' ? formatHeaderLines(server.transport.headers) : '',
  )
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setText(server.transport.type === 'http' ? formatHeaderLines(server.transport.headers) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headersKey])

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

function BaseRow({
  base,
  bound,
  selected,
  currentModel,
  onSelect,
  onBind,
  onDelete,
  onChanged,
  onNotice,
}: {
  base: KnowledgeBase
  bound: boolean
  selected: boolean
  currentModel: string
  onSelect: () => void
  onBind: () => void
  onDelete: () => Promise<void> | void
  onChanged: () => Promise<void> | void
  onNotice: (text: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [model, setModel] = useState(base.embeddingModel)
  const [saving, setSaving] = useState(false)
  const [files, setFiles] = useState<KbFile[] | null>(null)
  const mismatch = Boolean(
    base.embeddingModel && currentModel && base.embeddingModel !== currentModel,
  )

  useEffect(() => {
    setFiles(null)
  }, [base.id, base.chunkCount])

  const saveModel = async () => {
    const next = model.trim()
    if (!next) return
    if (
      !confirm(
        `把「${base.name}」的嵌入模型改为 ${next}？现有分块会被清空，需要重新导入文档。`,
      )
    ) {
      return
    }
    setSaving(true)
    try {
      const removed = await api.updateBaseModel(base.id, next)
      setEditing(false)
      await onChanged()
      onNotice(`已更换嵌入模型，清空 ${removed} 个分块`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={`kb-base${selected ? ' selected' : ''}`}>
      <div className="kb-icon">
        <Icon name="library" size={18} />
      </div>
      <div className="kb-meta">
        <div className="kb-name-row">
          <strong>{base.name}</strong>
          {bound && <span className="badge accent">当前对话</span>}
        </div>
        <span>
          {base.embeddingModel || '未设置嵌入模型'} · {base.fileCount ?? 0} 文件 ·{' '}
          {base.chunkCount ?? 0} 切片
        </span>
        {mismatch && <em>与当前嵌入设置（{currentModel}）不一致，检索前需统一</em>}
      </div>
      <div className="kb-actions">
        <button className={`btn small${selected ? ' primary' : ''}`} onClick={onSelect}>
          <Icon name="upload" size={14} /> {selected ? '导入目标' : '设为导入'}
        </button>
        <button className="btn small" disabled={bound} onClick={onBind}>
          <Icon name="link" size={14} /> {bound ? '已绑定' : '绑定到对话'}
        </button>
        <button
          className="btn small"
          onClick={async () => {
            if (files) {
              setFiles(null)
              return
            }
            setFiles(await api.listFiles(base.id))
          }}
        >
          <Icon name="library" size={14} /> {files ? '收起' : `${base.fileCount ?? 0} 文件`}
        </button>
        <button className="btn small" onClick={() => setEditing((v) => !v)}>
          <Icon name="settings" size={14} /> 嵌入模型
        </button>
        <button className="icon-btn danger" aria-label="删除知识库" onClick={() => void onDelete()}>
          <Icon name="trash" size={15} />
        </button>
      </div>
      {files && (
        <div className="kb-files">
          {files.length === 0 && <span className="field-hint">还没有导入文件。</span>}
          {files.map((f) => (
            <div className="kb-file-row" key={f.filename}>
              <span>{f.filename}</span>
              <em>{f.chunks} 切片</em>
            </div>
          ))}
        </div>
      )}
      {editing && (
        <div className="kb-model-edit">
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="bge-m3"
            aria-label="嵌入模型"
          />
          <button className="btn small primary" disabled={saving} onClick={() => void saveModel()}>
            {saving ? '保存中…' : '保存并清空分块'}
          </button>
        </div>
      )}
    </div>
  )
}