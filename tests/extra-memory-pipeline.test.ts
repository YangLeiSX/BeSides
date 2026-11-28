import { describe, expect, it } from 'vitest'
import { normalizeActions, parseActions, parseExtracted, parseGatekeeper } from '../src/core/memory-pipeline'

describe('memory pipeline parsers', () => {
  it('parses gatekeeper XML with tolerance', () => {
    expect(parseGatekeeper('思考中…\n<gate><user_memory>true</user_memory></gate>')).toBe(true)
    expect(parseGatekeeper('<gate><user_memory> false </user_memory></gate>')).toBe(false)
    expect(parseGatekeeper('garbage')).toBe(false)
  })

  it('extracts typed items and ignores unknown types', () => {
    const text =
      '<extracted><item type="identity">用户叫 Bob</item><item type="unknown">x</item><item type="workflow">偏好简洁</item></extracted>'
    expect(parseExtracted(text)).toEqual([
      { type: 'identity', content: '用户叫 Bob' },
      { type: 'workflow', content: '偏好简洁' },
    ])
  })

  it('parses smart-add JSON decisions', () => {
    const text = '```json\n[{"index":0,"action":"NEW"},{"index":1,"action":"MERGE","targetId":"mem_1"}]\n```'
    expect(parseActions(text)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'MERGE', targetId: 'mem_1' },
    ])
    expect(parseActions('no json')).toEqual([])
  })

  it('shifts 1-based indices and falls back to NEW when output is unusable', () => {
    expect(normalizeActions([{ index: 1, action: 'NEW' }, { index: 2, action: 'SKIP' }], 2)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'SKIP' },
    ])
    expect(normalizeActions([], 3)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'NEW' },
      { index: 2, action: 'NEW' },
    ])
    expect(normalizeActions([{ index: 9, action: 'NEW' }], 2)).toEqual([
      { index: 0, action: 'NEW' },
      { index: 1, action: 'NEW' },
    ])
  })
})
