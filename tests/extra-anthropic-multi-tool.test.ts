import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import type { ProviderConfig } from '../src/core/providers/types'
import { anthropicAdapter } from '../src/core/providers/anthropic'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'anthropic',
  baseUrl: 'https://example.test',
  apiKey: 'k',
}

const req: ChatRequest = {
  model: 'm',
  messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
}

function sseResponse(events: unknown[]): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

async function collect(request: ChatRequest = req): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const e of anthropicAdapter.stream(request, cfg)) out.push(e)
  return out
}

describe('anthropic adapter multiple tool calls', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('emits two tool calls followed by exactly one done event at message_stop', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 't1', name: 'search', input: {} },
        },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'a"}' } },
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 't2', name: 'calc', input: {} },
        },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"x":2}' } },
        { type: 'message_stop' },
      ]),
    )
    const out = await collect()
    expect(out).toEqual([
      { type: 'text_delta', text: 'Hi' },
      { type: 'tool_call', id: 't1', name: 'search', args: { q: 'a' } },
      { type: 'tool_call', id: 't2', name: 'calc', args: { x: 2 } },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(out.filter((e) => e.type === 'done')).toHaveLength(1)
  })

  it('emits {} for a tool_use block with no argument deltas', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 't0', name: 'noop', input: {} },
        },
        { type: 'message_stop' },
      ]),
    )
    const out = await collect()
    expect(out).toEqual([
      { type: 'tool_call', id: 't0', name: 'noop', args: {} },
      { type: 'done', finishReason: 'stop' },
    ])
  })

  it('reports a truncated stream instead of silently dropping in-flight tool calls', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 't9', name: 'lost', input: {} },
        },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
      ]),
    )
    expect(await collect()).toEqual([
      { type: 'text_delta', text: 'partial' },
      { type: 'error', message: 'stream ended before message_stop' },
    ])
  })

  it('converts system, tool_result (is_error) and multiple assistant tool_use parts', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'message_stop' }]))
    const messages: Message[] = [
      { id: '0', role: 'system', parts: [{ type: 'text', text: 'A' }], createdAt: 0 },
      { id: '1', role: 'system', parts: [{ type: 'text', text: 'B' }], createdAt: 1 },
      { id: '2', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 2 },
      {
        id: '3',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'ok' },
          { type: 'tool_call', id: 't1', name: 'f', args: { x: 1 } },
          { type: 'tool_call', id: 't2', name: 'g', args: {} },
        ],
        createdAt: 3,
      },
      {
        id: '4',
        role: 'tool',
        parts: [{ type: 'tool_result', id: 't1', name: 'f', content: 'r', isError: true }],
        createdAt: 4,
      },
    ]
    await collect({ model: 'm', messages, maxTokens: 10 })
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(fetchMock.mock.calls[0][0]).toBe('https://example.test/v1/messages')
    expect(init.headers).toMatchObject({ 'x-api-key': 'k', 'anthropic-version': '2023-06-01' })
    const body = JSON.parse(String(init.body))
    expect(body).toEqual({
      model: 'm',
      max_tokens: 10,
      stream: true,
      system: 'AB',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'tool_use', id: 't1', name: 'f', input: { x: 1 } },
            { type: 'tool_use', id: 't2', name: 'g', input: {} },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'r', is_error: true }],
        },
      ],
    })
  })

  it('sends a compacted assistant summary as the initial user context', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'message_stop' }]))
    await collect({
      model: 'm',
      messages: [
        {
          id: 'summary',
          role: 'assistant',
          kind: 'summary',
          parts: [{ type: 'text', text: '历史摘要' }],
          createdAt: 0,
        },
        {
          id: 'next-user',
          role: 'user',
          parts: [{ type: 'text', text: '继续' }],
          createdAt: 1,
        },
      ],
    })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '以下为此前对话摘要，仅供上下文参考：\n历史摘要' },
          { type: 'text', text: '继续' },
        ],
      },
    ])
    expect(body.messages[0].role).toBe('user')
  })
})
