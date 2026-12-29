import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) =>
    base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { resetEmbeddingHealth } from '../src/core/embedding-health'
import { embedTexts } from '../src/core/kb'

const cfg = { baseUrl: 'https://embed.test/v1', apiKey: 'k', model: 'bge-m3' }

function ok(vector: number[], index = 0): Response {
  return new Response(JSON.stringify({ data: [{ index, embedding: vector }] }), { status: 200 })
}

describe('embedTexts timeout', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    resetEmbeddingHealth()
  })

  it('aborts a hung request and releases the serialized queue', async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    await expect(embedTexts(['a'], cfg, { timeoutMs: 25 })).rejects.toThrow(/超时/)

    fetchMock.mockResolvedValueOnce(ok([1, 2]))
    await expect(embedTexts(['b'], cfg, { timeoutMs: 1_000 })).resolves.toEqual([[1, 2]])
  })

  it('times out while queued and skips the stale request', async () => {
    let releaseFirst: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    fetchMock.mockImplementationOnce(async () => {
      await gate
      return ok([9])
    })
    const first = embedTexts(['first'], cfg, { timeoutMs: 1_000 })
    // Let the first call enter the serialized queue before queuing the second.
    await Promise.resolve()
    await Promise.resolve()

    const second = embedTexts(['second'], cfg, { timeoutMs: 20 })
    await expect(second).rejects.toThrow(/超时/)
    releaseFirst()
    await expect(first).resolves.toEqual([[9]])

    fetchMock.mockResolvedValueOnce(ok([3]))
    await expect(embedTexts(['third'], cfg, { timeoutMs: 1_000 })).resolves.toEqual([[3]])
    // The timed-out queued call never reached fetch.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
