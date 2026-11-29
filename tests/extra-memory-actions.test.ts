import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/providers/complete', () => ({ complete: vi.fn() }))

import { complete } from '../src/core/providers/complete'
import { runMemoryPipeline } from '../src/core/memory-pipeline'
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
  const saved: Array<Record<string, unknown>> = []
  return {
    saved,
    api: {
      listMemories: async () => existing,
      saveMemory: async (entry: Record<string, unknown>) => {
        saved.push(entry)
      },
    },
  }
}

describe('memory Smart Add actions', () => {
  beforeEach(() => mockedComplete.mockReset())

  it('merges into the target without a self-reference and preserves createdAt', async () => {
    const target = {
      id: 't1',
      type: 'identity',
      content: 'old',
      source: 'manual',
      scope: 'global',
      status: 'active',
      relatedIds: ['t1', 'other'],
      createdAt: 5,
    }
    const s = store([target])
    script('[{"index":0,"action":"MERGE","targetId":"t1","content":"用户叫 Bob"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.saved).toEqual([
      {
        ...target,
        content: '用户叫 Bob',
        relatedIds: ['other'],
        status: 'active',
      },
    ])
  })

  it('creates a new entry instead of resurrecting a missing merge target', async () => {
    const s = store()
    script('[{"index":0,"action":"MERGE","targetId":"deleted"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.saved).toHaveLength(1)
    expect(s.saved[0].id).not.toBe('deleted')
    expect(s.saved[0].relatedIds).toEqual([])
  })

  it('archives the old fact and links a conflict to it', async () => {
    const target = {
      id: 't1',
      type: 'identity',
      content: 'old',
      source: 'manual',
      scope: 'global',
      status: 'active',
      relatedIds: [],
      createdAt: 5,
    }
    const s = store([target])
    script('[{"index":0,"action":"CONFLICT","targetId":"t1","content":"新名字"}]')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(1)
    expect(s.saved).toHaveLength(2)
    expect(s.saved[0]).toMatchObject({ id: 't1', status: 'archived' })
    expect(s.saved[1]).toMatchObject({ content: '新名字', status: 'active', relatedIds: ['t1'] })
    expect(s.saved[1].id).not.toBe('t1')
  })

  it('fails closed when Smart Add returns no usable decisions', async () => {
    const s = store()
    script('not json')
    expect(await runMemoryPipeline(messages, cfg, 'm', 'global', s.api)).toBe(0)
    expect(s.saved).toEqual([])
  })
})
