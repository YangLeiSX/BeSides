import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/providers/complete', () => ({ complete: vi.fn() }))

import { complete } from '../src/core/providers/complete'
import {
  fillPrompt,
  isMemoryContentAllowed,
  latestTurn,
  normalizeActions,
  runMemoryPipeline,
  type MemoryStore,
} from '../src/core/memory-pipeline'
import type { ProviderConfig } from '../src/core/providers/types'
import type { Message } from '../src/core/types'

const mockedComplete = vi.mocked(complete)
const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'https://x/v1',
  apiKey: 'k',
}
const messages: Message[] = [
  { id: 'u', role: 'user', parts: [{ type: 'text', text: '我叫 Bob' }], createdAt: 0 },
]

const defaultEvents = JSON.stringify({
  events: [{ content: '用户叫 Bob', evidence: ['u'] }],
})

function script(actions: string, eventsJson = defaultEvents) {
  mockedComplete
    .mockResolvedValueOnce('<gate><user_memory>true</user_memory></gate>')
    .mockResolvedValueOnce(eventsJson)
    .mockResolvedValueOnce(actions)
}

function store(existing: Array<Record<string, unknown>> = [], withEvents = true) {
  const proposals: Array<Record<string, unknown>> = []
  const events: Array<Record<string, unknown>> = []
  const api: MemoryStore = {
    listActiveMemories: async () => existing,
    proposeMemory: async (input) => {
      proposals.push(input)
      const kind = input.relations?.[0]?.kind
      return { outcome: kind === 'supports' ? 'reinforced' : 'created' }
    },
    ...(withEvents
      ? {
          proposeEvent: async (input: { content: string; evidence_ids: string[] }) => {
            events.push(input)
            return { outcome: 'created', event_id: `ev-${events.length}` }
          },
        }
      : {}),
  }
  return { proposals, events, api }
}

const target = {
  memory_id: 't1',
  content: 'old',
  status: 'active',
  updated_at: '2026-01-01T00:00:00.000Z',
}

