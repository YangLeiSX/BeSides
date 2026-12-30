/** Request-side transcript normalization shared by every provider. */
import type {
  ImagePart,
  MemoryInterjection,
  Message,
  MessagePart,
  Role,
  SourceBadge,
  ToolResultPart,
  WhisperItem,
} from './types'

const ROLES: readonly Role[] = ['system', 'user', 'assistant', 'tool']

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Runtime validation for a persisted transcript. SQLite rows / localStorage
 * can predate the current schema or be partially corrupted; a malformed message
 * must never crash rendering or provider conversion. Unknown or incomplete
 * entries are dropped, display-only annotations are kept only when well-formed.
 */
export function sanitizeStoredMessages(value: unknown): Message[] {
  if (!Array.isArray(value)) return []
  const out: Message[] = []
  for (const raw of value) {
    const m = asObject(raw)
    if (!m) continue
    const id = typeof m.id === 'string' ? m.id : ''
    const role = m.role as Role
    if (!id || !ROLES.includes(role)) continue
    const rawParts = Array.isArray(m.parts) ? m.parts : []
    const parts: MessagePart[] = []
    for (const rawPart of rawParts) {
      const p = asObject(rawPart)
      if (!p) continue
      if (p.type === 'text' && typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text })
      } else if (p.type === 'reasoning' && typeof p.text === 'string') {
        parts.push({ type: 'reasoning', text: p.text })
      } else if (
        p.type === 'image' &&
        typeof p.dataUrl === 'string' &&
        p.dataUrl.startsWith('data:image/') &&
        typeof p.mimeType === 'string'
      ) {
        const image: ImagePart = {
          type: 'image',
          dataUrl: p.dataUrl,
          mimeType: p.mimeType,
        }
        if (typeof p.name === 'string') image.name = p.name
        parts.push(image)
      } else if (
        p.type === 'tool_call' &&
        typeof p.id === 'string' &&
        typeof p.name === 'string'
      ) {
        parts.push({ type: 'tool_call', id: p.id, name: p.name, args: p.args })
      } else if (
        p.type === 'tool_result' &&
        typeof p.id === 'string' &&
        typeof p.name === 'string' &&
        typeof p.content === 'string'
      ) {
        const result: ToolResultPart = {
          type: 'tool_result',
          id: p.id,
          name: p.name,
          content: p.content,
          status: p.status === 'running' ? 'running' : 'done',
        }
        if (typeof p.isError === 'boolean') result.isError = p.isError
        parts.push(result)
      }
    }
    if (parts.length === 0) continue
    const createdAt =
      typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m.createdAt : 0
    const message: Message = { id, role, parts, createdAt }
    if (m.kind === 'summary') message.kind = 'summary'
    if (Array.isArray(m.whispers)) {
      const whispers = m.whispers
        .map(asObject)
        .filter((w): w is Record<string, unknown> => w !== null && typeof w.text === 'string')
        .map((w) => {
          const item: WhisperItem = { text: String(w.text) }
          if (Array.isArray(w.evidence)) {
            item.evidence = w.evidence
              .map(asObject)
              .filter(
                (e): e is Record<string, unknown> =>
                  e !== null &&
                  ['user', 'tool', 'memory', 'context'].includes(String(e.kind)),
              )
              .map((e) => ({
                kind: String(e.kind) as 'user' | 'tool' | 'memory' | 'context',
                ...(typeof e.id === 'string' ? { id: e.id } : {}),
                ...(typeof e.label === 'string' ? { label: e.label } : {}),
              }))
          }
          return item
        })
      if (whispers.length > 0) message.whispers = whispers
    }
    if (Array.isArray(m.memoryRefs)) {
      const refs = m.memoryRefs
        .map(asObject)
        .filter(
          (r): r is Record<string, unknown> =>
            r !== null && typeof r.memoryId === 'string' && typeof r.content === 'string',
        )
        .map((r) => {
          const item: MemoryInterjection = {
            memoryId: String(r.memoryId),
            content: String(r.content),
            version: typeof r.version === 'number' ? r.version : 0,
            ...(typeof r.date === 'string' ? { date: r.date } : {}),
            ...(typeof r.validFrom === 'string' || r.validFrom === null
              ? { validFrom: r.validFrom as string | null }
              : {}),
            ...(typeof r.validTo === 'string' || r.validTo === null
              ? { validTo: r.validTo as string | null }
              : {}),
            ...(typeof r.expired === 'boolean' ? { expired: r.expired } : {}),
          }
          return item
        })
      if (refs.length > 0) message.memoryRefs = refs
    }
    if (Array.isArray(m.sources)) {
      const sources = m.sources
        .map(asObject)
        .filter(
          (s): s is Record<string, unknown> =>
            s !== null && (s.kind === 'verified' || s.kind === 'inferred'),
        )
        .map((s) => ({
          kind: s.kind as SourceBadge['kind'],
          ...(typeof s.note === 'string' ? { note: s.note } : {}),
        }))
      if (sources.length > 0) message.sources = sources
    }
    out.push(message)
  }
  return out
}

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
