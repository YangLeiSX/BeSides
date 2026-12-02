import {
  textOf,
  type Message,
  type ReasoningPart,
  type ToolCallPart,
  type ToolResultPart,
} from './types'

export type ChatMapKind = 'user' | 'assistant' | 'tool' | 'reasoning'

export interface ChatMapItem {
  id: string
  kind: ChatMapKind
  summary: string
  at: number
  error?: boolean
  running?: boolean
}

const SUMMARY_MAX = 90
const SCAN_MAX = 240
const RESULT_MAX = 60

/** Collapse whitespace before it reaches a one-line rail/outline row. */
function toOneLine(text: string, max = SUMMARY_MAX): string {
  return text
    .slice(0, SCAN_MAX)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/** Reasoning is display-only text, but it still occupies vertical rail space. */
function reasoningOf(message: Message): string {
  return message.parts
    .filter((part): part is ReasoningPart => part.type === 'reasoning')
    .map((part) => part.text)
    .join('')
}

/**
 * Build the minimap/outline model from a transcript.
 *
 * Tool calls occupy real vertical space but carry no text, so they need their
 * own `tool` kind; otherwise the rail shows a gap where the call happened.
 * A thinking-only assistant message gets a `reasoning` row for the same reason
 * (notably while reasoning streams before any answer text exists). A tool-only
 * assistant message (the call announcement) and the following `tool` message
 * (the result) are both included and rendered in tool color.
 */
export function buildChatMapItems(messages: Message[]): ChatMapItem[] {
  const items: ChatMapItem[] = []
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'assistant') {
      const text = toOneLine(textOf(message))
      if (text) {
        items.push({ id: message.id, kind: message.role, summary: text, at: message.createdAt })
        continue
      }
      if (message.role === 'assistant') {
        const calls = message.parts.filter((part): part is ToolCallPart => part.type === 'tool_call')
        if (calls.length > 0) {
          const names = [...new Set(calls.map((call) => call.name))].join('、')
          items.push({
            id: message.id,
            kind: 'tool',
            summary: `调用 ${names}`,
            at: message.createdAt,
          })
        } else {
          const thinking = toOneLine(reasoningOf(message), RESULT_MAX)
          if (thinking) {
            // The panel row already labels this kind 思考; keep the summary as
            // the raw snippet so the row does not read 思考 思考 · …
            items.push({
              id: message.id,
              kind: 'reasoning',
              summary: thinking,
              at: message.createdAt,
            })
          }
        }
      }
      continue
    }
    if (message.role !== 'tool') continue
    const result = message.parts.find((part): part is ToolResultPart => part.type === 'tool_result')
    if (!result) continue
    const name = result.name || '工具'
    const snippet = result.status === 'running' ? '执行中…' : toOneLine(result.content, RESULT_MAX)
    items.push({
      id: message.id,
      kind: 'tool',
      summary: snippet ? `${name} · ${snippet}` : name,
      at: message.createdAt,
      ...(result.isError ? { error: true } : {}),
      ...(result.status === 'running' ? { running: true } : {}),
    })
  }
  return items
}
