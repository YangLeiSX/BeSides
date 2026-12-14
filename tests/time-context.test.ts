import { describe, expect, it } from 'vitest'
import {
  approximateCity,
  buildLocationPrompt,
  formatCoverage,
  formatDay,
  formatGap,
  formatStamp,
  labelUserMessages,
} from '../src/core/time-context'
import type { Message } from '../src/core/types'

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime()

const user = (id: string, createdAt: number, text = id): Message => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
  createdAt,
})
const assistant = (id: string, createdAt: number, text = id): Message => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
  createdAt,
})

describe('formatStamp / formatDay', () => {
  it('writes local date, Chinese weekday and minute', () => {
    expect(formatStamp(at(2026, 12, 10, 21, 30))).toBe('2026-12-10 周四 21:30')
    expect(formatDay(at(2026, 12, 14))).toBe('2026-12-14')
  })
})

describe('formatGap', () => {
  it('uses minutes, hours, then days', () => {
    expect(formatGap(40 * 60_000)).toBe('约 40 分钟')
    expect(formatGap(5 * 3_600_000)).toBe('约 5 小时')
    expect(formatGap(3 * 86_400_000)).toBe('约 3 天')
  })
})

describe('formatCoverage', () => {
  it('collapses a single day and spans two dates otherwise', () => {
    expect(formatCoverage(at(2026, 12, 8, 9), at(2026, 12, 8, 18))).toBe('2026-12-08')
    expect(formatCoverage(at(2026, 12, 1), at(2026, 12, 8))).toBe('2026-12-01 至 2026-12-08')
  })
})

describe('labelUserMessages', () => {
  it('prefixes each user message with its send time and leaves other roles alone', () => {
    const messages = [user('u1', at(2026, 12, 10, 21, 30)), assistant('a1', at(2026, 12, 10, 21, 31))]
    const [labelled, answer] = labelUserMessages(messages)
    expect(labelled.parts[0]).toEqual({ type: 'text', text: '[2026-12-10 周四 21:30]\n' })
    expect(labelled.parts[1]).toEqual({ type: 'text', text: 'u1' })
    expect(answer).toBe(messages[1])
  })

  it('adds the gap only when it is long enough to matter', () => {
    const messages = [
      user('u1', at(2026, 12, 10, 21, 0)),
      user('u2', at(2026, 12, 10, 21, 10)),
      user('u3', at(2026, 12, 10, 23, 0)),
    ]
    const labels = labelUserMessages(messages).map((m) => (m.parts[0] as { text: string }).text)
    expect(labels[0]).not.toContain('距上一条')
    expect(labels[1]).not.toContain('距上一条')
    expect(labels[2]).toContain('距上一条消息约 2 小时')
  })

  it('never changes an earlier label when later messages are appended', () => {
    const history = [
      user('u1', at(2026, 12, 9, 8, 0)),
      assistant('a1', at(2026, 12, 9, 8, 1)),
      user('u2', at(2026, 12, 12, 19, 0)),
    ]
    const before = labelUserMessages(history)
    const after = labelUserMessages([
      ...history,
      assistant('a2', at(2026, 12, 12, 19, 1)),
      user('u3', at(2026, 12, 14, 10, 0)),
    ])
    expect(after.slice(0, before.length)).toEqual(before)
  })

  it('keeps images and does not mutate the stored transcript', () => {
    const image = { type: 'image' as const, dataUrl: 'data:image/png;base64,AA', mimeType: 'image/png' }
    const messages: Message[] = [{ id: 'u1', role: 'user', parts: [image], createdAt: at(2026, 12, 10) }]
    const snapshot = JSON.stringify(messages)
    const [labelled] = labelUserMessages(messages)
    expect(labelled.parts).toEqual([{ type: 'text', text: '[2026-12-10 周四 00:00]\n' }, image])
    expect(JSON.stringify(messages)).toBe(snapshot)
  })

  it('leaves messages without a real timestamp unlabeled', () => {
    const messages = [user('u1', 0), user('u2', at(2026, 12, 10, 9, 0))]
    const [first, second] = labelUserMessages(messages)
    expect(first).toBe(messages[0])
    expect(second.parts[0]).toEqual({ type: 'text', text: '[2026-12-10 周四 09:00]\n' })
  })
})

describe('approximate location', () => {
  it('maps common IANA zones to a city and leaves unknown zones empty', () => {
    expect(approximateCity('Asia/Shanghai')).toBe('上海')
    expect(approximateCity('America/New_York')).toBe('纽约')
    expect(approximateCity('Atlantis/Nowhere')).toBe('')
    expect(approximateCity('')).toBe('')
  })

  it('writes one hedged line, or nothing without a city', () => {
    expect(buildLocationPrompt('')).toBe('')
    const line = buildLocationPrompt('上海')
    expect(line).toContain('用户大致所在地：上海')
    expect(line).toContain('可能不准确')
  })
})
