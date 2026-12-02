import { describe, expect, it } from 'vitest'
import {
  estimateImageTokens,
  estimateTokens,
  formatTokenCount,
  formatTtft,
  messageTokens,
} from '../src/core/metrics'
import type { Message } from '../src/core/types'

const msg = (parts: Message['parts']): Message => ({
  id: 'm',
  role: 'assistant',
  parts,
  createdAt: 0,
})

describe('metrics', () => {
  it('estimates CJK and latin text with different densities', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    // 3 CJK chars at 1.5 chars/token -> 2 tokens.
    expect(estimateTokens('你好吗')).toBe(2)
    expect(estimateTokens('你好世界')).toBe(3)
  })

  it('counts text, tool calls and tool results but not reasoning', () => {
    expect(messageTokens(msg([{ type: 'text', text: 'abcd' }]))).toBe(1)
    expect(
      messageTokens(
        msg([
          { type: 'text', text: 'abcd' },
          { type: 'reasoning', text: 'a long private thought '.repeat(50) },
          { type: 'tool_call', id: 't', name: 'search', args: { q: 'abcd' } },
        ]),
      ),
    ).toBeGreaterThan(1)
    expect(
      messageTokens(
        msg([{ type: 'tool_result', id: 't', name: 'search', content: 'abcd' }]),
      ),
    ).toBe(1)
  })

  it('reserves a conservative context budget for each image part', () => {
    expect(
      estimateImageTokens([
        msg([
          { type: 'image', dataUrl: 'data:image/webp;base64,AA', mimeType: 'image/webp' },
          { type: 'image', dataUrl: 'data:image/webp;base64,BB', mimeType: 'image/webp' },
        ]),
      ]),
    ).toBe(2048)
  })

  it('formats token counts and TTFT compactly', () => {
    expect(formatTokenCount(48)).toBe('48')
    expect(formatTokenCount(12_300)).toBe('12k')
    expect(formatTokenCount(1_250)).toBe('1.3k')
    expect(formatTtft(820)).toBe('820ms')
    expect(formatTtft(1_240)).toBe('1.2s')
  })
})
