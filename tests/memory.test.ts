import { describe, expect, it } from 'vitest'
import {
  buildMemoryRules,
  MEMORY_CONTEXT_RULES_ZH,
  MEMORY_RULES_ZH,
  MEMORY_TOOL_RULES_ZH,
} from '../src/core/memory'
import { MEMORY_TOOL_NAMES, MEMORY_TOOL_SCHEMAS } from '../src/core/memory-tools'

describe('memory ledger tools & rules', () => {
  it('exposes ledger-aligned memory tools without legacy types or expectedUpdatedAt', () => {
    expect([...MEMORY_TOOL_NAMES]).toEqual([
      'memory_save',
      'memory_expire',
      'memory_forget',
      'memory_archive',
      'memory_restore',
      'memory_timeline',
    ])
    const props = MEMORY_TOOL_SCHEMAS.map((tool) => Object.keys(tool.parameters.properties ?? {}))
    expect(
      props.every((keys) => !keys.includes('type') && !keys.includes('expectedUpdatedAt')),
    ).toBe(true)
    const [save, expire, forget, archive, restore] = MEMORY_TOOL_SCHEMAS
    expect(save.description).toContain('先从 <user_profile> 找到对应条目')
    expect(save.description).toContain('expectedVersion')
    expect(save.description).toContain('按新增处理')
    expect(expire.description).toContain('valid_to=now')
    expect(expire.parameters.required).toContain('expectedVersion')
    expect(forget.description).toContain('更正事实请用 memory_save 更新')
    expect(forget.parameters.required).toContain('expectedVersion')
    expect(archive.description).toContain('软归档')
    expect(archive.parameters.required).toContain('expectedVersion')
    expect(restore.description).toContain('历史与归档')
    expect(restore.parameters.required).toContain('expectedVersion')
  })

  it('documents candidate/conflict/expire/forget semantics in the prompt rules', () => {
    expect(MEMORY_RULES_ZH).toContain('每次回答前先阅读这份用户画像')
    expect(MEMORY_RULES_ZH).toContain('主动应用')
    expect(MEMORY_RULES_ZH).toContain('不要从旧记忆推断')
    expect(MEMORY_RULES_ZH).toContain('以用户当前说法为准')
    expect(MEMORY_RULES_ZH).toContain('用户主动询问记忆时，可以基于画像如实概括相关内容')
    expect(MEMORY_RULES_ZH).toContain('<memory_conflicts>')
    expect(MEMORY_RULES_ZH).toContain('不要当作事实')
    expect(MEMORY_RULES_ZH).toContain('未确认候选')
    expect(MEMORY_RULES_ZH).toContain('memory_save')
    expect(MEMORY_RULES_ZH).toContain('expectedVersion')
    expect(MEMORY_RULES_ZH).toContain('memory_expire')
    expect(MEMORY_RULES_ZH).toContain('memory_forget')
    expect(MEMORY_RULES_ZH).toContain('memory_archive')
    expect(MEMORY_RULES_ZH).toContain('memory_restore')
    expect(MEMORY_RULES_ZH).toContain('历史与归档')
    expect(MEMORY_RULES_ZH).toContain('不要重复提交旧操作')
  })

  it('keeps conflict comprehension rules even when memory tools are disabled', () => {
    const rules = buildMemoryRules(false)
    expect(rules).toBe(MEMORY_CONTEXT_RULES_ZH)
    expect(rules).toContain('<memory_conflicts>')
    expect(rules).not.toContain(MEMORY_TOOL_RULES_ZH)
    expect(rules).not.toContain('memory_save')
    expect(buildMemoryRules(true)).toBe(MEMORY_RULES_ZH)
  })
})