describe('memory Smart Add actions mapped to ledger proposals', () => {
  beforeEach(() => mockedComplete.mockReset())

  it('reinforces the target for SUPPORT instead of overwriting it silently', async () => {
    const s = store([target])
    script('[{"index":0,"action":"SUPPORT","target":0,"content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.proposals).toEqual([
      {
        content: '用户叫 Bob',
        evidence_ids: ['u'],
        relations: [{ target_memory_id: 't1', kind: 'supports' }],
        event_ids: ['ev-1'],
      },
    ])
  })

  it('fails closed when the target index is invalid instead of adding a duplicate', async () => {
    const s = store([target])
    script('[{"index":0,"action":"MERGE","target":9,"content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.proposals).toEqual([])
  })

  it('records CONTRADICT as a candidate with a contradicts relation', async () => {
    const s = store([target])
    script('[{"index":0,"action":"CONTRADICT","target":0,"content":"新名字"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.proposals).toEqual([
      {
        content: '新名字',
        evidence_ids: ['u'],
        relations: [{ target_memory_id: 't1', kind: 'contradicts' }],
        event_ids: ['ev-1'],
        auto_activate: false,
      },
    ])
  })

  it('ignores unknown extracted actions instead of archiving user-confirmed memories', async () => {
    const s = store([target])
    script('[{"index":0,"action":"DELETE","target":0}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.proposals).toEqual([])
  })

  it('proposes a NEW candidate with evidence ids', async () => {
    const s = store()
    script('[{"index":0,"action":"NEW","content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.proposals).toEqual([
      {
        content: '用户叫 Bob',
        evidence_ids: ['u'],
        confidence: 0.5,
        event_ids: ['ev-1'],
        auto_activate: true,
      },
    ])
    expect(s.events).toEqual([{ content: '用户叫 Bob', evidence_ids: ['u'] }])
  })

  it('keeps contradicting viewpoints for manual confirmation even when auto-confirm is on', async () => {
    const s = store([target])
    script('[{"index":0,"action":"CONTRADICT","target":0,"content":"新名字"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api, false)).toBe(1)
    expect(s.proposals[0].auto_activate).toBe(false)
  })

  it('does not persist events that do not match this turn evidence', async () => {
    const s = store()
    script(
      '[{"index":0,"action":"NEW","content":"用户叫 Bob"}]',
      JSON.stringify({ events: [{ content: '用户叫 Bob', evidence: ['other-turn'] }] }),
    )
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.events).toEqual([])
    expect(s.proposals).toEqual([])
  })

  it('fails closed when Smart Add returns no usable decisions', async () => {
    const s = store()
    script('not json')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.proposals).toEqual([])
  })

  it('skips every write when the gatekeeper says no', async () => {
    const s = store()
    mockedComplete.mockResolvedValueOnce('<gate><user_memory>false</user_memory></gate>')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(mockedComplete).toHaveBeenCalledTimes(1)
    expect(s.proposals).toEqual([])
  })

  it('asks the model not to think on every stage', async () => {
    const s = store()
    script('[{"index":0,"action":"SKIP"}]')
    await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)
    expect(mockedComplete.mock.calls.length).toBeGreaterThan(0)
    for (const call of mockedComplete.mock.calls) {
      expect(call[4]).toMatchObject({ reasoning: 'off' })
      expect(['memory-gatekeeper', 'memory-extract', 'memory-smart-add']).toContain(call[4]?.label)
    }
  })

  it('extracts and cites only the latest turn', async () => {
    const long: Message[] = [
      { id: 'u-old', role: 'user', parts: [{ type: 'text', text: '旧的对话：我叫 Alice' }], createdAt: 0 },
      { id: 'a-old', role: 'assistant', parts: [{ type: 'text', text: '好的' }], createdAt: 1 },
      { id: 'u-new', role: 'user', parts: [{ type: 'text', text: '新消息：我喜欢喝茶' }], createdAt: 2 },
      { id: 'a-new', role: 'assistant', parts: [{ type: 'text', text: '记下了' }], createdAt: 3 },
    ]
    const s = store()
    script(
      '[{"index":0,"action":"NEW","content":"用户喜欢喝茶"}]',
      JSON.stringify({
        events: [{ content: '用户提到自己喜欢喝茶', evidence: ['u-new'] }],
      }),
    )
    expect(await runMemoryPipeline(long, cfg, 'm', 'global', s.api)).toBe(1)
    expect(mockedComplete.mock.calls[0][0]).not.toContain('旧的对话')
    expect(mockedComplete.mock.calls[0][0]).toContain('新消息')
    expect(s.proposals).toEqual([
      {
        content: '用户喜欢喝茶',
        evidence_ids: ['u-new'],
        confidence: 0.5,
        event_ids: ['ev-1'],
        auto_activate: true,
      },
    ])
  })

  it('drops unsafe secrets and transient task state before proposing', async () => {
    const s = store()
    script(
      '[{"index":0,"action":"NEW","content":"用户叫 Bob"}]',
      JSON.stringify({
        events: [
          { content: '用户的密码是 hunter2', evidence: ['u'] },
          { content: '下一步计划是写测试', evidence: ['u'] },
          { content: '用户叫 Bob', evidence: ['u'] },
        ],
      }),
    )
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.proposals).toEqual([
      {
        content: '用户叫 Bob',
        evidence_ids: ['u'],
        confidence: 0.5,
        event_ids: ['ev-1'],
        auto_activate: true,
      },
    ])
    expect(s.events).toEqual([{ content: '用户叫 Bob', evidence_ids: ['u'] }])
    expect(mockedComplete.mock.calls[2][0]).not.toContain('密码')
    expect(mockedComplete.mock.calls[2][0]).not.toContain('下一步计划')
  })

  it('does not count forgotten-barrier outcomes as saved', async () => {
    const s = store()
    const api: MemoryStore = {
      listActiveMemories: s.api.listActiveMemories,
      proposeMemory: async (input) => {
        s.proposals.push(input)
        return { outcome: 'forgotten' }
      },
    }
    script('[{"index":0,"action":"NEW","content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', api)).toBe(0)
  })
})

