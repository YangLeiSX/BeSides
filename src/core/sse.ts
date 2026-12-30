/** Emitted when the server sends the SSE terminator `data: [DONE]`. */
export const SSE_DONE: unique symbol = Symbol('sse-done')

/** Hard caps so a hostile/buggy endpoint cannot grow WebView memory without bound. */
export const MAX_SSE_FRAME_CHARS = 16 * 1024 * 1024
export const MAX_SSE_DATA_CHARS = 16 * 1024 * 1024

function parseData(data: string): unknown[] {
  const trimmed = data.trim()
  if (!trimmed || trimmed === '[DONE]') return []
  try {
    return [JSON.parse(trimmed)]
  } catch {
    // Some servers put several independent JSON lines in one event.
  }
  const out: unknown[] = []
  for (const line of trimmed.split('\n')) {
    const value = line.trim()
    if (!value || value === '[DONE]') continue
    try {
      out.push(JSON.parse(value))
    } catch {
      // ignore malformed frames
    }
  }
  return out
}

/** Parse SSE `data:` frames from a string into JSON values. */
export function parseSseString(text: string): unknown[] {
  const out: unknown[] = []
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    out.push(...parseData(data))
  }
  return out
}

/** Async generator over SSE frames from a fetch response body. */
export async function* sseEvents(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const reader = stream.getReader()
  // One decoder per stream: a shared decoder corrupts UTF-8 across concurrent streams.
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines: string[] = []
  let dataChars = 0

  const flush = function* (): Generator<unknown> {
    if (dataLines.length === 0) return
    const lines = dataLines
    dataLines = []
    dataChars = 0
    const hasDone = lines.some((line) => line.trim() === '[DONE]')
    const payload = lines.filter((line) => line.trim() !== '[DONE]').join('\n')
    yield* parseData(payload)
    if (hasDone) yield SSE_DONE
  }

  const drain = function* (): Generator<unknown> {
    let idx: number
    while ((idx = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '') {
        yield* flush()
        continue
      }
      if (line.startsWith(':')) continue
      if (line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '')
        dataChars += data.length
        if (dataChars > MAX_SSE_DATA_CHARS) {
          throw new Error('SSE 事件数据过大，已中止读取')
        }
        dataLines.push(data)
      }
      if (buffer.length > MAX_SSE_FRAME_CHARS) {
        throw new Error('SSE 单帧过大，已中止读取')
      }
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > MAX_SSE_FRAME_CHARS) {
        throw new Error('SSE 单帧过大，已中止读取')
      }
      yield* drain()
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      let line = buffer
      buffer = ''
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '')
        if (dataChars + data.length > MAX_SSE_DATA_CHARS) {
          throw new Error('SSE 事件数据过大，已中止读取')
        }
        dataLines.push(data)
      }
    }
    yield* flush()
  } finally {
    // `releaseLock()` alone leaves the underlying HTTP body downloading (the
    // plugin only drops its Rust response on stream cancel). Cancel first,
    // then release, whether the consumer broke early or an error was thrown.
    try {
      await reader.cancel()
    } catch {
      // Stream may already be closed/errored.
    } finally {
      reader.releaseLock()
    }
  }
}
