import { describe, expect, it } from 'vitest'
import {
  normalizeActions,
  parseActions,
  parseEventItems,
  parseGatekeeper,
} from '../src/core/memory-pipeline'

describe('memory pipeline parsers', () => {
  it('parses gatekeeper XML with tolerance', () => {
    expect(parseGatekeeper('思考中…\n<gate><user_memory>true</user_memory></gate>')).toBe(true)
    expect(parseGatekeeper('<gate><user_memory> false </user_memory></gate>')).toBe(false)
    expect(parseGatekeeper('garbage')).toBe(false)
  })

  it('parses event-layer JSON and drops unusable or untraceable events', () => {
    const allowed = new Set(['u1', 'u2'])
    const text = JSON.stringify({
      events: [
        { content: '用户提到更换了工作', evidence: ['u1'] },
        { content: '用户说昨晚只睡了 4 小时', evidence: ['u2', 'missing'] },
        { content: '  ', evidence: ['u1'] },
        { content: '助手总结了内容', evidence: [] },
        { content: '用户提到更换了工作', evidence: ['u1'] },
      ],
    })
    expect(parseEventItems(text, allowed)).toEqual([
      { content: '用户提到更换了工作', evidence: ['u1'] },
      { content: '用户说昨晚只睡了 4 小时', evidence: ['u2'] },
    ])
    expect(parseEventItems('not json', allowed)).toEqual([])
    expect(parseEventItems('{"events":[]}', allowed)).toEqual([])
  })

  it('parses smart-add JSON decisions', () => {
    const text =
      '```json\n[{"index":0,"action":"NEW"},{"index":1,"action":"SUPPORT","targetId":"mem_1"}]\n```'
    expect(parseActions(text)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'SUPPORT', targetId: 'mem_1' },
    ])
    expect(parseActions('no json')).toEqual([])
  })

  it('shifts 1-based indices and fails closed on unusable output', () => {
    expect(normalizeActions([{ index: 1, action: 'NEW' }, { index: 2, action: 'SKIP' }], 2)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'SKIP' },
    ])
    expect(normalizeActions([], 3)).toEqual([])
    expect(normalizeActions([{ index: 9, action: 'NEW' }], 2)).toEqual([])
  })
})
