import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import type { ProviderConfig } from '../src/core/providers/types'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest, Message } from '../src/core/types'

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
  models: ['m'],
}

function okResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

const msg = (m: Pick<Message, 'role' | 'parts'> & Partial<Message>): Message => ({
  id: 'x',
  createdAt: 0,
  ...m,
})

async function bodyFor(messages: Message[], extra: Partial<ChatRequest> = {}): Promise<any> {
  const req: ChatRequest = { model: 'm', messages, ...extra }
  for await (const _ of openAIChatAdapter.stream(req, cfg)) {
    // drain the stream so the fetch call definitely happened
  }
  callCount += 1
  const call = fetchMock.mock.calls[0]
  expect(call[0]).toBe('https://example.test/v1/chat/completions')
  return JSON.parse(String((call[1] as RequestInit).body))
}

let callCount = 0

describe('openai-chat message conversion', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    callCount = 0
    fetchMock.mockResolvedValue(okResponse())
  })

  it('converts system, user, assistant tool_call and tool_result parts', async () => {
    const body = await bodyFor([
      msg({ role: 'system', parts: [{ type: 'text', text: 'be brief' }] }),
      msg({ role: 'user', parts: [{ type: 'text', text: 'weather?' }] }),
      msg({
        role: 'assistant',
        parts: [
          { type: 'text', text: 'checking ' },
          { type: 'tool_call', id: 'c1', name: 'get_weather', args: { city: 'Paris' } },
        ],
      }),
      msg({
        role: 'tool',
        parts: [{ type: 'tool_result', id: 'c1', name: 'get_weather', content: 'sunny' }],
      }),
    ])
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: 'checking ',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
    ])
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('temperature')
  })

  it('emits content:null for an assistant with only tool calls and serialises missing args as {}', async () => {
    const body = await bodyFor([
      msg({
        role: 'assistant',
        parts: [
          { type: 'tool_call', id: 'a', name: 'f', args: undefined },
          { type: 'tool_call', id: 'b', name: 'g', args: { n: 2 } },
        ],
      }),
    ])
    expect(body.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'g', arguments: '{"n":2}' } },
        ],
      },
    ])
  })

  it('emits one tool message per tool_result part and concatenates user text parts', async () => {
    const body = await bodyFor([
      msg({
        role: 'user',
        parts: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
          { type: 'tool_call', id: 'ignored', name: 'x', args: {} },
        ],
      }),
      msg({
        role: 'tool',
        parts: [
          { type: 'tool_result', id: 'r1', name: 'x', content: 'one' },
          { type: 'tool_result', id: 'r2', name: 'y', content: 'two', isError: true },
        ],
      }),
    ])
    expect(body.messages).toEqual([
      { role: 'user', content: 'ab' },
      { role: 'tool', tool_call_id: 'r1', content: 'one' },
      { role: 'tool', tool_call_id: 'r2', content: 'two' },
    ])
  })

  it('serialises tools, temperature 0 and maxTokens, defaulting empty descriptions', async () => {
    const body = await bodyFor([msg({ role: 'user', parts: [{ type: 'text', text: 'hi' }] })], {
      tools: [
        { name: 'with_desc', description: 'd', parameters: { type: 'object' } },
        { name: 'no_desc', parameters: {} },
      ],
      temperature: 0,
      maxTokens: 10,
    })
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'with_desc', description: 'd', parameters: { type: 'object' } },
      },
      { type: 'function', function: { name: 'no_desc', description: '', parameters: {} } },
    ])
    expect(body.temperature).toBe(0)
    expect(body.max_tokens).toBe(10)
    expect(body.stream).toBe(true)
    expect(callCount).toBe(1)
  })
})
