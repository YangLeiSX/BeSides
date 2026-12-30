import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { embedTexts } from '../src/core/kb'
import { complete } from '../src/core/providers/complete'
import { anthropicAdapter } from '../src/core/providers/anthropic'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
import type { ProviderConfig } from '../src/core/providers/types'
import { sseEvents } from '../src/core/sse'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'

const chatCfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
}
const anthropicCfg: ProviderConfig = { ...chatCfg, protocol: 'anthropic' }
const responsesCfg: ProviderConfig = { ...chatCfg, protocol: 'openai-responses' }
const embedCfg = { baseUrl: 'https://embed.test/v1', apiKey: 'k', model: 'bge-m3' }

function sseResponse(payload: string, opts: { close?: boolean; onCancel?: () => void } = {}): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      if (opts.close !== false) controller.close()
    },
    cancel() {
      opts.onCancel?.()
    },
  })
  return new Response(stream, { status: 200 })
}

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
}

async function withTimeout<T>(promise: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('test timed out waiting for stream')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function collect(
  gen: AsyncGenerator<StreamEvent>,
): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const event of gen) out.push(event)
  return out
}

describe('background complete timeout', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('rejects when the provider never answers instead of hanging the serial pipeline queue', async () => {
    fetchMock.mockImplementation(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted by test')))
        }),
    )
    await expect(
      complete('prompt', { ...chatCfg, protocol: 'openai-chat' }, 'm', 64, {
        timeoutMs: 20,
        label: 'memory-gatekeeper',
      }),
    ).rejects.toThrow(/后台补全超时.*memory-gatekeeper/)
  })
})

describe('embedding response validation', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('rejects duplicate or non-permutation indices instead of misaligning vectors', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] }), {
        status: 200,
      }),
    )
    await expect(embedTexts(['a', 'b'], embedCfg)).rejects.toThrow(/index/)
  })

  it('rejects empty vectors', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [] }] }), { status: 200 }),
    )
    await expect(embedTexts(['a'], embedCfg)).rejects.toThrow(/空向量/)
  })

  it('accepts a single-input response without an explicit index', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.25] }] }), { status: 200 }),
    )
    await expect(embedTexts(['a'], embedCfg)).resolves.toEqual([[0.5, 0.25]])
  })
})

describe('SSE termination and cancellation', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('completes on [DONE] even when the proxy keeps the body open', async () => {
    let cancelled = false
    fetchMock.mockResolvedValue(
      sseResponse(
        sse([{ choices: [{ delta: { content: 'hi' } }] }]) + 'data: [DONE]\n\n',
        { close: false, onCancel: () => (cancelled = true) },
      ),
    )
    const events = await withTimeout(
      collect(
        openAIChatAdapter.stream(
          {
            model: 'm',
            messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
          },
          chatCfg,
        ) as AsyncGenerator<StreamEvent>,
      ),
    )
    expect(events).toEqual([
      { type: 'text_delta', text: 'hi' },
      { type: 'done', finishReason: undefined },
    ])
    expect(cancelled).toBe(true)
  })

  it('completes on Anthropic message_stop and Responses response.completed without waiting for EOF', async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse(
        sse([
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' },
        ]),
        { close: false },
      ),
    )
    const a = await withTimeout(
      collect(
        anthropicAdapter.stream(
          {
            model: 'm',
            messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
          },
          anthropicCfg,
        ) as AsyncGenerator<StreamEvent>,
      ),
    )
    expect(a).toEqual([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', finishReason: 'end_turn' },
    ])

    fetchMock.mockResolvedValueOnce(
      sseResponse(
        sse([
          { type: 'response.output_text.delta', delta: 'ok' },
          { type: 'response.completed', response: { status: 'completed' } },
        ]),
        { close: false },
      ),
    )
    const r = await withTimeout(
      collect(
        openAIResponsesAdapter.stream(
          {
            model: 'm',
            messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
          },
          responsesCfg,
        ) as AsyncGenerator<StreamEvent>,
      ),
    )
    expect(r).toEqual([
      { type: 'text_delta', text: 'ok' },
      { type: 'done', finishReason: 'stop' },
    ])
  })

  it('cancels the underlying stream when a consumer stops early', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"a":1}\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    const iterator = sseEvents(stream)
    const first = await iterator.next()
    expect(first.done).toBe(false)
    await iterator.return(undefined)
    expect(cancelled).toBe(true)
  })

  it('reports response.incomplete after partial text as an error and never emits done', async () => {
    fetchMock.mockResolvedValue(
      sseResponse(
        sse([
          { type: 'response.output_text.delta', delta: 'half' },
          { type: 'response.incomplete', response: { error: { message: 'max_output_tokens' } } },
        ]),
      ),
    )
    const events = await withTimeout(
      collect(
        openAIResponsesAdapter.stream(
          {
            model: 'm',
            messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
          },
          responsesCfg,
        ) as AsyncGenerator<StreamEvent>,
      ),
    )
    expect(events.some((e) => e.type === 'error')).toBe(true)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })
})

describe('provider request guards', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  const emptyAssistant: Message = {
    id: 'a1',
    role: 'assistant',
    parts: [{ type: 'reasoning', text: 'thinking only' }],
    createdAt: 0,
  }
  const messages: Message[] = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 },
    emptyAssistant,
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: '继续' }], createdAt: 0 },
  ]

  it('drops reasoning-only/empty assistant rows instead of sending content:null or content:[]', async () => {
    fetchMock.mockResolvedValue(sseResponse('data: [DONE]\n\n'))
    await collect(
      openAIChatAdapter.stream({ model: 'm', messages }, chatCfg) as AsyncGenerator<StreamEvent>,
    )
    const openaiBody = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body))
    expect(openaiBody.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'user', content: '继续' },
    ])

    fetchMock.mockResolvedValue(
      sseResponse(sse([{ type: 'message_stop' }])),
    )
    await collect(
      anthropicAdapter.stream({ model: 'm', messages }, anthropicCfg) as AsyncGenerator<StreamEvent>,
    )
    const anthropicBody = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body))
    expect(anthropicBody.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'text', text: '继续' }] },
    ])
  })

  it('maps or drops provider native tools per protocol instead of sending provider: names', async () => {
    const req: ChatRequest = {
      model: 'm',
      messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
      tools: [
        { name: 'provider:deepseek_web_search', description: '', parameters: {}, providerTool: { type: 'deepseek_web_search' } },
        { name: 'provider:web_search_preview', description: '', parameters: {}, providerTool: { type: 'web_search_preview' } },
        { name: 'normal_tool', description: 'd', parameters: { type: 'object', properties: {} } },
      ],
    }
    fetchMock.mockResolvedValue(sseResponse('data: [DONE]\n\n'))
    await collect(openAIResponsesAdapter.stream(req, responsesCfg) as AsyncGenerator<StreamEvent>)
    const responsesBody = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body))
    expect(responsesBody.tools).toEqual([
      { type: 'web_search_preview' },
      { type: 'function', name: 'normal_tool', description: 'd', parameters: { type: 'object', properties: {} } },
    ])

    fetchMock.mockResolvedValue(sseResponse(sse([{ type: 'message_stop' }])))
    await collect(anthropicAdapter.stream(req, anthropicCfg) as AsyncGenerator<StreamEvent>)
    const anthropicBody = JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body))
    expect(anthropicBody.tools).toEqual([
      { name: 'normal_tool', description: 'd', input_schema: { type: 'object', properties: {} } },
    ])
    expect(JSON.stringify(anthropicBody)).not.toContain('provider:')
    expect(JSON.stringify(responsesBody)).not.toContain('provider:')
  })
})
