import { describe, expect, it } from 'vitest'
import { chunkText, cosineSimilarity } from '../src/core/kb'

describe('chunkText edge cases', () => {
  it('clamps the step to 1 when overlap is larger than maxSize', () => {
    const chunks = chunkText('abcdefghij', 3, 5)
    expect(chunks).toEqual(['abc', 'bcd', 'cde', 'def', 'efg', 'fgh', 'ghi', 'hij'])
    expect(chunks.every((c) => c.length <= 3)).toBe(true)
    expect(new Set(chunks).size).toBe(chunks.length)
  })

  it('clamps the step to 1 when overlap equals maxSize', () => {
    expect(chunkText('abcde', 3, 3)).toEqual(['abc', 'bcd', 'cde'])
  })

  it('handles single-character input and whitespace-only input', () => {
    expect(chunkText('x')).toEqual(['x'])
    expect(chunkText('x', 1, 0)).toEqual(['x'])
    expect(chunkText(' ')).toEqual([])
    expect(chunkText(' ', 1, 0)).toEqual([])
  })

  it('keeps BMP unicode text intact and lossless across chunks', () => {
    expect(chunkText('你好世界', 2, 0)).toEqual(['你好', '世界'])
    const text = 'café—你好مرحبا'
    const chunks = chunkText(text, 3, 0)
    expect(chunks.join('')).toBe(text)
    expect(chunks.every((c) => c.length <= 3)).toBe(true)
    // with overlap the first chunk plus every chunk's tail reconstructs the source
    const overlapped = chunkText(text, 3, 1)
    expect(overlapped.every((c) => c.length <= 3)).toBe(true)
    expect(overlapped[0]).toBe(text.slice(0, 3))
  })
})

describe('cosineSimilarity edge cases', () => {
  it('returns 0 when either vector is all zeros or empty', () => {
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0)
    expect(cosineSimilarity([1, 2], [0, 0])).toBe(0)
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
    expect(cosineSimilarity([], [1])).toBe(0)
  })

  it('returns -1 for opposite vectors and 0 for mixed opposing signs', () => {
    expect(cosineSimilarity([-1, 0], [1, 0])).toBeCloseTo(-1)
    expect(cosineSimilarity([1, 2], [-2, -4])).toBeCloseTo(-1)
    expect(cosineSimilarity([-3, 4], [3, -4])).toBeCloseTo(-1)
    expect(cosineSimilarity([1, -1], [1, 1])).toBeCloseTo(0)
  })

  it('handles negative components that partially cancel', () => {
    expect(cosineSimilarity([1, -2, 3], [-1, 2, 3])).toBeCloseTo((-1 - 4 + 9) / (Math.sqrt(14) * Math.sqrt(14)))
  })
})
