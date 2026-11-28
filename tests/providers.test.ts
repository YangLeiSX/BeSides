import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { anthropicAdapter } from '../src/core/providers/anthropic'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

function sseResponse(events: unknown[]): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
  models: ['m'],
}
const req: ChatRequest = {
  model: 'm',
  messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
}

async function collect(gen: AsyncGenerator<unknown>) {
  const out: unknown[] = []
  for await (const e of gen) out.push(e)
  return out
}

describe('provider adapters', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('openai-chat emits text deltas and tool calls', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { content: 'Hel' } }] },
        { choices: [{ delta: { content: 'lo' } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'c1', function: { name: 'get', arguments: '{"x":1}' } }],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]),
    )
    const out = await collect(openAIChatAdapter.stream(req, cfg))
    expect(out).toContainEqual({ type: 'text_delta', text: 'Hel' })
    expect(out).toContainEqual({ type: 'text_delta', text: 'lo' })
    expect(out).toContainEqual({ type: 'tool_call', id: 'c1', name: 'get', args: { x: 1 } })
    expect(out).toContainEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('anthropic emits text and tool_use on message_stop', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 't1', name: 'search', input: {} },
        },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"a"}' } },
        { type: 'message_stop' },
      ]),
    )
    const out = await collect(anthropicAdapter.stream(req, { ...cfg, protocol: 'anthropic' }))
    expect(out).toContainEqual({ type: 'text_delta', text: '你好' })
    expect(out).toContainEqual({ type: 'tool_call', id: 't1', name: 'search', args: { q: 'a' } })
  })

  it('reports HTTP errors as error events', async () => {
    fetchMock.mockResolvedValue(new Response('bad', { status: 401 }))
    const out = await collect(openAIChatAdapter.stream(req, cfg))
    expect(out[0]).toMatchObject({ type: 'error' })
    expect(JSON.stringify(out[0])).toContain('401')
  })
})
