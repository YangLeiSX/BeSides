import { beforeEach, describe, expect, it, vi } from 'vitest'

const { completeMock } = vi.hoisted(() => ({ completeMock: vi.fn() }))
vi.mock('../src/core/providers/complete', () => ({ complete: completeMock }))

import {
  cancelCompactionTask,
  compactMessages,
  compactSplitIndex,
  createCompactionTask,
} from '../src/core/compact'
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
  beforeEach(() => {
    completeMock.mockReset()
  })

  it('keeps short transcripts untouched', () => {
    const short = [0, 1, 2].map((i) => msg(i, 'abcd'))
    expect(compactSplitIndex(short, 10)).toBe(short.length)
  })

  it('compacts a two-message transcript when the old user turn is large', async () => {
    completeMock.mockResolvedValue('保留了首条长消息的关键信息。')
    const messages = [msg(0, 'a'.repeat(20_000)), msg(1, '简短回答')]

    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 4000 })

    expect(next).not.toBeNull()
    expect(next).toHaveLength(2)
    expect(next?.[1]).toEqual(messages[1])
  })

  it('allows manual compaction of a two-message transcript with a large prefix', () => {
    const messages = [msg(0, 'a'.repeat(20_000)), msg(1, '简短回答')]
    expect(compactSplitIndex(messages, 1200, 4)).toBe(1)
  })

  it('leaves a verbatim tail inside the token budget', () => {
    const messages = Array.from({ length: 12 }, (_, i) => msg(i, 'x'.repeat(400)))
    const split = compactSplitIndex(messages, 300)
    expect(split).toBeGreaterThanOrEqual(2)
    expect(split).toBeLessThan(messages.length - 1)
  })

  it('never leaves a tool result at the start of the verbatim tail', () => {
    const messages: Message[] = [
      msg(0, 'x'.repeat(400)),
      {
        id: 'tool-call',
        role: 'assistant',
        parts: [
          {
            type: 'tool_call',
            id: 'call-1',
            name: 'search',
            args: { query: 'q'.repeat(400) },
          },
        ],
        createdAt: 1,
      },
      {
        id: 'tool-result',
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            id: 'call-1',
            name: 'search',
            content: 'ok',
          },
        ],
        createdAt: 2,
      },
      msg(3, 'y'.repeat(260)),
      msg(4, 'z'.repeat(260)),
    ]

    const split = compactSplitIndex(messages, 200)

    expect(split === messages.length || messages[split].role !== 'tool').toBe(true)
  })

  it('replaces the prefix with a summary message and preserves the tail', async () => {
    completeMock.mockResolvedValue('用户要一份中文摘要；已完成 A，待办 B。')
    const messages = Array.from({ length: 12 }, (_, i) => msg(i, 'y'.repeat(400)))
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    expect(next).not.toBeNull()
    expect(next?.[0]).toMatchObject({ kind: 'summary', role: 'assistant' })
    const tail = messages.slice(compactSplitIndex(messages, 300))
    expect(tail.length).toBeGreaterThan(0)
    expect(next?.[0].parts[0]).toEqual({
      type: 'text',
      text: expect.stringMatching(/^以下为 .+ 的对话摘要：\n用户要一份中文摘要；已完成 A，待办 B。$/),
    })
    expect(next?.slice(1)).toEqual(tail)
    expect(completeMock).toHaveBeenCalledTimes(1)
    expect(completeMock.mock.calls[0][4]).toMatchObject({ reasoning: 'off' })
    expect(completeMock.mock.calls[0][4]).toHaveProperty('signal')
    expect(completeMock.mock.calls[0][0]).toContain('只输出摘要正文')
  })

  it('states the covered date range from stored timestamps, not from the model', async () => {
    completeMock.mockResolvedValue('摘要正文')
    const day = (d: number) => new Date(2026, 11, d, 10, 0).getTime()
    const messages = Array.from({ length: 12 }, (_, i) => ({
      ...msg(i, 'y'.repeat(400)),
      createdAt: day(1 + i),
    }))
    const split = compactSplitIndex(messages, 300)
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    const first = next?.[0].parts[0] as { text: string }
    expect(first.text.startsWith(`以下为 2026-12-01 至 2026-12-${String(split).padStart(2, '0')} 的对话摘要：`)).toBe(true)
    expect(next?.[0].createdAt).toBe(day(split))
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

  it('never drops prefix messages that did not fit the 30k summarizer budget', async () => {
    let captured = ''
    completeMock.mockImplementation(async (prompt: string) => {
      captured = prompt
      return '摘要'
    })
    // Each message line is capped at ~1500 chars, so the 30k budget only fits
    // about 19 messages of this 40-message prefix. The summary must cover the
    // oldest contiguous prefix that actually fit; everything after it stays
    // verbatim in the tail (no dropped and no duplicated messages).
    const messages = Array.from({ length: 40 }, (_, i) =>
      msg(i, `${String(i).padStart(2, '0')}:${String.fromCharCode(65 + (i % 26)).repeat(6000)}`),
    )
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    expect(next).not.toBeNull()
    const tail = next!.slice(1)
    const tailIds = new Set(tail.map((m) => m.id))
    const removed = messages.filter((m) => !tailIds.has(m.id))
    expect(removed.length).toBeGreaterThan(0)
    expect(removed.length).toBeLessThan(messages.length - 1)
    expect(tail.length).toBeGreaterThan(1)
    for (const m of removed) {
      const text = (m.parts[0] as { text: string }).text
      expect(captured).toContain(text.slice(0, 1500))
    }
    for (const m of tail) {
      const text = (m.parts[0] as { text: string }).text
      expect(captured).not.toContain(text.slice(0, 1500))
    }
    // Removed messages are the oldest contiguous prefix; the tail is the
    // unchanged suffix (kept verbatim, in order, exactly once).
    const tailOriginalIndexes = tail.map((m) => messages.findIndex((x) => x.id === m.id))
    expect(tailOriginalIndexes).toEqual(
      Array.from({ length: tail.length }, (_, i) => removed.length + i),
    )
    expect(next![0]).toMatchObject({ kind: 'summary', role: 'assistant' })
  })

  it('never cuts between an assistant tool_call and its tool result at the 30k budget boundary', async () => {
    completeMock.mockResolvedValue('摘要')
    // 18 lines of 1503 chars = 27071 incl. newlines; adding the assistant
    // tool_call row (19th line) reaches 28575; the following tool_result row
    // would exceed 30000, so the naive budget boundary lands on `role: 'tool'`.
    const long = 'x'.repeat(1500)
    const messages: Message[] = []
    for (let i = 0; i < 18; i += 1) {
      messages.push({
        id: `m${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        parts: [{ type: 'text', text: long }],
        createdAt: 0,
      })
    }
    messages.push({
      id: 'call',
      role: 'assistant',
      parts: [
        { type: 'text', text: long },
        { type: 'tool_call', id: 't1', name: 'search', args: { q: 'x' } },
      ],
      createdAt: 0,
    })
    messages.push({
      id: 'result',
      role: 'tool',
      parts: [{ type: 'tool_result', id: 't1', name: 'search', content: long }],
      createdAt: 0,
    })
    messages.push({
      id: 'last',
      role: 'user',
      parts: [{ type: 'text', text: '继续' }],
      createdAt: 0,
    })
    const next = await compactMessages(messages, cfg, 'fake-model', { keepTokens: 300 })
    expect(next).not.toBeNull()
    expect(next![0]).toMatchObject({ kind: 'summary', role: 'assistant' })
    // The boundary moved back to the assistant tool_call row: both it and its
    // tool result stay verbatim in the tail, and neither is in the prompt.
    expect(next!.slice(1).map((m) => m.id)).toEqual(['call', 'result', 'last'])
    expect(next![1].role).not.toBe('tool')
    const prompt = completeMock.mock.calls[0][0] as string
    // Only the 18 older messages are summarized; the rolled-back call row and
    // the tool result are neither in the prompt nor duplicated in the summary.
    expect(prompt.split('\n').filter((line) => /^(用户|助手)：/.test(line))).toHaveLength(18)
    expect(prompt).not.toContain('调用工具 search')
    expect(prompt).not.toContain('工具结果 search')
  })

  it('passes its timeout to complete and surfaces a completion timeout as compaction timeout', async () => {
    completeMock.mockRejectedValue(new Error('后台补全超时（1 秒）：compact'))
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'z'.repeat(300)))
    await expect(
      compactMessages(messages, cfg, 'fake-model', { keepTokens: 100, timeoutMs: 7_500 }),
    ).rejects.toThrow('压缩超时（8 秒）')
    expect(completeMock.mock.calls[0][4]).toMatchObject({ timeoutMs: 7_500 })
  })

  it('rejects with the caller abort reason, not the timeout message', async () => {
    completeMock.mockImplementation(
      (_prompt: string, _cfg: unknown, _model: string, _max: number, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted by caller')))
        }),
    )
    const caller = new AbortController()
    const messages = Array.from({ length: 12 }, (_, i) => msg(i, 'y'.repeat(400)))
    const pending = compactMessages(messages, cfg, 'fake-model', {
      keepTokens: 300,
      signal: caller.signal,
    })
    caller.abort()
    await expect(pending).rejects.toThrow('aborted by caller')
  })

  it('waits for a cancelled compaction task to settle before destructive actions continue', async () => {
    const task = createCompactionTask()
    let settled = false
    const waiting = cancelCompactionTask(task).then(() => {
      settled = true
    })

    expect(task.controller.signal.aborted).toBe(true)
    expect(settled).toBe(false)
    task.finish()
    await waiting
    expect(settled).toBe(true)
  })

  it('does nothing when the model returns no summary', async () => {
    completeMock.mockResolvedValue('   ')
    const messages = Array.from({ length: 8 }, (_, i) => msg(i, 'z'.repeat(300)))
    expect(await compactMessages(messages, cfg, 'fake-model', { keepTokens: 100 })).toBeNull()
  })
})
