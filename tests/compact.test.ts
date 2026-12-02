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
    expect(completeMock.mock.calls[0][4]).toMatchObject({ reasoning: 'off' })
    expect(completeMock.mock.calls[0][4]).toHaveProperty('signal')
    expect(completeMock.mock.calls[0][0]).toContain('只输出摘要正文')
  })

  it('can force a short tail for manual compaction', () => {
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'abcd'))
    // A huge token budget alone would keep everything; the count cap forces a split.
    expect(compactSplitIndex(messages, 100_000, 4)).toBe(messages.length - 4)
  })

  it('compacts when the latest message alone exceeds the tail budget', () => {
    const messages = [
      msg(0, 'a'.repeat(400)),
      msg(1, 'b'.repeat(400)),
      msg(2, 'c'.repeat(400)),
      // ~1000 estimated tokens, above the 300-token tail budget.
      msg(3, 'd'.repeat(4000)),
    ]
    // Keeping the last turn is fine; refusing to summarize the prefix is not.
    expect(compactSplitIndex(messages, 300)).toBe(3)
  })

  it('manual compaction also keeps a one-message tail', () => {
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'x'.repeat(4000)))
    // Each message is ~1000 tokens; the 1200-token budget fits only the last one.
    expect(compactSplitIndex(messages, 1200, 4)).toBe(7)
  })

  it('compacts a single large first message in automatic mode', () => {
    const messages = [
      msg(0, 'a'.repeat(4000)),
      msg(1, 'b'.repeat(400)),
      msg(2, 'c'.repeat(400)),
      msg(3, 'd'.repeat(400)),
    ]
    // The recent tail fits the budget, but the large first message is worth
    // summarizing on its own.
    expect(compactSplitIndex(messages, 300)).toBe(1)
  })

  it('skips automatic compaction when the only prefix is tiny', () => {
    const messages = [
      msg(0, 'a'.repeat(40)),
      msg(1, 'b'.repeat(400)),
      msg(2, 'c'.repeat(400)),
      msg(3, 'd'.repeat(400)),
    ]
    // A summary would not save meaningfully; leave the transcript alone.
    expect(compactSplitIndex(messages, 300)).toBe(messages.length)
  })

  it('does not report nothing to compact when the latest message is large', async () => {
    completeMock.mockResolvedValue('摘要')
    const messages = [
      msg(0, 'a'.repeat(400)),
      msg(1, 'b'.repeat(400)),
      msg(2, 'c'.repeat(400)),
      msg(3, 'd'.repeat(4000)),
    ]
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    expect(next).not.toBeNull()
    expect(next?.[0]).toMatchObject({ kind: 'summary' })
    expect(next?.slice(1)).toEqual([messages[3]])
  })

  it('does nothing when the model returns no summary', async () => {
    completeMock.mockResolvedValue('   ')
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'z'.repeat(300)))
    expect(await compactMessages(messages, cfg, 'fake-model', { keepTokens: 100 })).toBeNull()
  })
})
