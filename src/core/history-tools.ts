import { embedTexts, type EmbeddingConfig } from './kb'
import { filterSemanticHits, mergeHistoryHits, type MergedHistoryHit } from './history'
import { api, type Conversation } from './ipc'
import { sanitizeStoredMessages } from './messages'
import { formatStamp, toMillis } from './time-context'
import type { Message, ToolSchema } from './types'

export { toMillis } from './time-context'

export const HISTORY_TOOL_NAMES = ['search_conversations', 'read_conversation'] as const
export type HistoryToolName = (typeof HISTORY_TOOL_NAMES)[number]

/** Empty-query search returns this many of the most recently updated conversations. */
const RECENT_CONVERSATIONS = 3

export const HISTORY_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'search_conversations',
    description:
      '检索用户过去保存的对话记录（关键词 + 语义，已归档的也会返回，回收站除外）。' +
      '当用户说“我们之前聊过”“上次讨论的结论”“以前提到过”或需要引用旧对话时使用。' +
      '返回对话 ID、标题、日期和命中片段；片段不完整时用 read_conversation 读取上下文。' +
      'query 留空时返回最近 3 个对话，用于判断“上次”聊的是什么。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            '检索词或自然语言问题，例如“部署脚本”“上次说的索引方案”；留空则返回最近的对话',
        },
        limit: {
          type: 'integer',
          description: '返回的命中条数，默认 8，最多 20（query 为空时忽略）',
        },
      },
    },
  },
  {
    name: 'read_conversation',
    description:
      '读取某个历史对话的正文，只包含用户和助手的文字（省略推理过程和工具输出）。' +
      'conversationId 来自 search_conversations 的结果；每条消息带发送时间。可用 aroundMessageId 从某条命中附近开始读。',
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
function stampOf(ts: number): string {
  return ts > 0 ? formatStamp(ts) : ''
}

/** Trim a conversation to a readable window instead of flooding the context. */
export function formatConversation(
  messages: Message[],
  conversationId: string,
  aroundMessageId = '',
): string {
  const usable = messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({
      id: message.id,
      role: message.role,
      at: stampOf(message.createdAt),
      text: messageText(message),
    }))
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

  const withTime = usable.filter((message) => message.at)
  return JSON.stringify({
    conversationId,
    startedAt: withTime[0]?.at ?? '',
    lastAt: withTime[withTime.length - 1]?.at ?? '',
    totalMessages: usable.length,
    truncated: picked.length < usable.length,
    messages: picked,
  })
}

/** Most recently updated conversations, for an empty search query. */
export function formatRecentConversations(
  conversations: Conversation[],
  excludeConvId?: string,
): string {
  const recent = conversations
    .filter((conv) => conv.id !== excludeConvId)
    .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt))
    .slice(0, RECENT_CONVERSATIONS)
  return JSON.stringify({
    count: recent.length,
    results: recent.map((conv) => ({
      conversationId: conv.id,
      title: conv.title || '未命名',
      date: formatLocalDateTime(conv.updatedAt),
      archived: Boolean(conv.archivedAt),
    })),
    hint: '未指定检索词，返回最近的对话。需要正文时用 read_conversation。',
  })
}

export interface HistoryToolContext {
  embedding: EmbeddingConfig
  /** Do not return the conversation the user is currently in. */
  excludeConvId?: string
  /** Cancels an in-flight semantic query when the chat run is stopped. */
  signal?: AbortSignal
}

export async function runHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: HistoryToolContext,
): Promise<string> {
  if (name === 'search_conversations') {
    const query = String(args.query ?? '').trim()
    if (!query) {
      const [active, archived] = await Promise.all([
        api.listConversations('active'),
        api.listConversations('archived'),
      ])
      return formatRecentConversations([...active, ...archived], ctx.excludeConvId)
    }
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8))

    // Exclude the current conversation inside SQL: filtering after top-K would
    // let hits from the current chat crowd out every other conversation.
    const excluded = ctx.excludeConvId ?? null
    const keyword = await api.searchHistoryFts(query, 40, excluded)
    let semantic: typeof keyword = []
    const model = ctx.embedding.model.trim()
    if (model && ctx.embedding.baseUrl.trim() && !ctx.signal?.aborted) {
      try {
        const [vector] = await embedTexts([query], ctx.embedding, {
          timeoutMs: 8_000,
          priority: true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        if (!ctx.signal?.aborted) {
          semantic = await api.searchHistoryVectors(model, vector, 40, excluded)
        }
      } catch {
        // The keyword index is enough to answer; never fail the tool on embeddings.
      }
    }
    const merged = mergeHistoryHits(keyword, filterSemanticHits(semantic), 40)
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
    let decoded: unknown
    try {
      decoded = JSON.parse(raw)
    } catch {
      throw new Error('对话数据损坏，无法读取')
    }
    if (!Array.isArray(decoded)) throw new Error('对话数据格式无效')
    return formatConversation(
      sanitizeStoredMessages(decoded),
      conversationId,
      String(args.aroundMessageId ?? ''),
    )
  }

  throw new Error(`未知历史工具：${name}`)
}

export function isHistoryTool(name: string): name is HistoryToolName {
  return (HISTORY_TOOL_NAMES as readonly string[]).includes(name)
}
