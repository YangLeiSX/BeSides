import { beforeEach, describe, expect, it, vi } from 'vitest'

const { completeMock } = vi.hoisted(() => ({ completeMock: vi.fn() }))
vi.mock('../src/core/providers/complete', () => ({ complete: completeMock }))

import { compactMessages, compactSplitIndex } from '../src/core/compact'
import type { Message } from '../src/core/types'

const msg = (i: number, text: string): Message => ({
  id: `m${i}`,
  role: i % 2 === 0 ? 'user' : 'assistant',
  parts: [{ type: 'text', text }],
  createdAt: i,
})

const cfg = {
  id: 'p',
  name: 'Fake',
  protocol: 'openai-chat' as const,
  baseUrl: 'https://gw.test/v1',
  apiKey: 'k',
}

describe('context compaction', () => {
  beforeEach(() => completeMock.mockReset())

  it('keeps short transcripts untouched', () => {
    const short = [0, 1, 2].map((i) => msg(i, 'abcd'))
    expect(compactSplitIndex(short, 10)).toBe(short.length)
  })

  it('leaves a verbatim tail inside the token budget', () => {
    const messages = Array.from({ length: 12 }, (_, i) => msg(i, 'x'.repeat(400)))
    const split = compactSplitIndex(messages, 300)
    expect(split).toBeGreaterThanOrEqual(2)
    expect(split).toBeLessThan(messages.length - 1)
  })

  it('replaces the prefix with a summary message and preserves the tail', async () => {
    completeMock.mockResolvedValue('用户要一份中文摘要；已完成 A，待办 B。')
    const messages = Array.from({ length: 12 }, (_, i) => msg(i, 'y'.repeat(400)))
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    expect(next).not.toBeNull()
    expect(next?.[0]).toMatchObject({ kind: 'summary', role: 'assistant' })
    expect(next?.[0].parts[0]).toEqual({
      type: 'text',
      text: '用户要一份中文摘要；已完成 A，待办 B。',
    })
    expect(next?.slice(1)).toEqual(messages.slice(compactSplitIndex(messages, 300)))
    expect(completeMock).toHaveBeenCalledTimes(1)
    expect(completeMock.mock.calls[0][4]).toEqual({ reasoning: 'off' })
    expect(completeMock.mock.calls[0][0]).toContain('只输出摘要正文')
  })

  it('can force a short tail for manual compaction', () => {
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'abcd'))
    // A huge token budget alone would keep everything; the count cap forces a split.
    expect(compactSplitIndex(messages, 100_000, 4)).toBe(messages.length - 4)
  })

  it('does nothing when the model returns no summary', async () => {
    completeMock.mockResolvedValue('   ')
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'z'.repeat(300)))
    expect(await compactMessages(messages, cfg, 'fake-model', { keepTokens: 100 })).toBeNull()
  })
})
