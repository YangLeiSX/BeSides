import { describe, expect, it, vi } from 'vitest'

const { completeMock } = vi.hoisted(() => ({ completeMock: vi.fn() }))
vi.mock('../src/core/providers/complete', () => ({ complete: completeMock }))

import {
  applyGeneratedStarters,
  buildStartersPrompt,
  cleanSuggestion,
  consumeStarter,
  DEFAULT_SUGGESTIONS,
  displayStarters,
  emptyStarterState,
  generateStarterCandidates,
  loadStarters,
  needsStarterGeneration,
  parseStarterCandidates,
  saveStarters,
  starterFingerprint,
  starterRetryDelay,
  STARTERS_KEY,
  STARTERS_IDLE_MS,
  STARTERS_RETRY_MS,
  STARTERS_TTL_MS,
  type StarterState,
  type StarterStorage,
} from '../src/core/starters'
import type { ProviderConfig } from '../src/core/providers/types'
import type { Message } from '../src/core/types'

function memoryStorage(): StarterStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
  }
}

function message(role: Message['role'], text: string, id = text): Message {
  return { id, role, parts: [{ type: 'text', text }], createdAt: 1 }
}

function seededState(
  queue: string[],
  consumed: string[] = [],
  replenish = false,
): StarterState {
  return {
    version: 1,
    fingerprint: 'fp',
    generatedAt: 1000,
    queue: queue.map((text, index) => ({ id: `q${index}`, text, createdAt: 1000 })),
    consumed,
    replenish,
  }
}

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'http://x/v1',
  apiKey: 'k',
}

describe('starter persistence', () => {
  it('round-trips through storage and tolerates corrupt data', () => {
    const storage = memoryStorage()
    const state = seededState(['周末爬山路线推荐'], ['已经问过的话题'])
    saveStarters(state, storage)
    expect(storage.data.has(STARTERS_KEY)).toBe(true)
    expect(loadStarters(storage)).toEqual(state)

    storage.data.set(STARTERS_KEY, '{bad json')
    expect(loadStarters(storage)).toEqual(emptyStarterState())
  })

  it('normalizes legacy string items and drops invalid entries', () => {
    const storage = memoryStorage()
    storage.data.set(
      STARTERS_KEY,
      JSON.stringify({
        queue: ['第一条有效建议', '', 42, { text: '第二条有效建议', id: 'x' }],
        consumed: ['旧话题', 7],
        generatedAt: 'nope',
      }),
    )
    const loaded = loadStarters(storage, 5000)
    expect(loaded.queue.map((item) => item.text)).toEqual(['第一条有效建议', '第二条有效建议'])
    expect(loaded.queue[1].id).toBe('x')
    expect(loaded.queue[1].createdAt).toBe(5000)
    expect(loaded.consumed).toEqual(['旧话题'])
    expect(loaded.fingerprint).toBe('')
    expect(loaded.generatedAt).toBe(0)
    expect(loaded.replenish).toBe(false)
  })
})

describe('starter parsing and cleaning', () => {
  it('strips list markers, labels, quotes and trailing punctuation', () => {
    expect(cleanSuggestion('1. “继续优化知识库索引”。')).toBe('继续优化知识库索引')
    expect(cleanSuggestion('建议：聊聊下周计划！')).toBe('聊聊下周计划')
    expect(cleanSuggestion('topic: 部署脚本排查')).toBe('部署脚本排查')
  })

  it('parses fenced JSON, dedupes and drops short entries', () => {
    const raw =
      '```json\n["继续优化知识库索引", "继续优化知识库索引。", "太短", "", "  看看部署脚本失败的原因 "]\n```'
    expect(parseStarterCandidates(raw)).toEqual(['继续优化知识库索引', '看看部署脚本失败的原因'])
  })

  it('falls back to one suggestion per line for non-JSON output', () => {
    const raw = '- 梳理一下记忆管道的失败重试\n- 1. 对比两个嵌入模型的效果'
    expect(parseStarterCandidates(raw)).toEqual([
      '梳理一下记忆管道的失败重试',
      '对比两个嵌入模型的效果',
    ])
  })

  it('filters defaults, consumed items, duplicates and caps the batch', () => {
    const candidates = [
      ...DEFAULT_SUGGESTIONS,
      '已经用过的话题',
      '新的候选一',
      '新的候选一。',
      '新的候选二',
      '新的候选三',
      '新的候选四',
      '新的候选五',
      '新的候选六',
      '新的候选七',
    ]
    const state = seededState([], ['已经用过的话题'])
    const next = applyGeneratedStarters(state, candidates, {
      fingerprint: 'new-fp',
      now: 2000,
      makeId: (i) => `id-${i}`,
    })
    expect(next?.queue.map((item) => item.text)).toEqual([
      '新的候选一',
      '新的候选二',
      '新的候选三',
      '新的候选四',
      '新的候选五',
      '新的候选六',
    ])
    expect(next?.queue[0].id).toBe('id-0')
    expect(next?.fingerprint).toBe('new-fp')
    expect(next?.generatedAt).toBe(2000)
    expect(next?.consumed).toEqual(['已经用过的话题'])
  })

  it('returns null when no usable candidate remains', () => {
    const state = seededState([])
    expect(
      applyGeneratedStarters(state, [...DEFAULT_SUGGESTIONS, '短'], {
        fingerprint: 'fp2',
        now: 2000,
      }),
    ).toBeNull()
  })
})

