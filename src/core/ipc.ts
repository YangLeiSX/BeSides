import { invoke } from '@tauri-apps/api/core'
import type { MemoryInterjection, SourceBadge, WhisperItem } from './types'

export interface MessageAnnotationsPayload {
  whispers?: WhisperItem[]
  memoryRefs?: MemoryInterjection[]
  sources?: SourceBadge[]
}

export interface McpServerConfig {
  id: string
  name: string
  enabled: boolean
  transport:
    | { type: 'http'; url: string; headers?: Record<string, string> }
    | { type: 'stdio'; command: string; args: string[]; env?: Record<string, string> }
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  serverId: string
  remoteName: string
}

export interface McpToolsResult {
  tools: McpToolInfo[]
  errors: Record<string, string>
}

export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  archivedAt?: number | null
  deletedAt?: number | null
  messageCount?: number
}

export type ConversationView = 'active' | 'archived' | 'trash'

export interface HistoryHit {
  convId: string
  title: string
  msgId: string
  role: string
  text: string
  score: number
  updatedAt: number
  archived: boolean
}

export interface PendingIndexMessage {
  convId: string
  msgId: string
  role: string
  text: string
  hash: string
}

export interface HistoryIndexStats {
  messages: number
  indexed: number
}

export type MemoryStatus =
  | 'candidate'
  | 'active'
  | 'uncertain'
  | 'superseded'
  | 'archived'
  | 'forgotten'

export type MemoryKind = 'viewpoint' | 'thread'
export type ThreadState = 'open' | 'paused' | 'resolved'

export type LedgerScope =
  | { kind: 'global' }
  | { kind: 'project' | 'conversation' | 'topic'; id: string }

export interface LedgerMemorySummary {
  memory_id: string
  content: string
  status: MemoryStatus
  scope: LedgerScope
  valid_from: string | null
  valid_to: string | null
  confidence: number
  user_explicit: boolean
  established_actor: string
  version: number
  created_at: string
  updated_at: string
  evidence_ids: string[]
  kind?: MemoryKind
  thread_state?: ThreadState | null
  open_question?: string | null
  topic?: string | null
  occurrence_count?: number
  last_active_at?: string | null
}

export interface LedgerContextItem {
  memory_id: string
  content: string
  scope: LedgerScope
  valid_from: string | null
  valid_to: string | null
  confidence: number
  user_explicit: boolean
  evidence_ids: string[]
  version: number
  created_at?: string | null
  updated_at: string
  score: number
  kind?: MemoryKind
  thread_state?: ThreadState | null
  open_question?: string | null
  topic?: string | null
  occurrence_count?: number
  last_active_at?: string | null
  core?: boolean
  status?: MemoryStatus
  superseded_by?: string | null
}

export interface LedgerConflictItem {
  memory_id: string
  content: string
  status: MemoryStatus
  opposing_memory_id?: string
  opposing_content?: string
  opposing_status?: MemoryStatus
  evidence_ids: string[]
  opposing_evidence_ids: string[]
}

export interface LedgerEvidenceRef {
  message_id: string
  conversation_id: string
  turn_id: string
  role: string
  content: string
  created_at: string
}

export interface LedgerEventNode {
  event_id: string
  content: string
  scope: LedgerScope
  occurred_at: string | null
  created_at: string
  updated_at: string
  evidence_ids: string[]
}

export interface LedgerEventLink {
  memory_id: string
  event_id: string
  kind: string
  reason: string | null
  source_ids: string[]
  created_at: string
}

export interface LedgerContextEvent {
  event_id: string
  content: string
  scope: LedgerScope
  occurred_at: string | null
  created_at: string
  evidence_ids: string[]
  evidence: LedgerEvidenceRef[]
}

export interface LedgerViewpointChange {
  memory_id: string
  from_version: number
  to_version: number
  from_content: string
  to_content: string
  effective_at: string
  reason: string | null
  source_ids: string[]
  event_ids: string[]
}

