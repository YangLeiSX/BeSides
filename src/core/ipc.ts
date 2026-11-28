import { invoke } from '@tauri-apps/api/core'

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
}

export const api = {
  loadEnv: (path: string) => invoke<Record<string, string>>('load_env', { path }),
  listConversations: () => invoke<Conversation[]>('list_conversations'),
  getConversation: (id: string) => invoke<string | null>('get_conversation', { id }),
  saveConversation: (id: string, title: string, json: string) =>
    invoke<void>('save_conversation', { id, title, json }),
  deleteConversation: (id: string) => invoke<void>('delete_conversation', { id }),
  listServers: () => invoke<McpServerConfig[]>('mcp_list_servers'),
  saveServer: (server: McpServerConfig) => invoke<void>('mcp_save_server', { server }),
  removeServer: (id: string) => invoke<void>('mcp_remove_server', { id }),
  listTools: () => invoke<McpToolInfo[]>('mcp_list_tools'),
  callTool: (serverId: string, name: string, args: Record<string, unknown>) =>
    invoke<unknown>('mcp_call_tool', { serverId, name, args }),
  listBases: () => invoke<KnowledgeBase[]>('kb_list_bases'),
  createBase: (name: string, embeddingModel: string) =>
    invoke<KnowledgeBase>('kb_create_base', { name, embeddingModel }),
  addDocument: (baseId: number, filename: string, texts: string[], embeddings: number[][]) =>
    invoke<number>('kb_add_document', { baseId, filename, texts, embeddings }),
  searchBase: (baseId: number, embedding: number[], topK: number) =>
    invoke<Array<{ text: string; filename: string; chunkIndex: number; score: number }>>('kb_search', {
      baseId,
      embedding,
      topK,
    }),
  writeUploadFile: (name: string, data: number[]) => invoke<string>('write_upload_file', { name, data }),
  listMemories: () => invoke<Array<Record<string, unknown>>>('memory_list'),
  saveMemory: (entry: Record<string, unknown>) => invoke<void>('memory_save', { entry }),
}
