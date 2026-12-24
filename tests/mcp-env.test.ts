import { describe, expect, it } from 'vitest'
import { formatEnvLines, parseEnvLines } from '../src/core/mcp-env'

describe('MCP STDIO env lines', () => {
  it('parses KEY=VALUE lines, keeps later equals signs and trims spacing', () => {
    const text = [
      'API_KEY=sk-demo==',
      '  BASE_URL = https://example.test/v1?a=b  ',
      'HF_TOKEN = hf_abc',
      '# comment',
      '',
      'NO_EQUALS',
      '=missing-key',
      'BAD NAME=ignored',
      '1DIGIT=ignored',
      'EMPTY=',
    ].join('\r\n')
    expect(parseEnvLines(text)).toEqual({
      API_KEY: 'sk-demo==',
      BASE_URL: 'https://example.test/v1?a=b',
      HF_TOKEN: 'hf_abc',
    })
  })

  it('ignores NUL values and lets the last duplicate win', () => {
    expect(parseEnvLines('A=one\nA=two\nB=bad\0value')).toEqual({ A: 'two' })
  })

  it('round-trips through the editor format', () => {
    const env = { API_KEY: 'sk-demo', ENDPOINT: 'https://api.test/v1?x=1' }
    expect(parseEnvLines(formatEnvLines(env))).toEqual(env)
    expect(formatEnvLines(undefined)).toBe('')
  })
})
