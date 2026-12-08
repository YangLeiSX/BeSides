import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import { anthropicAdapter } from '../src/core/providers/anthropic'
import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
import type { ChatRequest } from '../src/core/types'
import type { ProviderAdapter, ProviderConfig } from '../src/core/providers/types'

const messages: ChatRequest['messages'] = [
  { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: 0 },
]

function cfg(protocol: ProviderConfig['protocol']): ProviderConfig {
  return { id: 'p', name: 'p', protocol, baseUrl: 'https://x/v1', apiKey: 'k' }
}

async function bodyOf(adapter: ProviderAdapter, request: ChatRequest, protocol: ProviderConfig['protocol']) {
  fetchMock.mockResolvedValue(
    new Response('data: {"jsonrpc":"2.0"}\n\ndata: [DONE]\n\n', { status: 200 }),
  )
  for await (const _ of adapter.stream(request, cfg(protocol))) {
    // drain
  }
  const init = fetchMock.mock.calls[0][1] as { body: string }
  return JSON.parse(init.body) as Record<string, unknown>
}

describe('model parameters in request bodies', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('uses max_completion_tokens and reasoning_effort for OpenAI reasoning models', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      { model: 'o3-mini', messages, maxTokens: 2000, reasoningEffort: 'low' },
      'openai-chat',
    )
    expect(body.max_completion_tokens).toBe(2000)
    expect(body.max_tokens).toBeUndefined()
    expect(body.reasoning_effort).toBe('low')
  })

  it('maps Qwen thinking effort to enable_thinking and thinking_budget', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      { model: 'Qwen3.8-Flash-Next', messages, maxTokens: 1000, reasoningEffort: 'medium' },
      'openai-chat',
    )
    expect(body.max_tokens).toBe(1000)
    expect(body.enable_thinking).toBe(true)
    expect(body.thinking_budget).toBe(4096)
  })

  it('sends an Anthropic thinking budget and raises max_tokens above it', async () => {
    const body = await bodyOf(
      anthropicAdapter,
      { model: 'claude-sonnet-4', messages, maxTokens: 4000, reasoningEffort: 'high' },
      'anthropic',
    )
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 })
    expect(body.max_tokens).toBe(10240)
  })

  it('sends max_output_tokens and reasoning effort for Responses', async () => {
    const body = await bodyOf(
      openAIResponsesAdapter,
      { model: 'gpt-5', messages, maxTokens: 2000, reasoningEffort: 'medium' },
      'openai-responses',
    )
    expect(body.max_output_tokens).toBe(2000)
    expect(body.reasoning).toEqual({ effort: 'medium' })
  })

  it('leaves the payload untouched when effort is default', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      { model: 'Qwen3.8-Flash-Next', messages, maxTokens: 1000, reasoningEffort: 'default' },
      'openai-chat',
    )
    expect(body.enable_thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.max_tokens).toBe(1000)
  })

  it('never sends the illegal reasoning_effort "off" to OpenAI-compatible APIs', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      { model: 'gpt-4o', messages, maxTokens: 1000, reasoningEffort: 'off' },
      'openai-chat',
    )
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.enable_thinking).toBeUndefined()
  })

  it('turns Qwen thinking off explicitly', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      { model: 'Qwen3-32B', messages, maxTokens: 1000, reasoningEffort: 'off' },
      'openai-chat',
    )
    expect(body.enable_thinking).toBe(false)
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(body.thinking_budget).toBeUndefined()
  })
})