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
    case 'list_conversations':
      return db.conversations as T
    case 'get_conversation':
      return (db.conversationJson[String(args.id)] ?? null) as T
    case 'save_conversation': {
      const id = String(args.id)
      const now = Date.now()
      const prev = db.conversations.find((c) => c.id === id)
      db.conversations = [
        { id, title: String(args.title), createdAt: prev?.createdAt ?? now, updatedAt: now },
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
      db.memories = [entry, ...db.memories.filter((m) => String(m.id) !== id)]
      writeDb(db)
      return undefined as T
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
  listConversations: () => call<Conversation[]>('list_conversations'),
  getConversation: (id: string) => call<string | null>('get_conversation', { id }),
  saveConversation: (id: string, title: string, json: string) =>
    call<void>('save_conversation', { id, title, json }),
  deleteConversation: (id: string) => call<void>('delete_conversation', { id }),
  renameConversation: (id: string, title: string) => call<void>('rename_conversation', { id, title }),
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
  deleteMemory: (id: string) => call<void>('memory_delete', { id }),
}
