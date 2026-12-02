/** Per-conversation outbox: messages typed while a run is still generating. */
import type { ImageAttachment } from './images'
import { uid } from './settings'

export interface OutboxItem {
  id: string
  text: string
  images: ImageAttachment[]
  createdAt: number
}

/** Conversation id -> pending items, oldest first. */
export type Outbox = Map<string, OutboxItem[]>

export type DrainReason = 'complete' | 'stop' | 'interrupt'

export function createOutbox(): Outbox {
  return new Map()
}

export function newOutboxItem(text: string, images: ImageAttachment[]): OutboxItem {
  return { id: uid(), text, images, createdAt: Date.now() }
}

export function queuedItems(outbox: Outbox, convId: string): OutboxItem[] {
  return outbox.get(convId) ?? []
}

export function enqueue(outbox: Outbox, convId: string, item: OutboxItem): void {
  outbox.set(convId, [...queuedItems(outbox, convId), item])
}

/** Interrupt sends the new message ahead of anything already waiting. */
export function enqueueFront(outbox: Outbox, convId: string, item: OutboxItem): void {
  outbox.set(convId, [item, ...queuedItems(outbox, convId)])
}

export function takeNext(outbox: Outbox, convId: string): OutboxItem | undefined {
  const list = queuedItems(outbox, convId)
  if (list.length === 0) return undefined
  const [next, ...rest] = list
  if (rest.length > 0) outbox.set(convId, rest)
  else outbox.delete(convId)
  return next
}

export function removeQueued(outbox: Outbox, convId: string, itemId: string): boolean {
  const list = queuedItems(outbox, convId)
  const next = list.filter((item) => item.id !== itemId)
  if (next.length === list.length) return false
  if (next.length > 0) outbox.set(convId, next)
  else outbox.delete(convId)
  return true
}

/** Archive / trash / purge: the conversation's pending messages go with it. */
export function dropOutbox(outbox: Outbox, convId: string): boolean {
  return outbox.delete(convId)
}

/**
 * A natural finish or an explicit interrupt continues the queue. Stop is the
 * user's "hold on" — it must not silently send what they queued.
 */
export function shouldDrain(reason: DrainReason): boolean {
  return reason !== 'stop'
}

/** Re-check focus after async preflight; a user may have switched meanwhile. */
export function shouldFocusRun(targetId: string, activeId: string, requested: boolean): boolean {
  return requested && targetId === activeId
}
