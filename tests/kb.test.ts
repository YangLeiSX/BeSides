import { describe, expect, it } from 'vitest'
import { chunkText } from '../src/core/kb'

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
