import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { getEmbeddingHealth, resetEmbeddingHealth } from '../src/core/embedding-health'
import { probeEmbedding } from '../src/core/kb'

const cfg = { baseUrl: 'https://embed.test/v1', apiKey: 'k', model: 'bge-m3' }

describe('embedding probe', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    resetEmbeddingHealth()
  })

  it('reports a successful round trip with vector dimensions', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] }), {
        status: 200,
      }),
    )
    const result = await probeEmbedding(cfg)
    expect(result).toMatchObject({ ok: true, dimensions: 3 })
    expect(typeof result.latencyMs).toBe('number')
    expect(getEmbeddingHealth()).toMatchObject({ kind: 'ok', dimensions: 3 })
  })

  it('reports an HTTP failure and records it for the settings status', async () => {
    fetchMock.mockResolvedValue(new Response('unauthorized', { status: 401 }))
    const result = await probeEmbedding(cfg)
    expect(result.ok).toBe(false)
    expect(result.httpStatus).toBe(401)
    expect(result.error).toContain('HTTP 401')
    expect(getEmbeddingHealth()).toMatchObject({ kind: 'error', httpStatus: 401 })
  })
})
