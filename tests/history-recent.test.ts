import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listConversations } = vi.hoisted(() => ({ listConversations: vi.fn() }))
vi.mock('../src/core/ipc', () => ({ api: { listConversations } }))

import { formatRecentConversations, runHistoryTool } from '../src/core/history-tools'
import type { Conversation } from '../src/core/ipc'

const conv = (id: string, updatedAt: number, title = id): Conversation => ({
  id,
  title,
  createdAt: updatedAt - 60,
  updatedAt,
})

const embedding = { model: '', baseUrl: '', apiKey: '' } as never

describe('formatRecentConversations', () => {
  it('returns the three most recently updated conversations, newest first', () => {
    const parsed = JSON.parse(
      formatRecentConversations([
        conv('a', 1_700_000_000),
        conv('b', 1_700_000_500),
        conv('c', 1_700_000_100),
        conv('d', 1_600_000_000),
      ]),
    )
    expect(parsed.count).toBe(3)
    expect(parsed.results.map((r: { conversationId: string }) => r.conversationId)).toEqual([
      'b',
      'c',
      'a',
    ])
    expect(parsed.results[0]).toMatchObject({ conversationId: 'b', title: 'b', archived: false })
    expect(parsed.results[0].date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('leaves out the conversation the user is in', () => {
    const parsed = JSON.parse(
      formatRecentConversations([conv('current', 1_700_000_900), conv('old', 1_700_000_000)], 'current'),
    )
    expect(parsed.results.map((r: { conversationId: string }) => r.conversationId)).toEqual(['old'])
  })
})

describe('search_conversations with an empty query', () => {
  beforeEach(() => listConversations.mockReset())

  it('lists recent conversations instead of throwing', async () => {
    listConversations.mockResolvedValue([conv('x', 1_700_000_000, '部署记录')])
    const raw = await runHistoryTool('search_conversations', { query: '  ' }, { embedding })
    expect(listConversations).toHaveBeenCalledWith('active')
    expect(JSON.parse(raw).results[0]).toMatchObject({ conversationId: 'x', title: '部署记录' })
  })

  it('includes archived conversations when choosing the three most recent', async () => {
    const active = [conv('active', 1_700_000_100, '当前主题')]
    const archived = [{ ...conv('archived', 1_700_000_500, '归档主题'), archivedAt: 1_700_000_500 }]
    listConversations.mockImplementation((view: string) =>
      Promise.resolve(view === 'archived' ? archived : active),
    )

    const raw = await runHistoryTool('search_conversations', {}, { embedding, excludeConvId: 'active' })
    const parsed = JSON.parse(raw)

    expect(listConversations).toHaveBeenCalledWith('archived')
    expect(parsed.results).toHaveLength(1)
    expect(parsed.results[0]).toMatchObject({
      conversationId: 'archived',
      title: '归档主题',
      archived: true,
    })
  })
})
