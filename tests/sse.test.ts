import { describe, expect, it } from 'vitest'
import { parseSseString } from '../src/core/sse'

describe('parseSseString', () => {
  it('parses data frames and ignores comments and DONE', () => {
    const text = ': keepalive\ndata: {"a":1}\n\ndata: {"b":2}\r\ndata: [DONE]\n\n'
    expect(parseSseString(text)).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('ignores malformed json', () => {
    expect(parseSseString('data: not-json\ndata: {"ok":true}\n')).toEqual([{ ok: true }])
  })
})
