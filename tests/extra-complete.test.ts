import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { complete } from '../src/core/providers/complete'
import type { ProviderConfig } from '../src/core/providers/types'

function cfg(protocol: ProviderConfig['protocol']): ProviderConfig {
  return { id: 'p', name: 'p', protocol, baseUrl: 'https://x/v1', apiKey: 'k' }
}

async function bodyOf(
  protocol: ProviderConfig['protocol'],
  model: string,
  options?: { reasoning?: 'off' | 'low' | 'medium' | 'high' | 'default' },
): Promise<any> {
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], output_text: 'ok' }), {
      status: 200,
    }),
  )
  await complete('prompt', cfg(protocol), model, 123, options)
  const calls = fetchMock.mock.calls
  return JSON.parse(String((calls[calls.length - 1][1] as RequestInit).body))
}

describe('background completion token parameters', () => {
  beforeEach(() => fetchMock.mockReset())

  it('uses max_completion_tokens for OpenAI reasoning models', async () => {
    const body = await bodyOf('openai-chat', 'o3-mini')
    expect(body.max_completion_tokens).toBe(123)
    expect(body.max_tokens).toBeUndefined()
  })

  it('keeps max_tokens for ordinary OpenAI-compatible models', async () => {
    const body = await bodyOf('openai-chat', 'gpt-4o')
    expect(body.max_tokens).toBe(123)
    expect(body.max_completion_tokens).toBeUndefined()
  })

  it('keeps protocol-specific token fields', async () => {
    expect((await bodyOf('openai-responses', 'gpt-5')).max_output_tokens).toBe(123)
    expect((await bodyOf('anthropic', 'claude-sonnet-4')).max_tokens).toBe(123)
  })

  it('disables thinking for Qwen background jobs', async () => {
    const body = await bodyOf('openai-chat', 'Qwen3.8-Flash-Next', { reasoning: 'off' })
    expect(body.enable_thinking).toBe(false)
  })

  it('does not send reasoning fields to ordinary models', async () => {
    const body = await bodyOf('openai-chat', 'gpt-4o', { reasoning: 'off' })
    expect(body.enable_thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
  })
})