describe('starter queue lifecycle', () => {
  it('shows three items, surfaces the next after consuming, and pads with defaults', () => {
    const state = seededState(['候选一', '候选二', '候选三', '候选四'])
    expect(displayStarters(state)).toEqual(['候选一', '候选二', '候选三'])

    const after = consumeStarter(state, '候选一')
    expect(after.queue.map((item) => item.text)).toEqual(['候选二', '候选三', '候选四'])
    expect(after.consumed).toEqual(['候选一'])
    expect(displayStarters(after)).toEqual(['候选二', '候选三', '候选四'])

    expect(after.replenish).toBe(false)
    const short = consumeStarter(consumeStarter(after, '候选二'), '候选三')
    expect(short.replenish).toBe(true)
    expect(displayStarters(short)).toEqual(['候选四', ...DEFAULT_SUGGESTIONS.slice(0, 2)])
    expect(consumeStarter(short, '不存在的候选')).toBe(short)

    const afterDefault = consumeStarter(short, DEFAULT_SUGGESTIONS[0])
    expect(afterDefault.consumed).toContain(DEFAULT_SUGGESTIONS[0])
    expect(displayStarters(afterDefault)).toEqual([
      '候选四',
      DEFAULT_SUGGESTIONS[1],
      DEFAULT_SUGGESTIONS[2],
    ])
    expect(consumeStarter(emptyStarterState(), DEFAULT_SUGGESTIONS[1]).consumed).toEqual([
      DEFAULT_SUGGESTIONS[1],
    ])
  })

  it('falls back to the static defaults when disabled', () => {
    expect(displayStarters(seededState(['候选一']), false)).toEqual([...DEFAULT_SUGGESTIONS])
  })

  it('regenerates on context change, TTL expiry, or after the user replenishes a short queue', () => {
    const now = 10_000_000
    const state: StarterState = { ...seededState(['a', 'b', 'c']), generatedAt: now, fingerprint: 'fp' }
    expect(needsStarterGeneration(state, 'fp', now + 1000)).toBe(false)
    expect(needsStarterGeneration(state, 'other', now + 1000)).toBe(true)
    expect(needsStarterGeneration(state, 'fp', now + STARTERS_TTL_MS)).toBe(true)
    expect(needsStarterGeneration({ ...state, replenish: true }, 'fp', now)).toBe(true)
    expect(needsStarterGeneration(emptyStarterState(), '', now)).toBe(false)
  })

  it('accepts a short model batch once instead of retrying every idle interval', () => {
    const now = 10_000_000
    const batch = applyGeneratedStarters(
      seededState([], [], true),
      ['周末爬山路线', '整理部署脚本'],
      { fingerprint: 'fp', now },
    )
    expect(batch?.queue.map((item) => item.text)).toEqual(['周末爬山路线', '整理部署脚本'])
    expect(batch?.replenish).toBe(false)
    expect(needsStarterGeneration(batch!, 'fp', now + 1000)).toBe(false)
    // Consuming from the short batch marks it for a single replenishment.
    const consumed = consumeStarter(batch!, '周末爬山路线')
    expect(consumed.replenish).toBe(true)
    expect(needsStarterGeneration(consumed, 'fp', now + 1000)).toBe(true)
    // Once that replenishment returns another short batch, the loop stops again.
    const refilled = applyGeneratedStarters(consumed, ['对比嵌入模型'], {
      fingerprint: 'fp',
      now: now + 61_000,
    })
    expect(refilled?.replenish).toBe(false)
    expect(needsStarterGeneration(refilled!, 'fp', now + 62_000)).toBe(false)
  })

  it('backs off after failure but retries sooner when the context changes', () => {
    const failure = { fingerprint: 'same-context', at: 1000 }
    expect(starterRetryDelay(failure, 'same-context', 2000)).toBe(
      STARTERS_RETRY_MS - 1000,
    )
    expect(starterRetryDelay(failure, 'same-context', 1000 + STARTERS_RETRY_MS)).toBeNull()
    expect(starterRetryDelay(failure, 'new-context', 2000)).toBeNull()
    expect(starterRetryDelay(failure, 'same-context', 1000 + STARTERS_RETRY_MS - 100)).toBe(
      STARTERS_IDLE_MS,
    )
  })

  it('fingerprints recent conversations and active memories', () => {
    const base = starterFingerprint([{ id: 'c1', updatedAt: 10 }], [])
    expect(starterFingerprint([{ id: 'c1', updatedAt: 11 }], [])).not.toBe(base)
    expect(starterFingerprint([{ id: 'c1', updatedAt: 10 }], [{ id: 'm1', status: 'active', updatedAt: 5 }])).not.toBe(base)
    expect(starterFingerprint([{ id: 'c1', updatedAt: 10 }], [{ id: 'm1', status: 'archived', updatedAt: 5 }])).toBe(base)
    // Only the recent window matters; an older conversation change is ignored.
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, updatedAt: 100 - i }))
    const before = starterFingerprint(many, [])
    expect(starterFingerprint([...many, { id: 'old', updatedAt: 1 }], [])).toBe(before)
  })
})

