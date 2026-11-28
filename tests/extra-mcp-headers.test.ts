import { describe, expect, it } from 'vitest'
import { formatHeaderLines, parseHeaderLines } from '../src/core/mcp-headers'

describe('MCP header lines', () => {
  it('parses colon and equals forms, ignores comments and junk', () => {
    const text = [
      'Authorization: Bearer abc.def',
      'X-API-Key=xyz',
      '# comment',
      '',
      'NoSeparator',
      '  X-Trace : 1  ',
    ].join('\n')
    expect(parseHeaderLines(text)).toEqual({
      Authorization: 'Bearer abc.def',
      'X-API-Key': 'xyz',
      'X-Trace': '1',
    })
  })

  it('round-trips through the editor format', () => {
    const headers = { Authorization: 'Bearer abc', 'X-API-Key': 'xyz' }
    expect(parseHeaderLines(formatHeaderLines(headers))).toEqual(headers)
    expect(formatHeaderLines(undefined)).toBe('')
  })
})