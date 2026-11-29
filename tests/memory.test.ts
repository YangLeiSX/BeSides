import { describe, expect, it } from 'vitest'
import { buildMemoryXml, MEMORY_TYPES, type MemoryEntry } from '../src/core/memory'

const entry = (over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: 'mem_1',
  type: 'identity',
  content: '用户叫 Alice',
  source: 'extracted',
  scope: 'global',
  status: 'active',
  createdAt: 1,
  ...over,
})

describe('memory pipeline helpers', () => {
  it('groups active memories by type and omits archived', () => {
    const xml = buildMemoryXml([
      entry(),
      entry({ id: 'mem_2', type: 'workflow', content: '偏好 TDD' }),
      entry({ id: 'mem_3', status: 'archived', content: '已失效' }),
    ])
    expect(xml).toContain('<user_memory type="identity">')
    expect(xml).toContain('<user_memory type="workflow">')
    expect(xml).toContain('<item id="mem_1" v="1">用户叫 Alice</item>')
    expect(xml).not.toContain('已失效')
  })

  it('uses updatedAt as the version when present', () => {
    const xml = buildMemoryXml([entry({ updatedAt: 42 })])
    expect(xml).toContain('v="42"')
  })

  it('returns empty string without active memories', () => {
    expect(buildMemoryXml([entry({ status: 'archived' })])).toBe('')
  })

  it('covers all four memory types', () => {
    expect(MEMORY_TYPES).toEqual(['identity', 'workflow', 'voice', 'instruction'])
  })
})