describe('starter prompt', () => {
  it('includes memories, recent messages within the window and avoided suggestions', () => {
    const tricky = "保留 $& $' $$ $` {{avoid}} 字面量"
    const messages: Message[] = [
      message('user', '最早一条不应出现', 'm0'),
      message('assistant', '回复0', 'm1'),
      message('user', '第二条', 'm2'),
      message('assistant', '回复2', 'm3'),
      message('user', '最近在排查部署脚本', 'm4'),
      message('assistant', '先看日志里的超时', 'm5'),
      message('assistant', tricky, 'tricky'),
      { id: 'tool', role: 'tool', parts: [{ type: 'text', text: '工具输出不应出现' }], createdAt: 1 },
    ]
    const prompt = buildStartersPrompt({
      now: Date.UTC(2026, 11, 16, 10, 0),
      memories: [
        { id: 'm1', type: 'preference', content: '偏好简洁的中文回答', status: 'active', updatedAt: 5 },
        { id: 'm2', type: 'identity', content: '归档记忆不应出现', status: 'archived', updatedAt: 6 },
      ],
      conversations: [
        { id: 'c1', title: '部署排查', updatedAt: 1000, messages },
      ],
      avoid: ['已经用过的话题'],
    })
    expect(prompt).toContain('偏好简洁的中文回答')
    expect(prompt).not.toContain('归档记忆不应出现')
    expect(prompt).toContain('部署排查')
    expect(prompt).toContain('最近在排查部署脚本')
    expect(prompt).not.toContain('最早一条不应出现')
    expect(prompt).not.toContain('工具输出不应出现')
    expect(prompt).toContain('已经用过的话题')
    expect(prompt).toContain('JSON 字符串数组')
    // Dollar sequences and placeholder-like text from conversation content are
    // inserted literally, not interpreted as String.replace patterns.
    expect(prompt).toContain(tricky)
    expect(prompt).not.toContain('{{context}}')
  })

  it('uses the utility config, no reasoning, and a dedicated label/token cap', async () => {
    completeMock.mockReset()
    completeMock.mockResolvedValue('["继续排查部署脚本", "对比两个嵌入模型"]')
    const candidates = await generateStarterCandidates(
      { now: 1000, memories: [], conversations: [], avoid: [] },
      cfg,
      'small',
      {},
    )
    expect(candidates).toEqual(['继续排查部署脚本', '对比两个嵌入模型'])
    const [prompt, config, model, maxTokens, options] = completeMock.mock.calls[0]
    expect(prompt).toContain('开场白策划')
    expect(config).toBe(cfg)
    expect(model).toBe('small')
    expect(maxTokens).toBe(512)
    expect(options).toMatchObject({ reasoning: 'off', label: 'starters' })
  })

  it('forwards the abort signal', async () => {
    completeMock.mockReset()
    completeMock.mockResolvedValue('[]')
    const controller = new AbortController()
    await generateStarterCandidates(
      { now: 1000, memories: [], conversations: [], avoid: [] },
      cfg,
      'small',
      { signal: controller.signal },
    )
    expect(completeMock.mock.calls[0][4].signal).toBe(controller.signal)
  })
})
