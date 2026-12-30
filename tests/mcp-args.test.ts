import { describe, expect, it } from 'vitest'
import { parseArgsInput } from '../src/core/mcp-args'

describe('MCP STDIO argument parsing', () => {
  it('keeps quoted paths with spaces intact including Windows backslashes', () => {
    expect(parseArgsInput('"C:\\Program Files\\mcp\\server.py" --flag value')).toEqual([
      'C:\\Program Files\\mcp\\server.py',
      '--flag',
      'value',
    ])
  })

  it("supports single quotes and quoted phrases inside arguments", () => {
    expect(parseArgsInput(`--name "my tool" --mode 'fast path'`)).toEqual([
      '--name',
      'my tool',
      '--mode',
      'fast path',
    ])
  })

  it('handles empty quotes and adjacent quoted fragments as one token', () => {
    expect(parseArgsInput('"" --x="a b" tail')).toEqual(['', '--x=a b', 'tail'])
  })

  it('returns an empty list for whitespace-only input', () => {
    expect(parseArgsInput('   \t  ')).toEqual([])
  })
})
