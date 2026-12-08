import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/providers/complete', () => ({ complete: vi.fn() }))

import { complete } from '../src/core/providers/complete'
import { normalizeActions, runMemoryPipeline, type MemoryStore } from '../src/core/memory-pipeline'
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

function script(actions: string, extracted = '<item type="identity">用户叫 Bob</item>') {
  mockedComplete
    .mockResolvedValueOnce('<gate><user_memory>true</user_memory></gate>')
    .mockResolvedValueOnce(`<extracted>${extracted}</extracted>`)
    .mockResolvedValueOnce(actions)
}

function store(existing: Array<Record<string, unknown>> = []) {
  const ops: Array<Record<string, unknown>> = []
  const api: MemoryStore = {
    listMemories: async () => existing,
    applyMemories: async (incoming) => {
      ops.push(...incoming)
      return incoming.map((op) => ({
        action: String(op.action),
        status: 'applied' as const,
        id: String(op.id ?? 'new'),
        entry: { ...op, updatedAt: 2 },
      }))
    },
  }
  return { ops, api }
}

const target = {
  id: 't1',
  type: 'identity',
  content: 'old',
  source: 'extracted',
  scope: 'global',
  status: 'active',
  relatedIds: [],
  createdAt: 1,
  updatedAt: 5,
}

describe('memory Smart Add actions', () => {
  beforeEach(() => mockedComplete.mockReset())

  it('merges into the target with a version guard', async () => {
    const s = store([target])
    script('[{"index":0,"action":"MERGE","target":0,"content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.ops).toEqual([
      {
        action: 'update',
        id: 't1',
        content: '用户叫 Bob',
        type: 'identity',
        source: 'extracted',
        expectedUpdatedAt: 5,
      },
    ])
  })

  it('fails closed when the target index is invalid instead of adding a duplicate', async () => {
    const s = store([target])
    script('[{"index":0,"action":"MERGE","target":9,"content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.ops).toEqual([])
  })

  it('archives the old fact and links a conflict to it', async () => {
    const s = store([target])
    script('[{"index":0,"action":"CONFLICT","target":0,"content":"新名字"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.ops).toHaveLength(2)
    expect(s.ops[0]).toMatchObject({ action: 'archive', id: 't1', expectedUpdatedAt: 5 })
    expect(s.ops[1]).toMatchObject({
      action: 'add',
      content: '新名字',
      relatedIds: ['t1'],
    })
  })

  it('supports DELETE as an archive without adding a replacement', async () => {
    const s = store([target])
    script('[{"index":0,"action":"DELETE","target":0}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.ops).toEqual([
      { action: 'archive', id: 't1', source: 'extracted', expectedUpdatedAt: 5 },
    ])
  })

  it('adds a NEW item once', async () => {
    const s = store()
    script('[{"index":0,"action":"NEW","content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.ops).toEqual([
      { action: 'add', type: 'identity', content: '用户叫 Bob', source: 'extracted', scope: 'global' },
    ])
  })

  it('fails closed when Smart Add returns no usable decisions', async () => {
    const s = store()
    script('not json')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.ops).toEqual([])
  })

  it('skips every write when the gatekeeper says no', async () => {
    const s = store()
    mockedComplete.mockResolvedValueOnce('<gate><user_memory>false</user_memory></gate>')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(mockedComplete).toHaveBeenCalledTimes(1)
    expect(s.ops).toEqual([])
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
})

describe('normalizeActions targets', () => {
  it('repairs 1-based item indices but never re-bases targets', () => {
    const out = normalizeActions(
      [
        { index: 1, action: 'MERGE', target: 1 },
        { index: 2, action: 'NEW' },
      ],
      2,
      2,
    )
    expect(out[0]).toMatchObject({ index: 0, target: 1 })
    expect(out[1]).toMatchObject({ index: 1, target: undefined })
  })

  it('drops an out-of-range target', () => {
    const out = normalizeActions([{ index: 0, action: 'MERGE', target: 5 }], 1, 2)
    expect(out[0].target).toBeUndefined()
  })
})