describe('memory content guards', () => {
  it('allows ordinary long-term facts and multi-line content', () => {
    expect(isMemoryContentAllowed('用户叫 Bob')).toBe(true)
    expect(isMemoryContentAllowed('用户偏好简洁的回答')).toBe(true)
    expect(isMemoryContentAllowed('第一行\n第二行\t结束')).toBe(true)
  })

  it('does not reject benign facts that merely mention lookalike words', () => {
    expect(isMemoryContentAllowed('用户研究密码学')).toBe(true)
    expect(isMemoryContentAllowed('用户喜欢吃 cookie')).toBe(true)
    expect(isMemoryContentAllowed('用户喜欢 Secret 品牌')).toBe(true)
    expect(isMemoryContentAllowed('用户希望回答附 next steps')).toBe(true)
  })

  it('rejects secrets, paths, emails, markup and invisible characters', () => {
    expect(isMemoryContentAllowed('用户的密码是 hunter2')).toBe(false)
    expect(isMemoryContentAllowed('用户的 api_key 是 sk-abc123')).toBe(false)
    expect(isMemoryContentAllowed('配置文件在 /Users/me/app')).toBe(false)
    expect(isMemoryContentAllowed('联系邮箱 bob@example.com')).toBe(false)
    expect(isMemoryContentAllowed('用户住在 <script> 附近')).toBe(false)
    expect(isMemoryContentAllowed('用户喜欢茶\u200b')).toBe(false)
  })

  it('rejects transient task state', () => {
    expect(isMemoryContentAllowed('下一步计划是写测试')).toBe(false)
    expect(isMemoryContentAllowed('任务进度 3/5')).toBe(false)
    expect(isMemoryContentAllowed('task progress is pending')).toBe(false)
  })

  it('rejects malformed decision content types without aborting the batch', async () => {
    const s = store()
    script(
      '[{"index":0,"action":"NEW","content":{"bad":true}},{"index":1,"action":"NEW","content":"用户爱喝乌龙茶"}]',
      JSON.stringify({
        events: [
          { content: '用户叫 Bob', evidence: ['u'] },
          { content: '用户提到自己爱喝乌龙茶', evidence: ['u'] },
        ],
      }),
    )
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(2)
  })

  it('fills placeholders in one pass so inserted text is not expanded again', () => {
    expect(
      fillPrompt('A {{first}} B {{second}}', { first: 'x {{second}}', second: 'y' }),
    ).toBe('A x {{second}} B y')
  })

  it('latestTurn keeps only the last user turn and its replies', () => {
    const list: Message[] = [
      { id: '1', role: 'user', parts: [{ type: 'text', text: 'a' }], createdAt: 0 },
      { id: '2', role: 'assistant', parts: [{ type: 'text', text: 'b' }], createdAt: 1 },
      { id: '3', role: 'user', parts: [{ type: 'text', text: 'c' }], createdAt: 2 },
      { id: '4', role: 'assistant', parts: [{ type: 'text', text: 'd' }], createdAt: 3 },
    ]
    expect(latestTurn(list).map((m) => m.id)).toEqual(['3', '4'])
    expect(latestTurn([])).toEqual([])
  })
})

describe('normalizeActions targets', () => {
  it('repairs a complete 1-based response including targets', () => {
    const out = normalizeActions(
      [
        { index: 1, action: 'SUPPORT', target: 1 },
        { index: 2, action: 'NEW' },
      ],
      2,
      2,
    )
    expect(out[0]).toMatchObject({ index: 0, target: 0 })
    expect(out[1]).toMatchObject({ index: 1, target: undefined })
  })

  it('does not shift a sparse response that could be 0-based or 1-based', () => {
    const out = normalizeActions(
      [
        { index: 1, action: 'NEW' },
        { index: 2, action: 'NEW' },
      ],
      3,
      0,
    )
    expect(out.map((d) => d.index)).toEqual([1, 2])
  })

  it('drops ambiguous 1-based targets instead of rewriting the wrong memory', () => {
    const out = normalizeActions(
      [
        { index: 1, action: 'SUPPORT', target: 0 },
        { index: 2, action: 'CONTRADICT', target: 9 },
      ],
      2,
      2,
    )
    expect(out[0].target).toBeUndefined()
    expect(out[1].target).toBeUndefined()
  })

  it('drops an out-of-range target', () => {
    const out = normalizeActions([{ index: 0, action: 'SUPPORT', target: 5 }], 1, 2)
    expect(out[0].target).toBeUndefined()
  })
})
