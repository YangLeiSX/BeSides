/** Request-side transcript normalization shared by every provider. */
import type { Message } from './types'

/**
 * Merge adjacent user turns for the request only.
 *
 * The transcript can legitimately contain two user messages in a row: an
 * interrupted run may stop before its first token, and the queued message is
 * then appended without an assistant reply in between. Anthropic's Messages API
 * wants alternating roles, and some OpenAI-compatible gateways are equally
 * strict. The stored transcript keeps both messages; only the request is folded.
 */
export function normalizeUserTurns(messages: Message[]): Message[] {
  const out: Message[] = []
  for (const message of messages) {
    const previous = out[out.length - 1]
    if (message.role === 'user' && previous?.role === 'user') {
      out[out.length - 1] = { ...previous, parts: [...previous.parts, ...message.parts] }
      continue
    }
    out.push(message)
  }
  return out
}
