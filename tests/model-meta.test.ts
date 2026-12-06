import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import {
  describeMetaDetection,
  detectModelMeta,
  fetchModelList,
  inferModelMeta,
  readRemoteMeta,
} from '../src/core/model-meta'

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
    expect(remote).toMatchObject({
      contextWindow: 262144,
      maxOutputTokens: 32768,
      source: 'remote',
      reachability: 'ok',
      remoteFields: ['contextWindow', 'maxOutputTokens'],
    })
    expect(typeof remote.latencyMs).toBe('number')

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'demo' }] }), { status: 200 }))
    const catalog = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-chat' },
      'demo',
    )
    expect(catalog.source).toBe('catalog')
    expect(catalog.contextWindow).toBe(131072)
    expect(catalog).toMatchObject({ reachability: 'ok', fallbackReason: 'no-limits' })
    expect(describeMetaDetection(catalog)).toMatchObject({
      tone: 'warn',
      text: expect.stringContaining('未返回上下文/输出限制'),
    })

    fetchMock.mockRejectedValue(new Error('offline'))
    const offline = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-chat' },
      'Qwen3.8-Flash-Next',
    )
    expect(offline.source).toBe('catalog')
    expect(offline.maxOutputTokens).toBe(32768)
    expect(offline).toMatchObject({ reachability: 'network-error', fallbackReason: 'network-error' })
    expect(describeMetaDetection(offline)).toMatchObject({
      tone: 'danger',
      text: expect.stringContaining('接口不可达'),
    })
  })

  it('reports HTTP failures separately from a working endpoint without limits', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }))
    const auth = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'bad', protocol: 'openai-chat' },
      'demo',
    )
    expect(auth).toMatchObject({
      source: 'catalog',
      reachability: 'http-error',
      httpStatus: 401,
      fallbackReason: 'http-error',
    })
    expect(describeMetaDetection(auth).text).toContain('鉴权失败')

    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))
    const missing = await detectModelMeta(
      { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'anthropic' },
      'demo',
    )
    expect(describeMetaDetection(missing)).toMatchObject({
      tone: 'warn',
      text: expect.stringContaining('无法判断聊天通断'),
    })

    const blank = await detectModelMeta(
      { baseUrl: '', apiKey: 'k', protocol: 'openai-chat' },
      'demo',
    )
    expect(blank).toMatchObject({ reachability: 'skipped', fallbackReason: 'missing-config' })
  })

  it('retries an Anthropic model list with a bearer token when x-api-key is rejected', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (calls.length === 1) return new Response('{}', { status: 401 })
      return new Response(JSON.stringify({ data: [{ id: 'ark-code-latest' }] }), { status: 200 })
    })
    const res = await fetchModelList({
      baseUrl: 'https://ark.example.com/api/plan',
      apiKey: 'ark-key',
      protocol: 'anthropic',
    })
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe('https://ark.example.com/api/plan/v1/models')
    const first = calls[0].init?.headers as Record<string, string>
    expect(first['x-api-key']).toBe('ark-key')
    expect(first.Authorization).toBeUndefined()
    const retry = calls[1].init?.headers as Record<string, string>
    expect(retry['x-api-key']).toBe('ark-key')
    expect(retry.Authorization).toBe('Bearer ark-key')
  })

  it('does not retry a non-Anthropic model list', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }))
    const res = await fetchModelList({
      baseUrl: 'https://x/v1',
      apiKey: 'k',
      protocol: 'openai-chat',
    })
    expect(res.status).toBe(401)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer k')
  })
})