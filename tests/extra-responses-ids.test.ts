import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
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
  protocol: 'openai-responses',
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

describe('responses adapter call_id routing', () => {
  beforeEach(() => fetchMock.mockReset())

  it('uses call_id as the round-trip id, not item_id', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item_id: 'item_1',
          item: { type: 'function_call', call_id: 'call_1', name: 'search', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '{"q":' },
        { type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '"x"}' },
        { type: 'response.function_call_arguments.done', item_id: 'item_1' },
        { type: 'response.completed' },
      ]),
    )
    const out = await collect(openAIResponsesAdapter.stream(req, cfg))
    expect(out).toContainEqual({ type: 'tool_call', id: 'call_1', name: 'search', args: { q: 'x' } })
    expect(out.filter((e) => (e as { type: string }).type === 'done')).toHaveLength(1)
  })

  it('emits an error and no done for response.failed', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([{ type: 'response.failed', response: { status: 'failed', error: { message: 'quota' } } }]),
    )
    const out = await collect(openAIResponsesAdapter.stream(req, cfg))
    expect(out).toContainEqual({ type: 'error', message: 'quota' })
    expect(out.some((e) => (e as { type: string }).type === 'done')).toBe(false)
  })
})
