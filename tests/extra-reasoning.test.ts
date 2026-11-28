import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import { anthropicAdapter } from '../src/core/providers/anthropic'
import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
import type { ChatRequest, StreamEvent } from '../src/core/types'
import type { ProviderAdapter, ProviderConfig } from '../src/core/providers/types'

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

const req: ChatRequest = {
  model: 'm',
  messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 }],
}

function cfg(protocol: ProviderConfig['protocol']): ProviderConfig {
  return { id: 'p', name: 'p', protocol, baseUrl: 'https://example.test/v1', apiKey: 'k', models: ['m'] }
}

async function collect(adapter: ProviderAdapter, protocol: ProviderConfig['protocol']): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const e of adapter.stream(req, cfg(protocol))) out.push(e)
  return out
}

describe('reasoning deltas', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('maps OpenAI-compatible reasoning_content to reasoning_delta', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { reasoning_content: '先想' } }] },
        { choices: [{ delta: { reasoning_content: '一下' } }] },
        { choices: [{ delta: { content: '答案' }, finish_reason: 'stop' }] },
      ]),
    )
    const out = await collect(openAIChatAdapter, 'openai-chat')
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '先想' })
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '一下' })
    expect(out).toContainEqual({ type: 'text_delta', text: '答案' })
  })

  it('maps Anthropic thinking blocks to reasoning_delta', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '先想' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '一下' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答案' } },
        { type: 'message_stop' },
      ]),
    )
    const out = await collect(anthropicAdapter, 'anthropic')
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '先想' })
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '一下' })
    expect(out).toContainEqual({ type: 'text_delta', text: '答案' })
  })

  it('maps Responses reasoning summary deltas to reasoning_delta', async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        { type: 'response.reasoning_summary_text.delta', delta: '先想' },
        { type: 'response.reasoning_text.delta', delta: '一下' },
        { type: 'response.output_text.delta', delta: '答案' },
        { type: 'response.completed' },
      ]),
    )
    const out = await collect(openAIResponsesAdapter, 'openai-responses')
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '先想' })
    expect(out).toContainEqual({ type: 'reasoning_delta', text: '一下' })
    expect(out).toContainEqual({ type: 'text_delta', text: '答案' })
  })

  it('never sends stored reasoning parts back to the model', async () => {
    let sent = ''
    fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      sent = String(init?.body ?? '')
      return sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])
    })
    const withReasoning: ChatRequest = {
      model: 'm',
      messages: [
        { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 },
        {
          id: 'a',
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: '内部推理不应回传' },
            { type: 'text', text: '答案' },
          ],
          createdAt: 0,
        },
      ],
    }
    for await (const _ of openAIChatAdapter.stream(withReasoning, cfg('openai-chat'))) {
      // drain
    }
    expect(sent).not.toContain('内部推理不应回传')
    expect(sent).toContain('答案')
  })
})