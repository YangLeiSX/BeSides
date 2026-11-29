import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { detectModelMeta, inferModelMeta, readRemoteMeta } from '../src/core/model-meta'

describe('model metadata', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('infers known families and protocol fallbacks', () => {
    expect(inferModelMeta('Qwen3.8-Flash-Next', 'openai-chat')).toEqual({
      contextWindow: 131072,
      maxOutputTokens: 32768,
      supportsReasoning: true,
    })
    expect(inferModelMeta('Qwen3-32B', 'openai-chat')).toMatchObject({
      maxOutputTokens: 32768,
      supportsReasoning: true,
    })
    expect(inferModelMeta('claude-sonnet-4-20250514', 'anthropic').supportsReasoning).toBe(true)
    expect(inferModelMeta('gpt-5-mini', 'openai-responses')).toMatchObject({
      contextWindow: 400000,
      maxOutputTokens: 128000,
      supportsReasoning: true,
    })
    expect(inferModelMeta('o3-mini', 'openai-chat')).toMatchObject({
      contextWindow: 200000,
      maxOutputTokens: 100000,
      supportsReasoning: true,
    })
    expect(inferModelMeta('my-private-model', 'anthropic')).toMatchObject({
      contextWindow: 200000,
      maxOutputTokens: 8192,
      supportsReasoning: false,
    })
  })

  it('reads common remote metadata shapes', () => {
    expect(readRemoteMeta({ context_length: 262144, max_output_tokens: 32768 })).toEqual({
      contextWindow: 262144,
      maxOutputTokens: 32768,
    })
    expect(
      readRemoteMeta({ top_provider: { context_length: 128000, max_completion_tokens: 16384 } }),
    ).toEqual({ contextWindow: 128000, maxOutputTokens: 16384 })
    expect(readRemoteMeta({ meta: { n_ctx_train: 8192 } })).toEqual({ contextWindow: 8192 })
    expect(readRemoteMeta({ id: 'x' })).toEqual({})
  })

  it('prefers remote limits and falls back to the catalog', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ data: [{ id: 'demo', context_length: 262144, max_output_tokens: 32768 }] }),
        { status: 200 },
      ),
    )
    const remote = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-chat' },
      'demo',
    )
    expect(remote).toMatchObject({ contextWindow: 262144, maxOutputTokens: 32768, source: 'remote' })

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'demo' }] }), { status: 200 }))
    const catalog = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-chat' },
      'demo',
    )
    expect(catalog.source).toBe('catalog')
    expect(catalog.contextWindow).toBe(131072)

    fetchMock.mockRejectedValue(new Error('offline'))
    const offline = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-chat' },
      'Qwen3.8-Flash-Next',
    )
    expect(offline.source).toBe('catalog')
    expect(offline.maxOutputTokens).toBe(32768)
  })
})