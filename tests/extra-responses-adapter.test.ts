import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import type { ProviderConfig } from '../src/core/providers/types'
import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-responses',
  baseUrl: 'https://example.test/v1',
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

async function collect(): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const e of openAIResponsesAdapter.stream(req, cfg)) out.push(e)
  return out
}

describe('openai-responses adapter event sequence', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('assembles function_call argument deltas and emits one done on response.completed', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo' },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'fc1', name: 'search', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: '{"q":"' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc1', delta: 'cats"}' },
        { type: 'response.function_call_arguments.done', item_id: 'fc1', name: 'search' },
        { type: 'response.completed' },
      ]),
    )
    expect(await collect()).toEqual([
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' },
      { type: 'tool_call', id: 'fc1', name: 'search', args: { q: 'cats' } },
      { type: 'done', finishReason: 'stop' },
    ])
  })

  it('uses arguments from output_item.added and falls back to the added name on done', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'fc2', name: 'calc', arguments: '{"a":' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc2', delta: '1}' },
        { type: 'response.function_call_arguments.done', item_id: 'fc2' },
        { type: 'response.completed' },
      ]),
    )
    const out = await collect()
    expect(out).toContainEqual({ type: 'tool_call', id: 'fc2', name: 'calc', args: { a: 1 } })
    expect(out.filter((e) => e.type === 'done')).toHaveLength(1)
  })

  it('keeps two interleaved function calls keyed by item_id', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'A', name: 'first', arguments: '' },
        },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'B', name: 'second', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'A', delta: '{"x":1}' },
        { type: 'response.function_call_arguments.delta', item_id: 'B', delta: '{"y":2}' },
        { type: 'response.function_call_arguments.done', item_id: 'A', name: 'first' },
        { type: 'response.function_call_arguments.done', item_id: 'B', name: 'second' },
        { type: 'response.completed' },
      ]),
    )
    expect(await collect()).toEqual([
      { type: 'tool_call', id: 'A', name: 'first', args: { x: 1 } },
      { type: 'tool_call', id: 'B', name: 'second', args: { y: 2 } },
      { type: 'done', finishReason: 'stop' },
    ])
  })

  it('falls back to {} for malformed argument JSON and reports a truncated stream', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'fc3', name: 'bad', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc3', delta: 'not json' },
        { type: 'response.function_call_arguments.done', item_id: 'fc3', name: 'bad' },
      ]),
    )
    const out = await collect()
    expect(out[0]).toMatchObject({ type: 'tool_call', id: 'fc3', name: 'bad', args: {} })
    expect((out[0] as { argsError?: string }).argsError).toMatch(/invalid tool arguments JSON/)
    expect(out[1]).toEqual({ type: 'error', message: 'stream ended before response.completed' })
  })

  it('prefers the authoritative arguments payload from function_call_arguments.done', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', call_id: 'fc4', name: 'search', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc4', delta: '{"q":"old"}' },
        {
          type: 'response.function_call_arguments.done',
          item_id: 'fc4',
          name: 'search',
          arguments: '{"q":"new"}',
        },
        { type: 'response.completed' },
      ]),
    )
    expect(await collect()).toContainEqual({
      type: 'tool_call',
      id: 'fc4',
      name: 'search',
      args: { q: 'new' },
    })
  })

  it('converts assistant tool_call and tool_result parts into Responses input items', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'response.completed' }]))
    const messages: Message[] = [
      { id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 },
      {
        id: '2',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'ok' },
          { type: 'tool_call', id: 'fc', name: 'f', args: { x: 1 } },
        ],
        createdAt: 1,
      },
      {
        id: '3',
        role: 'tool',
        parts: [{ type: 'tool_result', id: 'fc', name: 'f', content: 'res' }],
        createdAt: 2,
      },
    ]
    await collectWith(messages)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', call_id: 'fc', name: 'f', arguments: '{"x":1}' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'function_call_output', call_id: 'fc', output: 'res' },
    ])
  })

  it('turns Qwen thinking off through chat_template_kwargs and omits reasoning', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'response.completed' }]))
    const request: ChatRequest = { ...req, model: 'Qwen3-235B', reasoningEffort: 'off' }
    const out: StreamEvent[] = []
    for await (const e of openAIResponsesAdapter.stream(request, cfg)) out.push(e)
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(body.enable_thinking).toBe(false)
    expect(body.reasoning).toBeUndefined()
    expect(out).toContainEqual({ type: 'done', finishReason: 'stop' })
  })

  it('still sends reasoning effort for non-Qwen models when thinking is off', async () => {
    fetchMock.mockResolvedValue(sseResponse([{ type: 'response.completed' }]))
    const request: ChatRequest = { ...req, model: 'gpt-5', reasoningEffort: 'off' }
    for await (const _e of openAIResponsesAdapter.stream(request, cfg)) void _e
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body.reasoning).toEqual({ effort: 'minimal' })
    expect(body.chat_template_kwargs).toBeUndefined()
  })
})

async function collectWith(messages: Message[]): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  const request: ChatRequest = {
    model: 'm',
    messages,
    tools: [{ name: 'f', parameters: {} }],
  }
  for await (const e of openAIResponsesAdapter.stream(request, cfg)) out.push(e)
  return out
}
