import type { Message } from './types'

/** Query built from the latest user turn for selective memory recall. */
export function buildRecallQuery(messages: Message[]): string {
  const userTurns = messages.filter((m) => m.role === 'user' && m.id !== 'streaming')
  const latest = userTurns[userTurns.length - 1]
  if (!latest) return ''
  return latest.parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('')
    .trim()
    .slice(-400)
}
