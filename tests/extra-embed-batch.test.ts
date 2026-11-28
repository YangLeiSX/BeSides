import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { embedTexts } from '../src/core/kb'

const cfg = { baseUrl: 'https://embed.test/v1', apiKey: 'k', model: 'bge-m3' }

describe('embedTexts batching', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('splits into batches of 50 and preserves index order', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { body?: string }) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] }
      const data = input.map((text, i) => ({ index: i, embedding: [text.length] })).reverse()
      return new Response(JSON.stringify({ data }), { status: 200 })
    })
    const texts = Array.from({ length: 120 }, (_, i) => 'x'.repeat(i + 1))
    const vectors = await embedTexts(texts, cfg)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(vectors).toHaveLength(120)
    expect(vectors[0]).toEqual([1])
    expect(vectors[49]).toEqual([50])
    expect(vectors[119]).toEqual([120])
  })

  it('throws when the server returns fewer vectors than inputs', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }), { status: 200 }))
    await expect(embedTexts(['a', 'b'], cfg)).rejects.toThrow(/返回 1 条/)
  })
})