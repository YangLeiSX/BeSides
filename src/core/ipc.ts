import { invoke } from '@tauri-apps/api/core'
import { cosineSimilarity } from './kb'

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

export type MemoryOpStatus =
  | 'applied'
  | 'duplicate'
  | 'conflict'
  | 'forbidden'
  | 'missing'
  | 'invalid'

export interface MemoryOpResult {
  action: string
  status: MemoryOpStatus
  id?: string | null
  entry?: Record<string, unknown> | null
}

export interface KnowledgeBase {
  id: number
  name: string
  embeddingModel: string
  createdAt: number
  fileCount?: number
  chunkCount?: number
}

export interface KbFile {
  filename: string
  chunks: number
}

interface LocalDb {
  conversations: Conversation[]
  conversationJson: Record<string, string>
  servers: McpServerConfig[]
  bases: KnowledgeBase[]
  chunks: Array<{
    baseId: number
    filename: string
    chunkIndex: number
    text: string
    embedding: number[]
  }>
  memories: Array<Record<string, unknown>>
}

const DB_KEY = 'besides.browserdb.v1'
const EMPTY_DB: LocalDb = {
  conversations: [],
  conversationJson: {},
  servers: [],
  bases: [],
  chunks: [],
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

/** Browser fallback so the web UI is testable before packaging with Tauri. */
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
    case 'save_conversation': {
      const id = String(args.id)
      const now = Date.now()
      const prev = db.conversations.find((c) => c.id === id)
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
      writeDb(db)
      return undefined as T
    }
    case 'delete_conversation':
      db.conversations = db.conversations.filter((c) => c.id !== String(args.id))
      delete db.conversationJson[String(args.id)]
      writeDb(db)
      return undefined as T
    case 'rename_conversation': {
      const conv = db.conversations.find((c) => c.id === String(args.id))
      if (conv) {
        conv.title = String(args.title)
        conv.updatedAt = Date.now()
      }
      writeDb(db)
      return undefined as T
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
      db.conversations = db.conversations.filter((c) => !ids.includes(c.id))
      for (const id of ids) delete db.conversationJson[id]
      writeDb(db)
      return ids.length as T
    }
    case 'conversations_purge_expired': {
      const cutoff = Date.now() - Number(args.days ?? 30) * 86_400_000
      const gone = db.conversations.filter((c) => c.deletedAt && c.deletedAt <= cutoff)
      db.conversations = db.conversations.filter((c) => !gone.includes(c))
      for (const c of gone) delete db.conversationJson[c.id]
      writeDb(db)
      return gone.length as T
    }
    case 'history_search_fts': {
      const query = String(args.query).trim().toLowerCase()
      if (!query) return [] as T
      const terms = query.split(/\s+/)
      const hits: HistoryHit[] = []
      for (const conv of db.conversations) {
        if (conv.deletedAt) continue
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
    case 'mcp_save_server': {
      const server = args.server as McpServerConfig
      db.servers = [server, ...db.servers.filter((s) => s.id !== server.id)]
      writeDb(db)
      return undefined as T
    }
    case 'mcp_remove_server':
      db.servers = db.servers.filter((s) => s.id !== String(args.id))
      writeDb(db)
      return undefined as T
    case 'mcp_list_tools':
      return { tools: [], errors: {} } as T
    case 'mcp_call_tool':
      throw new Error('浏览器模式下无法调用 MCP；请用 npm run tauri dev 测试')
    case 'kb_list_bases':
      return db.bases.map((b) => {
        const chunks = db.chunks.filter((c) => c.baseId === b.id)
        return {
          ...b,
          fileCount: new Set(chunks.map((c) => c.filename)).size,
          chunkCount: chunks.length,
        }
      }) as T
    case 'kb_create_base': {
      const base: KnowledgeBase = {
        id: Math.max(0, ...db.bases.map((b) => b.id)) + 1,
        name: String(args.name),
        embeddingModel: String(args.embeddingModel),
        createdAt: Date.now(),
      }
      db.bases.push(base)
      writeDb(db)
      return base.id as T
    }
    case 'kb_list_files': {
      const counts = new Map<string, number>()
      for (const c of db.chunks) {
        if (c.baseId !== Number(args.baseId)) continue
        counts.set(c.filename, (counts.get(c.filename) ?? 0) + 1)
      }
      return [...counts.entries()].map(([filename, chunks]) => ({ filename, chunks })) as T
    }
    case 'kb_delete_base': {
      const id = Number(args.baseId)
      db.bases = db.bases.filter((b) => b.id !== id)
      db.chunks = db.chunks.filter((c) => c.baseId !== id)
      writeDb(db)
      return undefined as T
    }
    case 'kb_update_embedding_model': {
      const id = Number(args.baseId)
      const base = db.bases.find((b) => b.id === id)
      if (base) base.embeddingModel = String(args.model)
      const before = db.chunks.length
      db.chunks = db.chunks.filter((c) => c.baseId !== id)
      writeDb(db)
      return (before - db.chunks.length) as T
    }
    case 'kb_add_document': {
      const baseId = Number(args.baseId)
      const base = db.bases.find((b) => b.id === baseId)
      if (!base) throw new Error(`知识库不存在：${baseId}`)
      const embeddingModel = String(args.embeddingModel ?? '')
      if (embeddingModel !== base.embeddingModel) {
        throw new Error(
          `嵌入模型不一致：知识库使用 ${base.embeddingModel}，本次使用 ${embeddingModel}`,
        )
      }
      const texts = args.texts as string[]
      const embeddings = args.embeddings as number[][]
      texts.forEach((text, i) => {
        db.chunks.push({
          baseId,
          filename: String(args.filename),
          chunkIndex: i,
          text,
          embedding: embeddings[i] ?? [],
        })
      })
      writeDb(db)
      return texts.length as T
    }
    case 'kb_search': {
      const baseId = Number(args.baseId)
      const base = db.bases.find((b) => b.id === baseId)
      if (!base) throw new Error(`知识库不存在：${baseId}`)
      const embeddingModel = String(args.embeddingModel ?? '')
      if (embeddingModel !== base.embeddingModel) {
        throw new Error(
          `嵌入模型不一致：知识库使用 ${base.embeddingModel}，本次使用 ${embeddingModel}`,
        )
      }
      const vector = args.embedding as number[]
      const topK = Number(args.topK)
      const hits = db.chunks
        .filter((c) => c.baseId === baseId)
        .map((c) => ({
          text: c.text,
          filename: c.filename,
          chunkIndex: c.chunkIndex,
          score: cosineSimilarity(vector, c.embedding),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK)
      return hits as T
    }
    case 'upload_dir':
      return '/tmp/besides-uploads' as T
    case 'write_debug_log':
      console.log(`[besides ${String(args.name)}]`, args.text)
      localStorage.setItem(`besides.${String(args.name)}`, String(args.text))
      return `localStorage:besides.${String(args.name)}` as T
    case 'write_upload_file':
      throw new Error('浏览器模式下无法写入本地文件；请用 npm run tauri dev 测试')
    case 'write_upload_file_base64':
      throw new Error('浏览器模式下无法写入本地文件；请用 npm run tauri dev 测试')
    case 'copy_upload_file':
      throw new Error('浏览器模式下无法复制本地文件；请用 npm run tauri dev 测试')
    case 'read_text_file':
      throw new Error('浏览器模式下无法读取本地文件；请用 npm run tauri dev 测试')
    case 'mineru_convert':
      throw new Error('浏览器模式下无法调用 MinerU；请用 npm run tauri dev 测试')
    case 'memory_list':
      return db.memories as T
    case 'memory_save': {
      const entry = args.entry as Record<string, unknown>
      const id = String(entry.id)
      const next = { ...entry, updatedAt: Number(entry.updatedAt ?? entry.createdAt ?? Date.now()) }
      db.memories = [next, ...db.memories.filter((m) => String(m.id) !== id)]
      writeDb(db)
      return undefined as T
    }
    case 'memory_apply': {
      const normalize = (text: string) =>
        text
          .toLowerCase()
          .replace(/[\s，。、；：！？,.;:!?（）()【】「」"'“”‘’\[\]]/g, '')
      const ops = (args.ops as Array<Record<string, unknown>>) ?? []
      const results: MemoryOpResult[] = []
      let seq = 0
      for (const op of ops) {
        const action = String(op.action ?? '')
        const now = Date.now()
        const source = String(op.source ?? 'tool')
        if (action === 'add') {
          const content = String(op.content ?? '').trim()
          if (!content) {
            results.push({ action, status: 'invalid' })
            continue
          }
          const duplicate = db.memories.find(
            (m) => m.status === 'active' && normalize(String(m.content ?? '')) === normalize(content),
          )
          if (duplicate) {
            results.push({
              action,
              status: 'duplicate',
              id: String(duplicate.id),
              entry: duplicate,
            })
            continue
          }
          const id = String(op.id ?? `mem_${now}_${seq++}`)
          const entry: Record<string, unknown> = {
            id,
            type: String(op.type ?? 'identity'),
            content,
            source,
            scope: String(op.scope ?? 'global'),
            status: String(op.status ?? 'active'),
            relatedIds: Array.isArray(op.relatedIds) ? op.relatedIds : [],
            createdAt: now,
            updatedAt: now,
          }
          db.memories = [entry, ...db.memories]
          results.push({ action, status: 'applied', id, entry })
          continue
        }
        const id = String(op.id ?? '')
        const current = db.memories.find((m) => String(m.id) === id)
        if (!current) {
          results.push({ action, status: 'missing', id })
          continue
        }
        const expected = op.expectedUpdatedAt
        if (typeof expected === 'number' && Number(current.updatedAt ?? 0) !== expected) {
          results.push({ action, status: 'conflict', id, entry: current })
          continue
        }
        if (source === 'extracted' && current.source !== 'extracted') {
          results.push({ action, status: 'forbidden', id, entry: current })
          continue
        }
        if (action === 'update') {
          current.content = String(op.content ?? current.content)
          current.type = String(op.type ?? current.type)
          current.source = source
        } else if (action === 'archive') {
          current.status = 'archived'
        } else if (action === 'restore') {
          current.status = 'active'
        } else {
          results.push({ action, status: 'invalid', id })
          continue
        }
        current.updatedAt = now
        results.push({ action, status: 'applied', id, entry: current })
      }
      writeDb(db)
      return results as T
    }
    case 'memory_delete': {
      db.memories = db.memories.filter((m) => String(m.id) !== String(args.id))
      writeDb(db)
      return undefined as T
    }
    default:
      throw new Error(`unknown command in browser mode: ${cmd}`)
  }
}

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
  inTauri ? invoke<T>(cmd, args) : invokeBrowser<T>(cmd, args)

export const api = {
  loadEnv: (path: string) => call<Record<string, string>>('load_env', { path }),
  listConversations: (view: ConversationView = 'active') =>
    call<Conversation[]>('list_conversations', { view }),
  getConversation: (id: string, includeTrash = false) =>
    call<string | null>('get_conversation', { id, includeTrash }),
  saveConversation: (id: string, title: string, json: string) =>
    call<void>('save_conversation', { id, title, json }),
  deleteConversation: (id: string) => call<void>('delete_conversation', { id }),
  renameConversation: (id: string, title: string) => call<void>('rename_conversation', { id, title }),
  setConversationState: (ids: string[], action: 'archive' | 'unarchive' | 'trash' | 'restore') =>
    call<number>('conversations_set_state', { ids, action }),
  purgeConversations: (ids: string[]) => call<number>('conversations_purge', { ids }),
  purgeExpiredConversations: (days = 30) =>
    call<number>('conversations_purge_expired', { days }),
  searchHistoryFts: (query: string, limit = 50) =>
    call<HistoryHit[]>('history_search_fts', { query, limit }),
  searchHistoryVectors: (model: string, embedding: number[], limit = 50) =>
    call<HistoryHit[]>('history_search_vectors', { model, embedding, limit }),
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
  listBases: () => call<KnowledgeBase[]>('kb_list_bases'),
  listFiles: (baseId: number) => call<KbFile[]>('kb_list_files', { baseId }),
  createBase: (name: string, embeddingModel: string) =>
    call<number>('kb_create_base', { name, embeddingModel }),
  deleteBase: (baseId: number) => call<void>('kb_delete_base', { baseId }),
  updateBaseModel: (baseId: number, model: string) =>
    call<number>('kb_update_embedding_model', { baseId, model }),
  addDocument: (
    baseId: number,
    filename: string,
    texts: string[],
    embeddings: number[][],
    embeddingModel: string,
  ) =>
    call<number>('kb_add_document', { baseId, filename, texts, embeddings, embeddingModel }),
  searchBase: (
    baseId: number,
    embedding: number[],
    topK: number,
    embeddingModel: string,
  ) =>
    call<Array<{ text: string; filename: string; chunkIndex: number; score: number }>>('kb_search', {
      baseId,
      embedding,
      topK,
      embeddingModel,
    }),
  uploadDir: () => call<string>('upload_dir'),
  writeDebugLog: (name: string, text: string) => call<string>('write_debug_log', { name, text }),
  writeUploadFile: (name: string, data: number[]) => call<string>('write_upload_file', { name, data }),
  writeUploadFileBase64: (name: string, data: string) =>
    call<string>('write_upload_file_base64', { name, data }),
  copyUploadFile: (path: string) => call<string>('copy_upload_file', { path }),
  readTextFile: (path: string) => call<string>('read_text_file', { path }),
  mineruConvert: (
    filePath: string,
    baseUrl: string,
    tier: number,
    pageRange: string,
    forceOcr: boolean,
  ) => call<string>('mineru_convert', { filePath, baseUrl, tier, pageRange, forceOcr }),
  listMemories: () => call<Array<Record<string, unknown>>>('memory_list'),
  saveMemory: (entry: Record<string, unknown>) => call<void>('memory_save', { entry }),
  applyMemories: (ops: Array<Record<string, unknown>>) =>
    call<MemoryOpResult[]>('memory_apply', { ops }),
  deleteMemory: (id: string) => call<void>('memory_delete', { id }),
}
