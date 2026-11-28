const decoder = new TextDecoder()

/** Parse SSE `data:` lines from a string into JSON values. */
export function parseSseString(text: string): unknown[] {
  const out: unknown[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      out.push(JSON.parse(data))
    } catch {
      // ignore malformed frames
    }
  }
  return out
}

/** Async generator over SSE frames from a fetch response body. */
export async function* sseEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = stream.getReader()
  let buffer = ''
  const emitLine = function* (raw: string): Generator<unknown> {
    const line = raw.trim()
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    try {
      yield JSON.parse(data)
    } catch {
      // ignore malformed frames
    }
  }

  const drain = function* (): Generator<unknown> {
    let idx: number
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      yield* emitLine(line)
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      yield* drain()
    }
    buffer += decoder.decode()
    yield* drain()
    if (buffer.trim()) yield* emitLine(buffer)
  } finally {
    reader.releaseLock()
  }
}
