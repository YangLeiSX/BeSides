import { describe, expect, it } from 'vitest'
import { buildMemoryXml, type MemoryEntry } from '../src/core/memory'

const entry = (over: Partial<MemoryEntry>): MemoryEntry => ({
  id: 'm',
  type: 'identity',
  content: 'content',
  source: 'manual',
  scope: 'global',
  status: 'active',
  createdAt: 0,
  ...over,
})

describe('buildMemoryXml all four types with mixed status', () => {
  it('groups active entries in fixed type order and omits archived ones', () => {
    const xml = buildMemoryXml([
      entry({ id: '1', type: 'instruction', content: 'always reply in Chinese' }),
      entry({ id: '2', type: 'voice', content: 'concise tone', status: 'archived' }),
      entry({ id: '3', type: 'workflow', content: 'prefers TDD' }),
      entry({ id: '4', type: 'identity', content: 'name is Alice' }),
      entry({ id: '5', type: 'voice', content: 'uses bullets' }),
      entry({ id: '6', type: 'instruction', content: 'old rule', status: 'archived' }),
      entry({ id: '7', type: 'identity', content: 'archived identity', status: 'archived' }),
    ])
    expect(xml).toBe(
      [
        '<user_profile>',
        '<user_memory type="identity">',
        '<item id="4" v="0">name is Alice</item>',
        '</user_memory>',
        '<user_memory type="workflow">',
        '<item id="3" v="0">prefers TDD</item>',
        '</user_memory>',
        '<user_memory type="voice">',
        '<item id="5" v="0">uses bullets</item>',
        '</user_memory>',
        '<user_memory type="instruction">',
        '<item id="1" v="0">always reply in Chinese</item>',
        '</user_memory>',
        '</user_profile>',
      ].join('\n'),
    )
    expect(xml).not.toContain('concise tone')
    expect(xml).not.toContain('old rule')
    expect(xml).not.toContain('archived identity')
  })

  it('preserves insertion order within a type and skips archived entries between actives', () => {
    const xml = buildMemoryXml([
      entry({ id: 'a', type: 'workflow', content: 'first' }),
      entry({ id: 'b', type: 'workflow', content: 'removed', status: 'archived' }),
      entry({ id: 'c', type: 'workflow', content: 'second' }),
    ])
    expect(xml).toBe(
      [
        '<user_profile>',
        '<user_memory type="workflow">',
        '<item id="a" v="0">first</item>',
        '<item id="c" v="0">second</item>',
        '</user_memory>',
        '</user_profile>',
      ].join('\n'),
    )
  })

  it('adds the last-update date to each item when a version time is known', () => {
    const day = new Date(2026, 11, 10, 21, 30).getTime()
    const xml = buildMemoryXml([entry({ id: 'd', type: 'identity', content: 'dated', updatedAt: day })])
    expect(xml).toContain(`<item id="d" v="${day}" date="2026-12-10">dated</item>`)
  })

  it('formats legacy second-based timestamps as their real date', () => {
    const millis = Date.UTC(2026, 11, 10, 12, 0)
    const seconds = Math.floor(millis / 1000)
    const xml = buildMemoryXml([
      entry({ id: 'legacy', type: 'identity', content: 'legacy date', updatedAt: seconds }),
    ])
    expect(xml).toContain(`<item id="legacy" v="${seconds}" date="2026-12-10">legacy date</item>`)
  })

  it('returns empty when every entry is archived', () => {
    expect(buildMemoryXml([entry({ status: 'archived' }), entry({ status: 'archived' })])).toBe('')
  })
})
