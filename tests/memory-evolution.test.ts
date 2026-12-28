import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/providers/complete', () => ({ complete: vi.fn() }))

import { complete } from '../src/core/providers/complete'
import {
  buildLedgerRecallXml,
  buildRecallQuery,
  THREAD_DIGEST_PROMPT,
} from '../src/core/memory'
import {
  isThreadContentAllowed,
  parseThreadDecisions,
  runMemoryPipeline,
  shouldRunMemoryPipeline,
  type MemoryStore,
} from '../src/core/memory-pipeline'
import type { LedgerContextView } from '../src/core/ipc'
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
  {
    id: 'u1',
    role: 'user',
    parts: [{ type: 'text', text: '我在纠结要不要把桌面应用从 Electron 换成 Tauri' }],
    createdAt: 0,
  },
  {
    id: 'a1',
    role: 'assistant',
    parts: [{ type: 'text', text: '可以先看构建复杂度' }],
    createdAt: 1,
  },
]

const defaultEvents = JSON.stringify({
  events: [{ content: '用户正在考虑迁移桌面应用框架', evidence: ['u1'] }],
})

describe('selective recall context', () => {
  it('builds the recall query from the latest user text only', () => {
    expect(buildRecallQuery(messages)).toBe('我在纠结要不要把桌面应用从 Electron 换成 Tauri')
    expect(buildRecallQuery([{ id: 'u2', role: 'user', parts: [{ type: 'text', text: '继续上次那个' }], createdAt: 2 }])).toBe(
      '继续上次那个',
    )
    expect(buildRecallQuery([])).toBe('')
  })

  it('renders open threads separately with their unanswered question', () => {
    const view: LedgerContextView = {
      as_of: '2026-12-28T00:00:00.000Z',
      items: [
        {
          memory_id: 'v1',
          content: '用户偏好简洁回答',
          scope: { kind: 'global' },
          valid_from: null,
          valid_to: null,
          confidence: 1,
          user_explicit: true,
          evidence_ids: ['m1'],
          version: 1,
          updated_at: '2026-12-20T00:00:00.000Z',
          score: 1,
          kind: 'viewpoint',
          core: true,
        },
        {
          memory_id: 't1',
          content: '在权衡 Electron 迁移到 Tauri 的构建复杂度',
          scope: { kind: 'global' },
          valid_from: null,
          valid_to: null,
          confidence: 0.7,
          user_explicit: false,
          evidence_ids: ['m2'],
          version: 2,
          updated_at: '2026-12-27T00:00:00.000Z',
          score: 1,
          kind: 'thread',
          thread_state: 'paused',
          topic: '桌面框架选型',
          open_question: '自动更新签名怎么处理',
          last_active_at: '2026-12-27T00:00:00.000Z',
        },
      ],
      conflicts: [],
      evidence: [],
    }
    const xml = buildLedgerRecallXml(view)
    expect(xml).toContain('<user_memory type="ledger">')
    expect(xml).toContain('<open_threads>')
    expect(xml).toContain('state="paused"')
    expect(xml).toContain('topic="桌面框架选型"')
    expect(xml).toContain('<open_question>自动更新签名怎么处理</open_question>')
    const beforeThreads = xml.slice(0, xml.indexOf('<open_threads>'))
    expect(beforeThreads).not.toContain('t1')
  })
})