export interface LedgerContextView {
  as_of: string
  items: LedgerContextItem[]
  conflicts: LedgerConflictItem[]
  evidence: LedgerEvidenceRef[]
  events?: LedgerContextEvent[]
  changes?: LedgerViewpointChange[]
  /** Prompt-ready context rendered by the ledger (single source of truth). */
  context_xml?: string
  /** Memory comprehension rules owned by the ledger. */
  rules?: string
}

export interface EngineJob {
  label: string
  prompt: string
  max_tokens: number
  reasoning_off: boolean
}

export interface EngineStep {
  run_id?: string
  job?: EngineJob
  saved: number
  done: boolean
}

export interface EmbeddingTarget {
  owner_kind: 'memory' | 'event'
  owner_id: string
  content: string
  content_hash: string
  model: string
}

export interface EmbeddingStats {
  model: string
  memory_total: number
  memory_embedded: number
  event_total: number
  event_embedded: number
}

export interface LedgerMemoryDetail {
  memory: LedgerMemorySummary
  versions: Array<{
    memory_id: string
    version: number
    content: string
    superseded: boolean
    created_at: string
    created_event_seq: number
  }>
  evidence: LedgerEvidenceRef[]
  relations: Array<{
    from_memory_id: string
    to_memory_id: string
    kind: string
    created_at: string
  }>
  events: Array<Record<string, unknown>>
  event_links?: LedgerEventLink[]
  event_nodes?: LedgerEventNode[]
}

export interface LedgerFeedbackResult {
  memory_id: string
  action: string
  status: MemoryStatus
  version: number
  archived_candidate_id?: string
  source_ids_remaining?: string[]
  superseded_memory_id?: string
}

export interface LedgerProposeOutcome {
  outcome: 'created' | 'reinforced' | 'duplicate' | 'forgotten'
  memory_id?: string
  memory_ids?: string[]
  existing_memory_id?: string
}

/** Hard cap for one tool result entering the model context and SQLite. */
export const MAX_TOOL_RESULT_CHARS = 20_000

