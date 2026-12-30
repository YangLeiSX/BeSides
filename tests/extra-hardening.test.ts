import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { embedTexts } from '../src/core/kb'
import { resultText } from '../src/core/ipc'
import { sanitizeStoredMessages } from '../src/core/messages'
import { migrateSettings } from '../src/core/settings'
import { buildStartersPrompt } from '../src/core/starters'
import { formatStamp, labelUserMessages } from '../src/core/time-context'

describe('stored settings migration hardening', () => {
  it('drops malformed provider/model entries instead of throwing away every setting', () => {
    const migrated = migrateSettings({
      providers: [
        null,
        {
          id: 'good',
          name: 'Good',
          protocol: 'anthropic',
          baseUrl: 'https://api.example/v1',
          apiKey: 'k',
          models: [{ id: 'm1', model: 'claude' }, null, 'junk'],
        },
      ],
      embedding: { baseUrl: null, apiKey: 123, model: { bad: true } },
      providerTools: ['deepseek_web_search', null, 42, '  '],
    })
    expect(migrated.providers).toHaveLength(1)
    expect(migrated.providers[0].id).toBe('good')
    // Structured entries and legacy plain-string model ids both survive.
    expect(migrated.providers[0].models.map((m) => m.model)).toEqual(['claude', 'junk'])
    expect(migrated.embedding.baseUrl).toBe('')
    expect(migrated.embedding.apiKey).toBe('')
    expect(typeof migrated.embedding.model).toBe('string')
    expect(migrated.providerTools).toEqual(['deepseek_web_search'])
  })

  it('keeps structured models when only the first array element is corrupted', () => {
    const migrated = migrateSettings({
      providers: [
        {
          id: 'p',
          protocol: 'openai-chat',
          baseUrl: 'https://api.example/v1',
          models: [null, { id: 'm1', model: 'claude' }, 'legacy-model'],
        },
      ],
    })
    expect(migrated.providers[0].models.map((m) => m.model)).toEqual(['claude', 'legacy-model'])
    expect(migrated.providers[0].models[0].id).toBe('m1')
  })

  it('falls back to a valid protocol for unknown values', () => {
    const migrated = migrateSettings({
      providers: [{ id: 'p', protocol: 'bogus', baseUrl: 'https://x', models: [] }],
    })
    expect(migrated.providers[0].protocol).toBe('openai-chat')
  })
})

describe('stored transcript sanitization', () => {
  it('drops malformed messages and parts without crashing on valid ones', () => {
    const messages = sanitizeStoredMessages([
      null,
      { id: 'u1', role: 'user' },
      { id: 'u1', role: 'user', parts: 'nope' },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'text', text: 'hello' }, { type: 'text', text: 5 }, null],
        createdAt: Number.NaN,
        whispers: [{ text: 'w' }, { bad: 1 }],
      },
      { id: 'a1', role: 'assistant', parts: [{ type: 'reasoning', text: 'r' }], createdAt: 1 },
      { id: 'bad', role: 'wizard', parts: [{ type: 'text', text: 'x' }] },
    ])
    expect(messages.map((m) => m.id)).toEqual(['u2', 'a1'])
    expect(messages[0].parts).toEqual([{ type: 'text', text: 'hello' }])
    expect(messages[0].createdAt).toBe(0)
    expect(messages[0].whispers).toEqual([{ text: 'w' }])
  })
})

describe('MCP tool result extraction', () => {
  it('does not serialize base64 image blocks into the model context', () => {
    const text = resultText({
      content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(50_000) }],
    })
    expect(text).toContain('[image image/png 内容已省略]')
    expect(text).not.toContain('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
  })

  it('keeps text of standard MCP resource blocks and elides only blobs', () => {
    const text = resultText({
      content: [
        {
          type: 'resource',
          resource: { uri: 'file:///notes.md', mimeType: 'text/plain', text: '正文内容' },
        },
        {
          type: 'resource',
          resource: { uri: 'file:///bin.dat', mimeType: 'application/octet-stream', blob: 'Q'.repeat(5000) },
        },
      ],
    })
    expect(text).toContain('正文内容')
    expect(text).toContain('[resource application/octet-stream 内容已省略]')
    expect(text).not.toContain('QQQQQQQQQQQQQQQQ')
  })

  it('caps huge text results and tolerates null content items', () => {
    const huge = resultText({ content: [null, { type: 'text', text: 'x'.repeat(30_000) }] })
    expect(huge.length).toBeLessThan(21_000)
    expect(huge).toContain('已截断')
    expect(resultText({ content: [{ type: 'audio', mimeType: 'audio/wav', data: 'B'.repeat(5000) }] })).toBe(
      '[audio audio/wav 内容已省略]',
    )
  })
})

describe('timestamps from SQLite seconds', () => {
  it('formats seconds and milliseconds identically in time contexts', () => {
    const ms = new Date(2026, 11, 10, 21, 30).getTime()
    const seconds = Math.floor(ms / 1000)
    expect(formatStamp(seconds)).toBe(formatStamp(ms))
    const [labelled] = labelUserMessages([
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: seconds },
    ])
    expect((labelled.parts[0] as { text: string }).text).toContain('2026-12-10')
    expect((labelled.parts[0] as { text: string }).text).not.toContain('1970')
  })

  it('formats starter conversation freshness from Unix seconds without 1970 / 20000-day labels', () => {
    const prompt = buildStartersPrompt({
      now: Date.now(),
      memories: [],
      conversations: [
        {
          id: 'c1',
          title: '最近的会话',
          updatedAt: 1766400000, // Unix seconds ~2025-12-22
          messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: '继续做迁移' }], createdAt: 1766400000 }],
        },
      ],
      avoid: [],
    })
    expect(prompt).not.toContain('1970-')
    expect(prompt).not.toMatch(/20\d{3,} 天前/)
    expect(prompt).toContain('2025-12-22')
  })
})

describe('embedding queue priority', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('lets an interactive priority request jump ahead of queued bulk backfill', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] }
      const tag = input[0]
      order.push(tag)
      if (tag === 'bulk-1') await firstGate
      return new Response(
        JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1] })) }),
        { status: 200 },
      )
    })
    const bulk1 = embedTexts(['bulk-1'], { baseUrl: 'https://e/v1', apiKey: 'k', model: 'm' })
    // Wait until the first bulk request is actually in flight.
    await Promise.resolve()
    const bulk2 = embedTexts(['bulk-2'], { baseUrl: 'https://e/v1', apiKey: 'k', model: 'm' })
    const urgent = embedTexts(['urgent'], { baseUrl: 'https://e/v1', apiKey: 'k', model: 'm' }, { priority: true })
    await vi.waitFor(() => expect(order).toEqual(['bulk-1']))
    releaseFirst()
    await Promise.all([bulk1, bulk2, urgent])
    expect(order).toEqual(['bulk-1', 'urgent', 'bulk-2'])
  })
})
