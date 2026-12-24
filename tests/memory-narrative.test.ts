import { describe, expect, it } from 'vitest'
import {
  buildRecallNarrativePrompt,
  buildRecallTimeline,
  formatRecallTimeline,
} from '../src/core/memory-narrative'
import type { LedgerContextView } from '../src/core/ipc'

const view: LedgerContextView = {
  as_of: '2026-12-20T00:00:00.000Z',
  items: [],
  conflicts: [],
  evidence: [
    {
      message_id: 'm1',
      conversation_id: 'c1',
      turn_id: 't1',
      role: 'user',
      content: '我改用 TypeScript 了',
      created_at: '2026-12-22T10:00:00.000Z',
    },
  ],
  events: [
    {
      event_id: 'e1',
      content: '用户提到改用 TypeScript',
      scope: { kind: 'global' },
      occurred_at: null,
      created_at: '2026-12-22T10:00:05.000Z',
      evidence_ids: ['m1'],
      evidence: [],
    },
  ],
  changes: [
    {
      memory_id: 'v1',
      from_version: 1,
      to_version: 2,
      from_content: '用户偏好 JavaScript',
      to_content: '用户偏好 TypeScript',
      effective_at: '2026-12-22T10:01:00.000Z',
      reason: 'explicit user correction',
      source_ids: ['m1'],
      event_ids: ['e1'],
    },
  ],
}

describe('memory recall timeline', () => {
  it('builds a faithful structured timeline with quotes, events and reason', () => {
    const items = buildRecallTimeline(view)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      memoryId: 'v1',
      fromVersion: 1,
      toVersion: 2,
      reason: 'explicit user correction',
      events: ['用户提到改用 TypeScript'],
      quotes: [{ role: 'user', content: '我改用 TypeScript 了' }],
    })
    const text = formatRecallTimeline(items)
    expect(text).toContain('旧观点：用户偏好 JavaScript')
    expect(text).toContain('新观点：用户偏好 TypeScript')
    expect(text).toContain('相关事件：用户提到改用 TypeScript')
    expect(text).toContain('原文（user）：我改用 TypeScript 了')
  })

  it('degrades to an empty timeline when there are no changes', () => {
    expect(buildRecallTimeline({ ...view, changes: [] })).toEqual([])
    expect(formatRecallTimeline([])).toBe('')
  })

  it('caps quotes and total timeline length for model-facing output', () => {
    const longQuote = '长'.repeat(1000)
    const capped = buildRecallTimeline({
      ...view,
      evidence: [
        {
          message_id: 'm1',
          conversation_id: 'c1',
          turn_id: 't1',
          role: 'user',
          content: longQuote,
          created_at: '2026-12-22T10:00:00.000Z',
        },
      ],
    })
    const text = formatRecallTimeline(capped)
    expect(text).toContain(`原文（user）：${'长'.repeat(240)}…`)
    expect(text.length).toBeLessThanOrEqual(6001)
    const many = Array.from({ length: 40 }, (_, index) => ({
      ...capped[0],
      memoryId: `v${index}`,
    }))
    expect(formatRecallTimeline(many).length).toBeLessThanOrEqual(6001)
  })

  it('fills the narrative prompt in one pass and keeps strict grounding rules', () => {
    const prompt = buildRecallNarrativePrompt('TIME {{timeline}}')
    expect(prompt).toContain('TIME {{timeline}}')
    expect(prompt).toContain('禁止补充时间线之外的原因')
    expect(prompt).toContain('记录中没有说明原因')
  })
})