function clipToolText(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[工具结果过长，已截断；原始长度 ${text.length} 字符]`
}

/**
 * Extract readable text from an MCP `tools/call` result for the transcript.
 * Binary/structured MCP blocks (images, audio, blobs) must never be serialized
 * as multi-megabyte base64 text into the model context; they become short
 * placeholders, and every result is capped so a huge tool output cannot wedge
 * the conversation in a permanent context-length error loop.
 */
export function resultText(value: unknown): string {
  if (value && typeof value === 'object') {
    const v = value as {
      content?: unknown
      result?: { content?: unknown }
    }
    const parts = Array.isArray(v.content)
      ? v.content
      : Array.isArray(v.result?.content)
        ? v.result.content
        : null
    if (parts) {
      const texts: string[] = []
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') {
          texts.push(p.text)
        } else if (p.type === 'resource' && p.resource && typeof p.resource === 'object') {
          // Text resources (`{ type: 'resource', resource: { text } }`) are
          // regular document content; only blobs/binary payloads are elided.
          const resource = p.resource as Record<string, unknown>
          if (typeof resource.text === 'string') {
            texts.push(resource.text)
          } else {
            const mime = typeof resource.mimeType === 'string' ? ` ${resource.mimeType}` : ''
            texts.push(`[resource${mime} 内容已省略]`)
          }
        } else if (typeof p.type === 'string') {
          const mime = typeof p.mimeType === 'string' ? ` ${p.mimeType}` : ''
          texts.push(`[${p.type}${mime} 内容已省略]`)
        }
      }
      if (texts.length > 0) return clipToolText(texts.join('\n'))
    }
    try {
      const safe = JSON.stringify(value, (key, val) => {
        if (typeof val !== 'string') return val
        // Drop embedded base64 payloads / blobs; keep a short size marker.
        if (key === 'data' || key === 'blob' || key === 'base64') {
          return `[${key}: ${val.length} chars omitted]`
        }
        if (val.length > 2000 && /^[A-Za-z0-9+/=\r\n]+$/.test(val.slice(0, 120))) {
          return `[${key}: ${val.length} chars omitted]`
        }
        return val
      })
      return clipToolText(safe ?? '')
    } catch {
      return '[工具结果无法序列化]'
    }
  }
  return clipToolText(String(value ?? ''))
}

interface LocalDb {
  conversations: Conversation[]
  conversationJson: Record<string, string>
  purged?: string[]
  lastActiveId?: string | null
  servers: McpServerConfig[]
  memories: Array<Record<string, unknown>>
}

const DB_KEY = 'besides.browserdb.v1'
const EMPTY_DB: LocalDb = {
  conversations: [],
  conversationJson: {},
  lastActiveId: null,
  servers: [],
  memories: [],
}

function readDb(): LocalDb {
  try {
    const raw = localStorage.getItem(DB_KEY)
    if (raw) return { ...EMPTY_DB, ...JSON.parse(raw) }
  } catch {
    // ignore
  }
  return { ...EMPTY_DB }
}

function writeDb(db: LocalDb) {
  localStorage.setItem(DB_KEY, JSON.stringify(db))
}

/**
 * Browser fallback so the Web UI is previewable before packaging with Tauri.
 *
 * The contract is deliberately minimal: the conversation lifecycle (the
 * `npm run perf:stream` probe needs save/rename/list) plus read-only listings
 * for `npm run ui:check` and the seeded demo transcript. Everything that would
 * have to mimic backend semantics — memory versioning and source priority,
 * embedding rules, MCP sessions — throws instead of simulating, so a preview
 * can never silently pass while the real behaviour differs. Verify writes in
 * `npm run tauri dev`.
 */
async function invokeBrowser<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const db = readDb()
  switch (cmd) {
    case 'load_env':
      throw new Error('已移除 .env 导入，请在设置中手动填写供应商')
    case 'list_conversations': {
      const view = String(args.view ?? 'active')
      const countMessages = (id: string) => {
        try {
          const raw = db.conversationJson[id]
          if (!raw) return 0
          const messages = JSON.parse(raw) as Array<{ role?: string }>
          return messages.filter((m) => m.role === 'user' || m.role === 'assistant').length
        } catch {
          return 0
        }
      }
      const rows = db.conversations
        .filter((c) => {
          if (view === 'trash') return Boolean(c.deletedAt)
          if (view === 'archived') return Boolean(c.archivedAt) && !c.deletedAt
          return !c.archivedAt && !c.deletedAt
        })
        .map((c) => ({ ...c, messageCount: countMessages(c.id) }))
      return rows as T
    }
    case 'get_conversation': {
      const id = String(args.id)
      if (!args.includeTrash && db.conversations.find((c) => c.id === id)?.deletedAt) {
        return null as T
      }
      return (db.conversationJson[id] ?? null) as T
    }
    case 'load_active_conversation': {
      const active = db.conversations.filter((c) => !c.archivedAt && !c.deletedAt)
      const remembered = active.find((c) => c.id === db.lastActiveId)
      return (remembered?.id ??
        [...active].sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0]?.id ??
        null) as T
    }
    case 'set_last_active_conversation': {
      db.lastActiveId =
        typeof args.id === 'string' && args.id.trim() ? args.id.trim() : null
      writeDb(db)
      return undefined as T
    }
    case 'save_conversation': {
      const id = String(args.id)
      const now = Date.now()
      const prev = db.conversations.find((c) => c.id === id)
      if (prev?.deletedAt) {
        throw new Error('回收站中的对话不可写入，请先恢复')
      }
      if (!prev && db.purged?.includes(id)) {
        throw new Error('该对话已被彻底删除，无法重新创建')
      }
      db.conversations = [
        {
          id,
          title: String(args.title),
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
        },
        ...db.conversations.filter((c) => c.id !== id),
      ]
      db.conversationJson[id] = String(args.json)
      if (args.remember !== false) db.lastActiveId = id
      writeDb(db)
      return undefined as T
    }
    case 'rename_conversation': {
      const conv = db.conversations.find((c) => c.id === String(args.id))
      if (conv) {
        conv.title = String(args.title)
        conv.updatedAt = Date.now()
      }
      writeDb(db)
      return undefined as T
    }
    case 'annotate_message': {
      const convId = String(args.conversationId)
      const messageId = String(args.messageId)
      const conv = db.conversations.find((c) => c.id === convId)
      if (!conv || conv.deletedAt) return false as T
      const raw = db.conversationJson[convId]
      if (!raw) return false as T
      try {
        const messages = JSON.parse(raw) as Array<Record<string, unknown>>
        const message = messages.find((m) => m.id === messageId)
        if (!message) return false as T
        const annotations = (args.annotations ?? {}) as Record<string, unknown>
        for (const key of ['whispers', 'memoryRefs', 'sources'] as const) {
          const value = annotations[key]
          if (Array.isArray(value)) {
            if (value.length > 0) message[key] = value
            else delete message[key]
          }
        }
        db.conversationJson[convId] = JSON.stringify(messages)
        writeDb(db)
        return true as T
      } catch {
        return false as T
      }
    }
    case 'conversations_set_state': {
      const ids = (args.ids as string[]).map(String)
      const now = Date.now()
      for (const conv of db.conversations) {
        if (!ids.includes(conv.id)) continue
        if (args.action === 'archive') {
          conv.archivedAt = now
          conv.deletedAt = null
        } else if (args.action === 'unarchive') conv.archivedAt = null
        else if (args.action === 'trash') conv.deletedAt = now
        else if (args.action === 'restore') conv.deletedAt = null
      }
      writeDb(db)
      return ids.length as T
    }
    case 'conversations_purge': {
      const ids = (args.ids as string[]).map(String)
      const deleted = db.conversations.filter((c) => ids.includes(c.id)).map((c) => c.id)
      db.conversations = db.conversations.filter((c) => !ids.includes(c.id))
      for (const id of deleted) delete db.conversationJson[id]
      db.purged = [...new Set([...(db.purged ?? []), ...deleted])]
      writeDb(db)
      return deleted.length as T
    }
    case 'conversations_purge_expired': {
      const cutoff = Date.now() - Number(args.days ?? 30) * 86_400_000
      const gone = db.conversations.filter((c) => c.deletedAt && c.deletedAt <= cutoff)
      db.conversations = db.conversations.filter((c) => !gone.includes(c))
      for (const c of gone) delete db.conversationJson[c.id]
      db.purged = [...new Set([...(db.purged ?? []), ...gone.map((c) => c.id)])]
      writeDb(db)
      return gone.length as T
    }
    case 'history_search_fts': {
      const query = String(args.query).trim().toLowerCase()
      if (!query) return [] as T
      const terms = query.split(/\s+/)
      const hits: HistoryHit[] = []
      const excluded = typeof args.excludeConvId === 'string' ? args.excludeConvId : ''
      for (const conv of db.conversations) {
        if (conv.deletedAt) continue
        if (excluded && conv.id === excluded) continue
        if (terms.every((t) => conv.title.toLowerCase().includes(t))) {
          hits.push({
            convId: conv.id,
            title: conv.title,
            msgId: '',
            role: 'title',
            text: conv.title,
            score: 1,
            updatedAt: conv.updatedAt,
            archived: Boolean(conv.archivedAt),
          })
        }
        const raw = db.conversationJson[conv.id]
        if (!raw) continue
        try {
          const messages = JSON.parse(raw) as Array<{
            id: string
            role: string
            parts?: Array<{ type: string; text?: string }>
          }>
          for (const msg of messages) {
            if (msg.role !== 'user' && msg.role !== 'assistant') continue
            const text = (msg.parts ?? [])
              .filter((p) => p.type === 'text')
              .map((p) => p.text ?? '')
              .join('\n')
            if (!text) continue
            const lower = text.toLowerCase()
            if (!terms.every((t) => lower.includes(t))) continue
            hits.push({
              convId: conv.id,
              title: conv.title,
              msgId: msg.id,
              role: msg.role,
              text: text.slice(0, 220),
              score: 1,
              updatedAt: conv.updatedAt,
              archived: Boolean(conv.archivedAt),
            })
          }
        } catch {
          // ignore malformed rows in the dev shim
        }
      }
      return hits.slice(0, Number(args.limit ?? 50)) as T
    }
    case 'history_search_vectors':
      return [] as T
    case 'history_index_pending':
      return [] as T
    case 'history_put_embeddings':
      return 0 as T
    case 'history_index_stats':
      return { messages: 0, indexed: 0 } as T
    case 'mcp_list_servers':
      return db.servers as T
    case 'mcp_save_server':
    case 'mcp_remove_server':
      throw new Error('预览模式不支持修改 MCP 服务；请用 npm run tauri dev 验证真实行为')
    case 'mcp_list_tools':
      return { tools: [], errors: {} } as T
    case 'mcp_call_tool':
      throw new Error('浏览器模式下无法调用 MCP；请用 npm run tauri dev 测试')
    case 'write_debug_log':
      console.log(`[besides ${String(args.name)}]`, args.text)
      localStorage.setItem(`besides.${String(args.name)}`, String(args.text))
      return `localStorage:besides.${String(args.name)}` as T
    case 'memory_ledger_list':
      return [] as T
    case 'memory_ledger_recall':
      return {
        as_of: new Date().toISOString(),
        items: [],
        conflicts: [],
        evidence: [],
        events: [],
        changes: [],
        context_xml: '',
        rules: '',
      } as T
    case 'memory_ledger_events':
      return [] as T
    case 'memory_ledger_begin_turn':
    case 'memory_ledger_advance_turn':
    case 'memory_ledger_cancel_turn':
      return { saved: 0, done: true } as T
    case 'memory_ledger_embedding_targets':
      return [] as T
    case 'memory_ledger_embedding_stats':
      return {
        model: String(args?.model ?? ''),
        memory_total: 0,
        memory_embedded: 0,
        event_total: 0,
        event_embedded: 0,
      } as T
    case 'memory_ledger_put_embedding':
      return false as T
    case 'memory_ledger_narrative_prompt':
      return '' as T
    case 'memory_ledger_propose_event':
    case 'memory_ledger_detail':
    case 'memory_ledger_propose':
    case 'memory_ledger_feedback':
    case 'memory_ledger_update_thread':
    case 'memory_ledger_supersede':
    case 'memory_ledger_archive':
    case 'memory_ledger_restore':
    case 'memory_ledger_purge':
    case 'memory_ledger_ingest_turn':
    case 'secret_put':
    case 'secret_get':
    case 'secret_delete':
      throw new Error('预览模式不支持记忆账本写入与系统凭据；请用 npm run tauri dev 验证真实行为')
    default:
      throw new Error(`unknown command in browser mode: ${cmd}`)
  }
}

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/**
 * Android can show the WebView before Rust's `setup` hook has run, so the
 * first boot commands would fail with "state not managed for field ...".
 * `app_ready` succeeds only after Store/MemoryState/McpState are registered;
 * every Tauri command waits for it once (a no-op after the first success).
 */
let backendReady = false
let backendReadyPromise: Promise<void> | null = null

function waitForBackend(): Promise<void> {
  if (backendReady) return Promise.resolve()
  if (!backendReadyPromise) {
    backendReadyPromise = (async () => {
      const started = Date.now()
      while (true) {
        try {
          if (await invoke<boolean>('app_ready')) {
            backendReady = true
            return
          }
        } catch {
          // The invoke handler itself may not be registered yet during cold start.
        }
        if (Date.now() - started > 20_000) {
          throw new Error('应用后端尚未就绪，请稍后重试')
        }
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
    })()
    backendReadyPromise.catch(() => {
      // Let a later command retry instead of caching the rejection forever.
      backendReadyPromise = null
    })
  }
  return backendReadyPromise
}

const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  if (!inTauri) return invokeBrowser<T>(cmd, args)
  if (backendReady) return invoke<T>(cmd, args)
  return waitForBackend().then(() => invoke<T>(cmd, args))
}

export const api = {
  loadEnv: (path: string) => call<Record<string, string>>('load_env', { path }),
  listConversations: (view: ConversationView = 'active') =>
    call<Conversation[]>('list_conversations', { view }),
  getConversation: (id: string, includeTrash = false) =>
    call<string | null>('get_conversation', { id, includeTrash }),
  saveConversation: (id: string, title: string, json: string, remember: boolean) =>
    call<void>('save_conversation', { id, title, json, remember }),
  loadActiveConversation: () => call<string | null>('load_active_conversation'),
  setLastActiveConversation: (id: string | null) =>
    call<void>('set_last_active_conversation', { id }),
  renameConversation: (id: string, title: string) => call<void>('rename_conversation', { id, title }),
  annotateMessage: (
    conversationId: string,
    messageId: string,
    annotations: MessageAnnotationsPayload,
  ) =>
    call<boolean>('annotate_message', { conversationId, messageId, annotations }),
  setConversationState: (ids: string[], action: 'archive' | 'unarchive' | 'trash' | 'restore') =>
    call<number>('conversations_set_state', { ids, action }),
  purgeConversations: (ids: string[]) => call<number>('conversations_purge', { ids }),
  purgeExpiredConversations: (days = 30) =>
    call<number>('conversations_purge_expired', { days }),
  searchHistoryFts: (query: string, limit = 50, excludeConvId?: string | null) =>
    call<HistoryHit[]>('history_search_fts', { query, limit, excludeConvId: excludeConvId ?? null }),
  searchHistoryVectors: (
    model: string,
    embedding: number[],
    limit = 50,
    excludeConvId?: string | null,
  ) =>
    call<HistoryHit[]>('history_search_vectors', {
      model,
      embedding,
      limit,
      excludeConvId: excludeConvId ?? null,
    }),
  historyIndexPending: (model: string, limit = 40) =>
    call<PendingIndexMessage[]>('history_index_pending', { model, limit }),
  historyPutEmbeddings: (
    convId: string,
    msgId: string,
    model: string,
    hash: string,
    texts: string[],
    embeddings: number[][],
  ) =>
    call<number>('history_put_embeddings', {
      convId,
      msgId,
      model,
      hash,
      texts,
      embeddings,
    }),
  historyIndexStats: (model: string) =>
    call<HistoryIndexStats>('history_index_stats', { model }),
  listServers: () => call<McpServerConfig[]>('mcp_list_servers'),
  saveServer: (server: McpServerConfig) => call<void>('mcp_save_server', { server }),
  removeServer: (id: string) => call<void>('mcp_remove_server', { id }),
  listTools: () => call<McpToolsResult>('mcp_list_tools'),
  callTool: (serverId: string, name: string, args: Record<string, unknown>) =>
    call<unknown>('mcp_call_tool', { serverId, name, args }),
  writeDebugLog: (name: string, text: string) => call<string>('write_debug_log', { name, text }),
  memoryLedgerList: (query: Record<string, unknown> = {}) =>
    call<LedgerMemorySummary[]>('memory_ledger_list', { query }),
  /** Page through the ledger until every matching memory is collected. */
  memoryLedgerListAll: async (query: Record<string, unknown> = {}) => {
    const pageSize = 200
    const out: LedgerMemorySummary[] = []
    for (let offset = 0; ; offset += pageSize) {
      const page = await call<LedgerMemorySummary[]>('memory_ledger_list', {
        query: { ...query, limit: pageSize, offset },
      })
      out.push(...page)
      if (page.length < pageSize) return out
    }
  },
  memoryLedgerDetail: (memoryId: string) =>
    call<LedgerMemoryDetail>('memory_ledger_detail', { memoryId }),
  memoryLedgerRecall: (
    query: Record<string, unknown>,
    expand = false,
    includeEvents = true,
    queryEmbedding: number[] | null = null,
    embeddingModel: string | null = null,
    semanticThreshold: number | null = null,
  ) =>
    call<LedgerContextView>('memory_ledger_recall', {
      query,
      expand,
      includeEvents,
      queryEmbedding,
      embeddingModel,
      semanticThreshold,
    }),
  memoryLedgerBeginTurn: (conversationId: string, autoConfirm = true) =>
    call<EngineStep>('memory_ledger_begin_turn', { conversationId, autoConfirm }),
  memoryLedgerAdvanceTurn: (runId: string, output: string) =>
    call<EngineStep>('memory_ledger_advance_turn', { runId, output }),
  memoryLedgerCancelTurn: (runId: string) =>
    call<boolean>('memory_ledger_cancel_turn', { runId }),
  memoryLedgerEmbeddingTargets: (model: string, limit = 64) =>
    call<EmbeddingTarget[]>('memory_ledger_embedding_targets', { model, limit }),
  memoryLedgerPutEmbedding: (
    ownerKind: EmbeddingTarget['owner_kind'],
    ownerId: string,
    model: string,
    vector: number[],
    expectedContentHash: string,
  ) =>
    call<boolean>('memory_ledger_put_embedding', {
      ownerKind,
      ownerId,
      model,
      vector,
      expectedContentHash,
    }),
  memoryLedgerEmbeddingStats: (model: string) =>
    call<EmbeddingStats>('memory_ledger_embedding_stats', { model }),
  memoryLedgerNarrativePrompt: (timeline: string) =>
    call<string>('memory_ledger_narrative_prompt', { timeline }),
  memoryLedgerProposeEvent: (input: Record<string, unknown>) =>
    call<{ outcome: 'created' | 'duplicate'; event_id?: string; existing_event_id?: string }>(
      'memory_ledger_propose_event',
      { input },
    ),
  memoryLedgerEvents: (limit?: number) =>
    call<LedgerEventNode[]>('memory_ledger_events', { limit: limit ?? null }),
  memoryLedgerPropose: (
    input: Record<string, unknown>,
    eventIds: string[] = [],
    autoActivate = false,
  ) =>
    call<LedgerProposeOutcome>('memory_ledger_propose', {
      input,
      eventIds,
      autoActivate,
    }),
  memoryLedgerFeedback: (
    input: Record<string, unknown>,
    actor: 'user' | 'agent_tool' = 'user',
    expectedVersion?: number,
  ) =>
    call<LedgerFeedbackResult>('memory_ledger_feedback', {
      input,
      actor,
      expectedVersion: expectedVersion ?? null,
    }),
  memoryLedgerUpdateThread: (
    memoryId: string,
    input: {
      content?: string
      thread_state?: ThreadState
      open_question?: string
      topic?: string
      occurrence_delta?: number
      evidence_ids?: string[]
    },
    actor: 'user' | 'agent_tool' | 'extracted' = 'user',
    expectedVersion?: number,
  ) =>
    call<LedgerFeedbackResult>('memory_ledger_update_thread', {
      memoryId,
      input,
      actor,
      expectedVersion: expectedVersion ?? null,
    }),
  memoryLedgerSupersede: (
    targetMemoryId: string,
    content: string,
    evidenceIds: string[],
    eventIds: string[],
    expectedVersion?: number,
  ) =>
    call<LedgerFeedbackResult>('memory_ledger_supersede', {
      targetMemoryId,
      content,
      evidenceIds,
      eventIds,
      expectedVersion: expectedVersion ?? null,
    }),
  memoryLedgerArchive: (
    memoryId: string,
    reason?: string,
    actor: 'user' | 'agent_tool' = 'user',
    expectedVersion?: number,
  ) =>
    call<LedgerFeedbackResult>('memory_ledger_archive', {
      memoryId,
      reason: reason ?? null,
      actor,
      expectedVersion: expectedVersion ?? null,
    }),
  memoryLedgerRestore: (
    memoryId: string,
    actor: 'user' | 'agent_tool' = 'user',
    expectedVersion?: number,
  ) =>
    call<LedgerFeedbackResult>('memory_ledger_restore', {
      memoryId,
      actor,
      expectedVersion: expectedVersion ?? null,
    }),
  memoryLedgerPurge: (memoryId: string, reason?: string) =>
    call<string[]>('memory_ledger_purge', { memoryId, reason: reason ?? null }),
  memoryLedgerIngestTurn: (input: Record<string, unknown>) =>
    call<Record<string, unknown>>('memory_ledger_ingest_turn', { input }),
  secretPut: (key: string, value: string) => call<void>('secret_put', { key, value }),
  secretGet: (key: string) => call<string | null>('secret_get', { key }),
  secretDelete: (key: string) => call<void>('secret_delete', { key }),
}
