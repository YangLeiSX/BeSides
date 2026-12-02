import { describe, expect, it } from 'vitest'
import {
  createOutbox,
  dropOutbox,
  enqueue,
  enqueueFront,
  newOutboxItem,
  queuedItems,
  removeQueued,
  shouldFocusRun,
  shouldDrain,
  takeNext,
  type OutboxItem,
} from '../src/core/outbox'

const item = (text: string): OutboxItem => ({
  id: text,
  text,
  images: [],
  createdAt: 0,
})

describe('outbox', () => {
  it('keeps messages in arrival order', () => {
    const outbox = createOutbox()
    enqueue(outbox, 'c1', item('a'))
    enqueue(outbox, 'c1', item('b'))
    expect(queuedItems(outbox, 'c1').map((entry) => entry.text)).toEqual(['a', 'b'])
  })

  it('interrupt puts the new message ahead of the queue', () => {
    const outbox = createOutbox()
    enqueue(outbox, 'c1', item('a'))
    enqueueFront(outbox, 'c1', item('b'))
    expect(queuedItems(outbox, 'c1').map((entry) => entry.text)).toEqual(['b', 'a'])
  })

  it('takeNext removes the head and drops the empty key', () => {
    const outbox = createOutbox()
    enqueue(outbox, 'c1', item('a'))
    enqueue(outbox, 'c1', item('b'))
    expect(takeNext(outbox, 'c1')?.text).toBe('a')
    expect(queuedItems(outbox, 'c1').map((entry) => entry.text)).toEqual(['b'])
    expect(takeNext(outbox, 'c1')?.text).toBe('b')
    expect(outbox.has('c1')).toBe(false)
    expect(takeNext(outbox, 'c1')).toBeUndefined()
  })

  it('removeQueued deletes one item and reports a miss', () => {
    const outbox = createOutbox()
    enqueue(outbox, 'c1', item('a'))
    enqueue(outbox, 'c1', item('b'))
    expect(removeQueued(outbox, 'c1', 'a')).toBe(true)
    expect(queuedItems(outbox, 'c1').map((entry) => entry.text)).toEqual(['b'])
    expect(removeQueued(outbox, 'c1', 'missing')).toBe(false)
    expect(removeQueued(outbox, 'c1', 'b')).toBe(true)
    expect(outbox.has('c1')).toBe(false)
  })

  it('isolates queues per conversation', () => {
    const outbox = createOutbox()
    enqueue(outbox, 'c1', item('a'))
    enqueue(outbox, 'c2', item('b'))
    enqueueFront(outbox, 'c2', item('c'))
    expect(queuedItems(outbox, 'c1').map((entry) => entry.text)).toEqual(['a'])
    expect(queuedItems(outbox, 'c2').map((entry) => entry.text)).toEqual(['c', 'b'])
    dropOutbox(outbox, 'c1')
    expect(queuedItems(outbox, 'c1')).toEqual([])
    expect(queuedItems(outbox, 'c2')).toHaveLength(2)
  })

  it('drains on a natural finish or an interrupt, holds on stop', () => {
    expect(shouldDrain('complete')).toBe(true)
    expect(shouldDrain('interrupt')).toBe(true)
    expect(shouldDrain('stop')).toBe(false)
  })

  it('only focuses a run if its conversation is still active after async preflight', () => {
    expect(shouldFocusRun('c1', 'c1', true)).toBe(true)
    expect(shouldFocusRun('c1', 'c2', true)).toBe(false)
    expect(shouldFocusRun('c1', 'c1', false)).toBe(false)
  })

  it('stamps new items with an id and the attachments', () => {
    const image = { id: 'i', dataUrl: 'data:image/png;base64,AA', mimeType: 'image/png', bytes: 1 }
    const created = newOutboxItem('hello', [image])
    expect(created.id).toBeTruthy()
    expect(created.text).toBe('hello')
    expect(created.images).toEqual([image])
    expect(created.createdAt).toBeGreaterThan(0)
  })
})
