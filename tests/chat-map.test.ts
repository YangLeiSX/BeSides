import { describe, expect, it } from 'vitest'
import { buildChatMapItems } from '../src/core/chat-map'
import type { Message, MessagePart } from '../src/core/types'

function message(id: string, role: Message['role'], parts: MessagePart[], createdAt = 1): Message {
  return { id, role, parts, createdAt }
}

describe('buildChatMapItems', () => {
  it('keeps user and assistant text as one-line summaries', () => {
    const items = buildChatMapItems([
      message('u1', 'user', [{ type: 'text', text: '  第一行\n\n第二行  ' }]),
      message('a1', 'assistant', [{ type: 'text', text: '回答' }]),
    ])
    expect(items).toEqual([
      { id: 'u1', kind: 'user', summary: '第一行 第二行', at: 1 },
      { id: 'a1', kind: 'assistant', summary: '回答', at: 1 },
    ])
  })

  it('turns a tool-call-only assistant message into a tool item', () => {
    const items = buildChatMapItems([
      message('a1', 'assistant', [
        { type: 'tool_call', id: 'c1', name: 'web_search', args: {} },
        { type: 'tool_call', id: 'c2', name: 'read_file', args: {} },
        { type: 'tool_call', id: 'c3', name: 'web_search', args: {} },
      ]),
    ])
    expect(items).toEqual([
      { id: 'a1', kind: 'tool', summary: '调用 web_search、read_file', at: 1 },
    ])
  })

  it('keeps an assistant message with text and tool calls as assistant text', () => {
    const items = buildChatMapItems([
      message('a1', 'assistant', [
        { type: 'text', text: '我先查一下' },
        { type: 'tool_call', id: 'c1', name: 'web_search', args: {} },
      ]),
    ])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 'a1', kind: 'assistant', summary: '我先查一下' })
  })

  it('summarizes a finished tool result with its name and first content line', () => {
    const items = buildChatMapItems([
      message('t1', 'tool', [
        {
          type: 'tool_result',
          id: 'c1',
          name: 'search_conversations',
          content: '\n{"count":1,"results":[{"score":0.82}]}\n',
          status: 'done',
        },
      ]),
    ])
    expect(items).toEqual([
      {
        id: 't1',
        kind: 'tool',
        summary: 'search_conversations · {"count":1,"results":[{"score":0.82}]}',
        at: 1,
      },
    ])
  })

  it('marks running and failed tool results', () => {
    const items = buildChatMapItems([
      message('t1', 'tool', [
        { type: 'tool_result', id: 'c1', name: 'web_search', content: '', status: 'running' },
      ]),
      message('t2', 'tool', [
        {
          type: 'tool_result',
          id: 'c2',
          name: 'read_file',
          content: 'permission denied',
          isError: true,
          status: 'done',
        },
      ]),
    ])
    expect(items[0]).toMatchObject({ running: true, summary: 'web_search · 执行中…' })
    expect(items[1]).toMatchObject({ error: true, summary: 'read_file · permission denied' })
  })

  it('caps long tool output before it reaches the row', () => {
    const items = buildChatMapItems([
      message('t1', 'tool', [
        {
          type: 'tool_result',
          id: 'c1',
          name: 'read_file',
          content: 'x'.repeat(5000),
          status: 'done',
        },
      ]),
    ])
    expect(items[0].summary).toBe(`read_file · ${'x'.repeat(60)}`)
  })

  it('keeps a thinking-only assistant message as a reasoning row', () => {
    expect(
      buildChatMapItems([
        message('a1', 'assistant', [{ type: 'reasoning', text: '  thinking\n  about it ' }]),
      ]),
    ).toEqual([{ id: 'a1', kind: 'reasoning', summary: 'thinking about it', at: 1 }])
  })

  it('prefers answer text over reasoning and tool calls over reasoning', () => {
    expect(
      buildChatMapItems([
        message('a1', 'assistant', [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: '回答' },
        ]),
        message('a2', 'assistant', [
          { type: 'reasoning', text: 'thinking' },
          { type: 'tool_call', id: 'c1', name: 'search', args: {} },
        ]),
      ]),
    ).toMatchObject([
      { id: 'a1', kind: 'assistant', summary: '回答' },
      { id: 'a2', kind: 'tool', summary: '调用 search' },
    ])
  })

  it('skips system and malformed tool messages', () => {
    expect(
      buildChatMapItems([
        message('s1', 'system', [{ type: 'text', text: 'system' }]),
        message('t1', 'tool', []),
      ]),
    ).toEqual([])
  })
})
