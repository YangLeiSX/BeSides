import { describe, expect, it } from 'vitest'
import {
  buildMemoryXml,
  MEMORY_RULES_ZH,
  MEMORY_TYPES,
  type MemoryEntry,
} from '../src/core/memory'
import { MEMORY_TOOL_SCHEMAS } from '../src/core/memory-tools'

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
    expect(xml).toMatch(/<item id="mem_1" v="1" date="\d{4}-\d{2}-\d{2}">用户叫 Alice<\/item>/)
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

  it('asks the model to read and apply memories, not only write them', () => {
    expect(MEMORY_RULES_ZH).toContain('每次回答前先阅读这份用户画像')
    expect(MEMORY_RULES_ZH).toContain('主动应用')
    expect(MEMORY_RULES_ZH).toContain('不要从旧记忆推断')
    expect(MEMORY_RULES_ZH).toContain('以用户当前说法为准')
    expect(MEMORY_RULES_ZH).toContain('用户主动询问记忆时，可以基于画像如实概括相关内容')
    expect(MEMORY_RULES_ZH).toContain('memory_save')
    expect(MEMORY_RULES_ZH).toContain('明确要求忘掉或删除且没有替代事实时，才调用 memory_archive')
  })

  it('memory tools look up id/v in the profile and route corrections to save', () => {
    const [save, archive] = MEMORY_TOOL_SCHEMAS
    expect(save.description).toContain('先从 <user_profile> 找到对应条目')
    expect(save.description).toContain('按新增处理')
    expect(archive.description).toContain('更正请用 memory_save 更新')
    expect(archive.description).toContain('告知用户未找到')
  })
})
