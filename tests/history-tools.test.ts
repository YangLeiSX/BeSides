import { describe, expect, it } from 'vitest'
import {
  formatConversation,
  formatHistoryHits,
  isHistoryTool,
  toMillis,
} from '../src/core/history-tools'
import type { MergedHistoryHit } from '../src/core/history'
import type { Message } from '../src/core/types'

const hit = (overrides: Partial<MergedHistoryHit> = {}): MergedHistoryHit => ({
  convId: 'c1',
  title: '部署记录',
  msgId: 'm1',
  role: 'user',
  text: '部署脚本在 scripts/deploy.sh',
  score: 1,
  updatedAt: 1_763_000_000,
  archived: false,
  sources: ['keyword'],
  ...overrides,
})

describe('formatHistoryHits', () => {
  it('returns compact JSON with the ids the model needs for read_conversation', () => {
    const parsed = JSON.parse(formatHistoryHits([hit(), hit({ msgId: 'm2', role: 'assistant' })]))
    expect(parsed.count).toBe(2)
    expect(parsed.results[0]).toMatchObject({
      conversationId: 'c1',
      messageId: 'm1',
      title: '部署记录',
      role: 'user',
      snippet: '部署脚本在 scripts/deploy.sh',
    })
    expect(parsed.results[0].date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(parsed.hint).toContain('read_conversation')
  })

  it('maps title hits and archived state, and respects the limit', () => {
    const hits = [
      hit({ role: 'title', msgId: '', archived: true }),
      hit({ msgId: 'm2' }),
      hit({ msgId: 'm3' }),
    ]
    const parsed = JSON.parse(formatHistoryHits(hits, 2))
    expect(parsed.results).toHaveLength(2)
    expect(parsed.results[0].role).toBe('title')
    expect(parsed.results[0].archived).toBe(true)
  })
})

const message = (id: string, role: 'user' | 'assistant', text: string): Message => ({
  id,
  role,
  parts: [{ type: 'text', text }],
  createdAt: 1,
})

describe('formatConversation', () => {
  it('keeps only user/assistant text and drops reasoning and tool parts', () => {
    const messages: Message[] = [
      message('u1', 'user', '问题'),
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 2,
        parts: [
          { type: 'reasoning', text: '内部推理' },
          { type: 'text', text: '回答' },
          { type: 'tool_result', id: 't', name: 'calc', content: '1+1=2' },
        ],
      },
      { id: 't1', role: 'tool', parts: [{ type: 'text', text: '工具输出' }], createdAt: 3 },
    ]
    const parsed = JSON.parse(formatConversation(messages, 'c1'))
    expect(parsed.totalMessages).toBe(2)
    expect(parsed.messages).toEqual([
      { id: 'u1', role: 'user', text: '问题' },
      { id: 'a1', role: 'assistant', text: '回答' },
    ])
  })

  it('caps the window around a hit instead of returning the whole conversation', () => {
    const messages = Array.from({ length: 30 }, (_, i) =>
      message(`m${i}`, i % 2 === 0 ? 'user' : 'assistant', `第 ${i} 条 ${'x'.repeat(400)}`),
    )
    const parsed = JSON.parse(formatConversation(messages, 'c1', 'm10'))
    expect(parsed.truncated).toBe(true)
    expect(parsed.messages.length).toBeLessThan(30)
    expect(parsed.messages.map((m: { id: string }) => m.id)).toContain('m10')
  })

  it('truncates a single very long message', () => {
    const parsed = JSON.parse(formatConversation([message('u1', 'user', 'x'.repeat(5000))], 'c1'))
    expect(parsed.messages[0].text.length).toBe(800)
  })
})

describe('helpers', () => {
  it('accepts both second and millisecond timestamps', () => {
    expect(toMillis(1_763_000_000)).toBe(1_763_000_000_000)
    expect(toMillis(1_763_000_000_000)).toBe(1_763_000_000_000)
    expect(toMillis(0)).toBe(0)
  })

  it('recognises only the history tool names', () => {
    expect(isHistoryTool('search_conversations')).toBe(true)
    expect(isHistoryTool('read_conversation')).toBe(true)
    expect(isHistoryTool('get_time_info')).toBe(false)
  })
})