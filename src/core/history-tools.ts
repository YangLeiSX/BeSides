import { embedTexts, type EmbeddingConfig } from './kb'
import { filterSemanticHits, mergeHistoryHits, type MergedHistoryHit } from './history'
import { api } from './ipc'
import type { Message, ToolSchema } from './types'

export const HISTORY_TOOL_NAMES = ['search_conversations', 'read_conversation'] as const
export type HistoryToolName = (typeof HISTORY_TOOL_NAMES)[number]

export const HISTORY_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'search_conversations',
    description:
      '检索用户过去保存的对话记录（关键词 + 语义，已归档的也会返回，回收站除外）。' +
      '当用户说“我们之前聊过”“上次讨论的结论”“以前提到过”或需要引用旧对话时使用。' +
      '返回对话 ID、标题、日期和命中片段；片段不完整时用 read_conversation 读取上下文。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索词或自然语言问题，例如“部署脚本”“上次说的索引方案”',
        },
        limit: {
          type: 'integer',
          description: '返回的命中条数，默认 8，最多 20',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_conversation',
    description:
      '读取某个历史对话的正文，只包含用户和助手的文字（省略推理过程和工具输出）。' +
      'conversationId 来自 search_conversations 的结果；可用 aroundMessageId 从某条命中附近开始读。',
    parameters: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'search_conversations 返回的 conversationId' },
        aroundMessageId: {
          type: 'string',
          description: '可选：从这条消息附近开始读，通常是命中片段的 messageId',
        },
      },
      required: ['conversationId'],
    },
  },
]

const MAX_RESULT_CHARS = 6000
const MAX_MESSAGE_CHARS = 800

/** `updatedAt` / `deletedAt` are stored as seconds in SQLite; tests and older
 * browser data use milliseconds. Accept both. */
export function toMillis(ts: number): number {
  if (!ts) return 0
  return ts > 1e12 ? ts : ts * 1000
}

function formatLocalDateTime(ts: number): string {
  const d = new Date(toMillis(ts))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatHistoryHits(hits: MergedHistoryHit[], limit = 8): string {
  const top = hits.slice(0, Math.max(1, limit))
  return JSON.stringify({
    count: top.length,
    results: top.map((hit) => ({
      conversationId: hit.convId,
      messageId: hit.msgId,
      title: hit.title || '未命名',
      date: formatLocalDateTime(hit.updatedAt),
      role: hit.role === 'title' ? 'title' : hit.role === 'user' ? 'user' : 'assistant',
      archived: hit.archived,
      snippet: hit.text,
    })),
    hint: '片段可能被截断；回答用户前如果缺上下文，调用 read_conversation。',
  })
}

function messageText(message: Message): string {
  return message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

/** Trim a conversation to a readable window instead of flooding the context. */
export function formatConversation(
  messages: Message[],
  conversationId: string,
  aroundMessageId = '',
): string {
  const usable = messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({ id: message.id, role: message.role, text: messageText(message) }))
    .filter((message) => message.text.length > 0)

  let end = usable.length
  if (aroundMessageId) {
    const index = usable.findIndex((message) => message.id === aroundMessageId)
    if (index >= 0) end = Math.min(usable.length, index + 12)
  }

  const picked: typeof usable = []
  let used = 0
  for (let i = end - 1; i >= 0; i -= 1) {
    const text = usable[i].text.slice(0, MAX_MESSAGE_CHARS)
    if (picked.length > 0 && used + text.length > MAX_RESULT_CHARS) break
    picked.unshift({ ...usable[i], text })
    used += text.length
  }

  return JSON.stringify({
    conversationId,
    totalMessages: usable.length,
    truncated: picked.length < usable.length,
    messages: picked,
  })
}

export interface HistoryToolContext {
  embedding: EmbeddingConfig
  /** Do not return the conversation the user is currently in. */
  excludeConvId?: string
}

export async function runHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: HistoryToolContext,
): Promise<string> {
  if (name === 'search_conversations') {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('query 不能为空')
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8))

    const keyword = await api.searchHistoryFts(query, 40)
    let semantic: typeof keyword = []
    const model = ctx.embedding.model.trim()
    if (model && ctx.embedding.baseUrl.trim()) {
      try {
        const [vector] = await embedTexts([query], ctx.embedding)
        semantic = await api.searchHistoryVectors(model, vector, 40)
      } catch {
        // The keyword index is enough to answer; never fail the tool on embeddings.
      }
    }
    const merged = mergeHistoryHits(keyword, filterSemanticHits(semantic), 40).filter(
      (hit) => !ctx.excludeConvId || hit.convId !== ctx.excludeConvId,
    )
    if (merged.length === 0) {
      return JSON.stringify({ count: 0, results: [], hint: '没有找到匹配的历史对话。' })
    }
    return formatHistoryHits(merged, limit)
  }

  if (name === 'read_conversation') {
    const conversationId = String(args.conversationId ?? '').trim()
    if (!conversationId) throw new Error('conversationId 不能为空')
    const raw = await api.getConversation(conversationId)
    if (!raw) throw new Error('找不到这个对话，可能已被彻底删除')
    let messages: Message[]
    try {
      messages = JSON.parse(raw) as Message[]
    } catch {
      throw new Error('对话数据损坏，无法读取')
    }
    if (!Array.isArray(messages)) throw new Error('对话数据格式无效')
    return formatConversation(messages, conversationId, String(args.aroundMessageId ?? ''))
  }

  throw new Error(`未知历史工具：${name}`)
}

export function isHistoryTool(name: string): name is HistoryToolName {
  return (HISTORY_TOOL_NAMES as readonly string[]).includes(name)
}