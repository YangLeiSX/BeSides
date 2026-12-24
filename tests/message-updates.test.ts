import { describe, expect, it } from 'vitest'
import { isAnnotationOnlyUpdate } from '../src/core/message-updates'
import type { Message } from '../src/core/types'

function assistant(id: string, text: string): Message {
  return {
    id,
    role: 'assistant',
    parts: [{ type: 'text', text }],
    createdAt: 1000,
  }
}

function user(id: string, text: string): Message {
  return {
    id,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: 900,
  }
}

describe('isAnnotationOnlyUpdate', () => {
  it('recognizes late evidence annotations on an existing reply', () => {
    const prompt = user('u1', '问题')
    const reply = assistant('a1', '答案')
    const annotated: Message = {
      ...reply,
      whispers: [{ text: '先给结论', evidence: [{ kind: 'user', id: 'u1' }] }],
      memoryRefs: [
        {
          memoryId: 'm1',
          content: '用户偏好中文',
          version: 1,
          date: '2026-12-24',
          validFrom: '2026-12-24',
          validTo: null,
        },
      ],
      sources: [{ kind: 'verified' }],
    }
    expect(isAnnotationOnlyUpdate([prompt, reply], [prompt, annotated])).toBe(true)
  })

  it('recognizes a source-badge-only update', () => {
    const reply = assistant('a1', '答案')
    expect(isAnnotationOnlyUpdate([reply], [{ ...reply, sources: [{ kind: 'inferred' }] }])).toBe(
      true,
    )
  })

  it('is false when messages are identical or empty', () => {
    const reply = assistant('a1', '答案')
    expect(isAnnotationOnlyUpdate([], [])).toBe(false)
    expect(isAnnotationOnlyUpdate([reply], [reply])).toBe(false)
  })

  it('is false when a message is added or removed', () => {
    const prompt = user('u1', '问题')
    const reply = assistant('a1', '答案')
    expect(isAnnotationOnlyUpdate([prompt], [prompt, reply])).toBe(false)
    expect(isAnnotationOnlyUpdate([prompt, reply], [prompt])).toBe(false)
    expect(isAnnotationOnlyUpdate([], [reply])).toBe(false)
  })

  it('is false when reply parts change, including streaming tokens', () => {
    const reply = assistant('a1', '答')
    const grown: Message = {
      ...reply,
      parts: [{ type: 'text', text: '答案' }],
      sources: [{ kind: 'inferred' }],
    }
    expect(isAnnotationOnlyUpdate([reply], [grown])).toBe(false)
  })

  it('is false when identity or creation time changes', () => {
    const reply = assistant('a1', '答案')
    expect(isAnnotationOnlyUpdate([reply], [{ ...reply, id: 'a2' }])).toBe(false)
    expect(isAnnotationOnlyUpdate([reply], [{ ...reply, createdAt: 2000 }])).toBe(false)
    expect(isAnnotationOnlyUpdate([reply], [{ ...reply, kind: 'summary' }])).toBe(false)
  })

  it('is false for a different transcript with the same length', () => {
    expect(isAnnotationOnlyUpdate([assistant('a1', '答案')], [assistant('a2', '答案')])).toBe(
      false,
    )
  })
})