describe('memory pipeline trigger and thread digest', () => {
  beforeEach(() => mockedComplete.mockReset())

  it('skips trivial acknowledgements before spending LLM calls', () => {
    const ack: Message[] = [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: '好的' }], createdAt: 0 },
    ]
    expect(shouldRunMemoryPipeline(ack)).toBe(false)
    expect(shouldRunMemoryPipeline(messages)).toBe(true)
  })

  it('parses thread decisions and allows unfinished-thread wording', () => {
    expect(isThreadContentAllowed('下一步计划还没确定')).toBe(true)
    expect(isThreadContentAllowed('用户的密码是 hunter2')).toBe(false)
    const allowed = new Set(['u1', 'a1'])
    const decisions = parseThreadDecisions(
      JSON.stringify({
        threads: [
          {
            action: 'NEW',
            content: '在权衡 Electron 迁移 Tauri 的复杂度',
            topic: '桌面框架选型',
            open_question: '自动更新签名怎么处理',
            state: 'open',
            evidence: ['u1'],
          },
          {
            action: 'UPDATE',
            target: 0,
            content: '更新线索',
            topic: '旧主题',
            open_question: '还没结论',
            evidence: ['u1'],
          },
          { action: 'RESOLVE', target: 0, evidence: ['a1'] },
          { action: 'NEW', content: '无证据', topic: 'x', open_question: 'y', evidence: [] },
        ],
      }),
      allowed,
      2,
    )
    expect(decisions).toHaveLength(3)
    expect(decisions[0]).toMatchObject({ action: 'NEW', topic: '桌面框架选型' })
    expect(decisions[1]).toMatchObject({ action: 'UPDATE', target: 0 })
    expect(decisions[2]).toMatchObject({ action: 'RESOLVE', target: 0 })
  })

  it('runs the thread digest even when the gatekeeper says no profile facts', async () => {
    const proposed: Array<Record<string, unknown>> = []
    const store: MemoryStore = {
      listActiveMemories: async () => [],
      proposeMemory: async () => ({ outcome: 'created' }),
      proposeThread: async (input) => {
        proposed.push(input)
        return { outcome: 'created' }
      },
      updateThread: async () => ({}),
    }
    mockedComplete
      .mockResolvedValueOnce('<gate><user_memory>false</user_memory></gate>')
      .mockResolvedValueOnce(
        JSON.stringify({
          threads: [
            {
              action: 'NEW',
              content: '在权衡 Electron 迁移 Tauri 的复杂度',
              topic: '桌面框架选型',
              open_question: '自动更新签名怎么处理',
              state: 'open',
              confidence: 0.8,
              evidence: ['u1'],
            },
          ],
        }),
      )
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', store)).toBe(1)
    expect(mockedComplete).toHaveBeenCalledTimes(2)
    expect(mockedComplete.mock.calls[1][0]).toContain('思考线索')
    expect(proposed).toEqual([
      {
        content: '在权衡 Electron 迁移 Tauri 的复杂度',
        evidence_ids: ['u1'],
        thread_state: 'open',
        open_question: '自动更新签名怎么处理',
        topic: '桌面框架选型',
        confidence: 0.8,
      },
    ])
  })

  it('updates and resolves existing threads through versioned updates', async () => {
    const updates: Array<Record<string, unknown>> = []
    const existing = [
      {
        memory_id: 't1',
        kind: 'thread',
        version: 3,
        content: '旧线索',
        topic: '桌面框架选型',
        open_question: '旧问题',
        thread_state: 'open',
      },
    ]
    const store: MemoryStore = {
      listActiveMemories: async () => existing,
      proposeMemory: async () => ({ outcome: 'created' }),
      proposeThread: async () => ({ outcome: 'created' }),
      updateThread: async (input) => {
        updates.push(input)
        return {}
      },
    }
    mockedComplete
      .mockResolvedValueOnce('<gate><user_memory>true</user_memory></gate>')
      .mockResolvedValueOnce(defaultEvents)
      .mockResolvedValueOnce('[{"index":0,"action":"SKIP"}]')
      .mockResolvedValueOnce(
        JSON.stringify({
          threads: [
            {
              action: 'UPDATE',
              target: 0,
              content: '已决定迁移 Tauri，正在处理打包',
              topic: '桌面框架选型',
              open_question: '自动更新签名怎么处理',
              state: 'open',
              evidence: ['a1'],
            },
            { action: 'RESOLVE', target: 0, evidence: ['a1'] },
          ],
        }),
      )
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', store)).toBe(2)
    expect(updates[0]).toMatchObject({
      memory_id: 't1',
      expected_version: 3,
      content: '已决定迁移 Tauri，正在处理打包',
      occurrence_delta: 1,
    })
    expect(updates[1]).toMatchObject({
      memory_id: 't1',
      expected_version: 3,
      thread_state: 'resolved',
    })
    expect(THREAD_DIGEST_PROMPT).toContain('未完结')
  })
})

describe('auto-superseding extracted contradictions', () => {
  beforeEach(() => mockedComplete.mockReset())

  function scriptContradict() {
    mockedComplete
      .mockResolvedValueOnce('<gate><user_memory>true</user_memory></gate>')
      .mockResolvedValueOnce(
        JSON.stringify({
          events: [{ content: '用户说现在改用 Cursor 了', evidence: ['u1'] }],
        }),
      )
      .mockResolvedValueOnce(
        '[{"index":0,"action":"CONTRADICT","target":0,"content":"用户使用 Cursor"}]',
      )
  }

  it('rewrites an extracted viewpoint from a direct current-user statement', async () => {
    const superseded: Array<Record<string, unknown>> = []
    const proposals: Array<Record<string, unknown>> = []
    const store: MemoryStore = {
      listActiveMemories: async () => [
        {
          memory_id: 'v1',
          content: '用户使用 VS Code',
          status: 'active',
          established_actor: 'extracted',
          user_explicit: false,
          version: 2,
        },
      ],
      proposeMemory: async (input) => {
        proposals.push(input)
        return { outcome: 'created' }
      },
      proposeEvent: async () => ({ outcome: 'created', event_id: 'ev-1' }),
      supersedeMemory: async (input) => {
        superseded.push(input)
        return {}
      },
    }
    scriptContradict()
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', store)).toBe(1)
    expect(superseded).toEqual([
      {
        target_memory_id: 'v1',
        expected_version: 2,
        content: '用户使用 Cursor',
        evidence_ids: ['u1'],
        event_ids: ['ev-1'],
      },
    ])
    expect(proposals).toEqual([])
  })

  it('keeps user-confirmed memories behind conflict confirmation', async () => {
    const superseded: Array<Record<string, unknown>> = []
    const proposals: Array<Record<string, unknown>> = []
    const store: MemoryStore = {
      listActiveMemories: async () => [
        {
          memory_id: 'v1',
          content: '用户使用 VS Code',
          status: 'active',
          established_actor: 'user',
          user_explicit: true,
          version: 2,
        },
      ],
      proposeMemory: async (input) => {
        proposals.push(input)
        return { outcome: 'created' }
      },
      proposeEvent: async () => ({ outcome: 'created', event_id: 'ev-1' }),
      supersedeMemory: async (input) => {
        superseded.push(input)
        return {}
      },
    }
    scriptContradict()
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', store)).toBe(1)
    expect(superseded).toEqual([])
    expect(proposals[0]).toMatchObject({ auto_activate: false })
    expect(proposals[0].relations).toEqual([{ target_memory_id: 'v1', kind: 'contradicts' }])
  })
})
