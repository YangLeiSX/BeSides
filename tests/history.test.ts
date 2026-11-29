import { describe, expect, it } from 'vitest'
import {
  filterSemanticHits,
  groupHistoryHits,
  highlightParts,
  mergeHistoryHits,
  type MergedHistoryHit,
} from '../src/core/history'
import type { HistoryHit } from '../src/core/ipc'

const hit = (convId: string, msgId: string, text: string, role = 'user'): HistoryHit => ({
  convId,
  title: `会话 ${convId}`,
  msgId,
  role,
  text,
  score: 1,
  updatedAt: 1,
  archived: false,
})

describe('mergeHistoryHits', () => {
  it('ranks messages found by both indexes above single-source hits', () => {
    const keyword = [hit('a', 'a1', '部署脚本'), hit('b', 'b1', '部署部署')]
    const semantic = [hit('b', 'b1', '部署部署')]
    const merged = mergeHistoryHits(keyword, semantic)
    expect(merged[0].convId).toBe('b')
    expect(merged[0].sources).toEqual(['keyword', 'semantic'])
    expect(merged).toHaveLength(2)
  })

  it('deduplicates repeated chunks of the same message', () => {
    const semantic = [hit('a', 'a1', 'chunk one'), hit('a', 'a1', 'chunk two')]
    const merged = mergeHistoryHits([], semantic)
    expect(merged).toHaveLength(1)
    expect(merged[0].text).toBe('chunk one')
  })

  it('limits the number of hits', () => {
    const keyword = Array.from({ length: 10 }, (_, i) => hit('a', `m${i}`, `text ${i}`))
    expect(mergeHistoryHits(keyword, [], 3)).toHaveLength(3)
  })
})

describe('filterSemanticHits', () => {
  const scored = (score: number): HistoryHit => ({ ...hit('a', `m${score}`, 'x'), score })

  it('drops a weak band entirely instead of returning noise', () => {
    const hits = [scored(0.42), scored(0.35), scored(0.28)]
    expect(filterSemanticHits(hits)).toEqual([])
  })

  it('keeps a middling band when it is the best available', () => {
    const hits = [scored(0.55), scored(0.5), scored(0.47), scored(0.3)]
    expect(filterSemanticHits(hits).map((h) => h.score)).toEqual([0.55, 0.5, 0.47])
  })

  it('keeps hits close to a strong best hit', () => {
    const hits = [scored(0.78), scored(0.7), scored(0.6)]
    expect(filterSemanticHits(hits).map((h) => h.score)).toEqual([0.78, 0.7])
  })

  it('returns nothing for an empty list', () => {
    expect(filterSemanticHits([])).toEqual([])
  })
})

describe('groupHistoryHits', () => {
  it('groups by conversation and keeps the incoming order', () => {
    const merged: MergedHistoryHit[] = [
      { ...hit('a', 'a1', 'x'), score: 1, sources: ['keyword'] },
      { ...hit('b', 'b1', 'y'), score: 0.5, sources: ['semantic'] },
      { ...hit('a', 'a2', 'z'), score: 0.3, sources: ['keyword'] },
    ]
    const groups = groupHistoryHits(merged)
    expect(groups.map((g) => g.convId)).toEqual(['a', 'b'])
    expect(groups[0].items.map((i) => i.msgId)).toEqual(['a1', 'a2'])
  })

  it('drops a redundant title hit when the same conversation matched a message', () => {
    const merged: MergedHistoryHit[] = [
      { ...hit('a', '', '会话 a', 'title'), score: 1, sources: ['keyword'] },
      { ...hit('a', 'a1', '正文命中'), score: 0.5, sources: ['keyword'] },
      { ...hit('b', '', '会话 b', 'title'), score: 0.3, sources: ['keyword'] },
    ]
    const groups = groupHistoryHits(merged)
    expect(groups[0].items.map((i) => i.role)).toEqual(['user'])
    expect(groups[1].items.map((i) => i.role)).toEqual(['title'])
  })
})

describe('highlightParts', () => {
  it('marks every query term case-insensitively', () => {
    expect(highlightParts('部署 BeSides 到服务器', '部署 besides')).toEqual([
      { text: '部署', hit: true },
      { text: ' ', hit: false },
      { text: 'BeSides', hit: true },
      { text: ' 到服务器', hit: false },
    ])
  })

  it('returns the whole text when the query is empty', () => {
    expect(highlightParts('plain', '   ')).toEqual([{ text: 'plain', hit: false }])
  })

  it('escapes regex characters in the query', () => {
    expect(highlightParts('a.b (c)', '.')).toEqual([
      { text: 'a', hit: false },
      { text: '.', hit: true },
      { text: 'b (c)', hit: false },
    ])
  })
})