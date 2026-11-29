export interface ParsedToolArgs {
  args: unknown
  error?: string
}

/** Tool arguments must be a JSON object. Surface malformed payloads instead of silently using {}. */
export function parseToolArgs(raw: string): ParsedToolArgs {
  const trimmed = raw.trim()
  if (!trimmed) return { args: {} }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { args: {}, error: 'tool arguments must be a JSON object' }
    }
    return { args: parsed }
  } catch (e) {
    return { args: {}, error: `invalid tool arguments JSON: ${String(e)}` }
  }
}
