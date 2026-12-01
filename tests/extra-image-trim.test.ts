import { describe, expect, it } from 'vitest'

import {
  clampImageTurns,
  IMAGE_KEEP_DEFAULT,
  IMAGE_KEEP_MAX,
  IMAGE_KEEP_MIN,
  trimHistoryImages,
} from '../src/core/images'
import type { Message } from '../src/core/types'

const img = (n: number) => ({
  type: 'image' as const,
  dataUrl: `data:image/webp;base64,${n}`,
  mimeType: 'image/webp',
})

const msg = (id: string, role: Message['role'], parts: Message['parts']): Message => ({
  id,
  role,
  parts,
  createdAt: 0,
})

const userWithImage = (id: string) =>
  msg(id, 'user', [{ type: 'text', text: `问题 ${id}` }, img(1), img(2)])

const imageCount = (m: Message) => m.parts.filter((p) => p.type === 'image').length

describe('trimHistoryImages', () => {
  it('keeps images on the last N image-bearing user messages and strips older ones', () => {
    const messages = [
      userWithImage('u1'),
      msg('a1', 'assistant', [{ type: 'text', text: '回答 1' }]),
      userWithImage('u2'),
      msg('a2', 'assistant', [{ type: 'text', text: '回答 2' }]),
      userWithImage('u3'),
    ]
    const out = trimHistoryImages(messages, 2)
    expect(imageCount(out[0])).toBe(0)
    expect(out[0].parts[0]).toEqual({ type: 'text', text: '问题 u1' })
    expect(imageCount(out[2])).toBe(2)
    expect(imageCount(out[4])).toBe(2)
  })

  it('keeps everything when the budget covers every image message', () => {
    const messages = [userWithImage('u1'), userWithImage('u2'), userWithImage('u3')]
    const out = trimHistoryImages(messages, IMAGE_KEEP_MAX)
    expect(out.every((m) => imageCount(m) === 2)).toBe(true)
  })

  it('clamps 0 (and below) to the minimum, so the current message keeps its images', () => {
    const messages = [userWithImage('u1'), userWithImage('u2')]
    const out = trimHistoryImages(messages, 0)
    expect(imageCount(out[0])).toBe(0)
    expect(imageCount(out[1])).toBe(2)
  })

  it('never touches non-user rows or user rows without images', () => {
    const system = msg('s', 'system', [{ type: 'text', text: 'sys' }])
    const plain = msg('u-plain', 'user', [{ type: 'text', text: '纯文本' }])
    const tool = msg('t', 'tool', [
      { type: 'tool_result', id: 'c1', name: 'x', content: 'r' },
    ])
    const out = trimHistoryImages([system, plain, tool], 1)
    expect(out[0]).toBe(system)
    expect(out[1]).toBe(plain)
    expect(out[2]).toBe(tool)
  })

  it('only counts image-bearing user messages against the budget', () => {
    const messages = [
      userWithImage('u1'),
      msg('u2', 'user', [{ type: 'text', text: '没有图' }]),
      userWithImage('u3'),
    ]
    const out = trimHistoryImages(messages, 1)
    expect(imageCount(out[0])).toBe(0)
    expect(out[1].parts).toHaveLength(1)
    expect(imageCount(out[2])).toBe(2)
  })

  it('returns a new array and never mutates the input', () => {
    const messages = [userWithImage('u1'), userWithImage('u2')]
    const snapshot = JSON.stringify(messages)
    trimHistoryImages(messages, 1)
    expect(JSON.stringify(messages)).toBe(snapshot)
    const out = trimHistoryImages(messages, 1)
    expect(out).not.toBe(messages)
    expect(out[0]).not.toBe(messages[0])
    expect(messages[0].parts.filter((p) => p.type === 'image')).toHaveLength(2)
  })
})

describe('clampImageTurns', () => {
  it('clamps into the documented range', () => {
    expect(IMAGE_KEEP_MIN).toBe(1)
    expect(IMAGE_KEEP_DEFAULT).toBe(2)
    expect(IMAGE_KEEP_MAX).toBe(5)
    expect(clampImageTurns(0)).toBe(IMAGE_KEEP_MIN)
    expect(clampImageTurns(-3)).toBe(IMAGE_KEEP_MIN)
    expect(clampImageTurns(2)).toBe(2)
    expect(clampImageTurns(9)).toBe(IMAGE_KEEP_MAX)
    expect(clampImageTurns(Number.NaN)).toBe(IMAGE_KEEP_DEFAULT)
  })
})
