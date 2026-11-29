import { describe, expect, it } from 'vitest'
import { sseEvents } from '../src/core/sse'

const enc = (s: string) => new TextEncoder().encode(s)

/** Stream that hands out one pre-built chunk at a time from `pull`. */
function chunksStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++])
      else controller.close()
    },
  })
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const ev of sseEvents(stream)) {
    if (typeof ev === 'object' && ev !== null) out.push(ev)
  }
  return out
}

describe('sseEvents streaming edge cases', () => {
  it('reassembles a frame split across chunks and tolerates CRLF, comments, bad JSON and DONE', async () => {
    const stream = chunksStream([
      enc(': keepalive\n\n'),
      enc('data: {"ev":"star'),
      enc('t","n":1}\r\n'),
      enc('data: not-json\r\n'),
      enc('data: {"ev":"end"}\n'),
      enc('data: [DONE]\n'),
    ])
    expect(await collect(stream)).toEqual([{ ev: 'start', n: 1 }, { ev: 'end' }])
  })

  it('decodes a UTF-8 character whose bytes are split across two chunks', async () => {
    const payload = 'data: {"text":"你好"}\n'
    const bytes = enc(payload)
    // indexOf('你') is also its byte offset (all preceding chars are ASCII);
    // +1 splits after the first byte of the three-byte UTF-8 sequence.
    const split = payload.indexOf('你') + 1
    const stream = chunksStream([bytes.slice(0, split), bytes.slice(split)])
    expect(await collect(stream)).toEqual([{ text: '你好' }])
  })

  it('ignores blank lines, empty data lines and non-data fields between frames', async () => {
    const stream = chunksStream([enc('\n\ndata:\n\nevent: ping\ndata: {"ok":true}\n\n')])
    expect(await collect(stream)).toEqual([{ ok: true }])
  })

  it('joins multi-line data fields into one JSON value', async () => {
    const stream = chunksStream([enc('data: {"a":\ndata: 1}\n\n')])
    expect(await collect(stream)).toEqual([{ a: 1 }])
  })

  it('releases the reader lock after the stream is consumed', async () => {
    const stream = chunksStream([enc('data: {"a":1}\n')])
    const iterator = sseEvents(stream)
    expect(await iterator.next()).toEqual({ value: { a: 1 }, done: false })
    expect(await iterator.next()).toEqual({ value: undefined, done: true })
    expect(stream.locked).toBe(false)
  })

  it('releases the reader lock when iteration is abandoned early', async () => {
    const stream = chunksStream([enc('data: {"a":1}\ndata: {"b":2}\n')])
    const iterator = sseEvents(stream)
    expect(await iterator.next()).toEqual({ value: { a: 1 }, done: false })
    await iterator.return(undefined)
    expect(stream.locked).toBe(false)
  })
})
