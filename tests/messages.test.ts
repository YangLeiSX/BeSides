import { describe, expect, it } from 'vitest'
import { normalizeUserTurns } from '../src/core/messages'
import type { Message } from '../src/core/types'

const message = (id: string, role: Message['role'], parts: Message['parts']): Message => ({
  id,
  role,
  parts,
  createdAt: 0,
})

const text = (value: string) => ({ type: 'text' as const, text: value })

describe('normalizeUserTurns', () => {
  it('merges adjacent user turns and keeps the first id', () => {
    const messages = [
      message('u1', 'user', [text('first')]),
      message('u2', 'user', [text('second')]),
      message('a1', 'assistant', [text('answer')]),
    ]
    const next = normalizeUserTurns(messages)
    expect(next).toHaveLength(2)
    expect(next[0]).toMatchObject({ id: 'u1', role: 'user' })
    expect(next[0].parts).toEqual([text('first'), text('second')])
    expect(next[1]).toBe(messages[2])
  })

  it('merges images with text in order', () => {
    const image = {
      type: 'image' as const,
      dataUrl: 'data:image/png;base64,AA',
      mimeType: 'image/png',
    }
    const messages = [
      message('u1', 'user', [text('look')]),
      message('u2', 'user', [image]),
    ]
    expect(normalizeUserTurns(messages)[0].parts).toEqual([text('look'), image])
  })

  it('leaves an alternating transcript untouched', () => {
    const messages = [
      message('u1', 'user', [text('a')]),
      message('a1', 'assistant', [text('b')]),
      message('u2', 'user', [text('c')]),
    ]
    expect(normalizeUserTurns(messages)).toEqual(messages)
  })

  it('does not merge other adjacent roles', () => {
    const messages = [
      message('t1', 'tool', [text('a')]),
      message('t2', 'tool', [text('b')]),
    ]
    expect(normalizeUserTurns(messages)).toEqual(messages)
  })

  it('does not mutate the stored transcript', () => {
    const messages = [
      message('u1', 'user', [text('a')]),
      message('u2', 'user', [text('b')]),
    ]
    normalizeUserTurns(messages)
    expect(messages).toHaveLength(2)
    expect(messages[1].parts).toEqual([text('b')])
  })

  it('handles an empty transcript', () => {
    expect(normalizeUserTurns([])).toEqual([])
  })
})
