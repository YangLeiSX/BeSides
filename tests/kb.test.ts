import { describe, expect, it } from 'vitest'
import { chunkText, cosineSimilarity, searchChunks } from '../src/core/kb'

describe('chunkText', () => {
  it('respects maxSize and overlap', () => {
    const chunks = chunkText('abcdefghij', 5, 2)
    expect(chunks[0]).toBe('abcde')
    expect(chunks[1]).toBe('defgh')
    expect(chunks[2]).toBe('ghij')
  })

  it('returns empty for empty input', () => {
    expect(chunkText('')).toEqual([])
  })
})

describe('cosineSimilarity', () => {
  it('is 1 for identical vectors and 0 for orthogonal', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0)
  })

  it('returns 0 for dimension mismatch', () => {
    expect(cosineSimilarity([1, 2], [1])).toBe(0)
  })
})

describe('searchChunks', () => {
  it('orders by score desc and respects topK', () => {
    const chunks = [
      { text: 'a', embedding: [1, 0], filename: 'f', chunkIndex: 0 },
      { text: 'b', embedding: [0.9, 0.1], filename: 'f', chunkIndex: 1 },
      { text: 'c', embedding: [0, 1], filename: 'f', chunkIndex: 2 },
    ]
    const out = searchChunks([1, 0], chunks, 2)
    expect(out.map((o) => o.text)).toEqual(['a', 'b'])
  })
})
