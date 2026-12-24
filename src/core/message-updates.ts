import type { Message } from './types'

/**
 * True when `next` only attaches/updates display-only evidence annotations
 * (whispers, memory refs, source badges) on messages that were already on
 * screen. Callers use this to keep the viewport still: a late annotation must
 * not drag a reader who is already at the end of the reply.
 *
 * Annotation writes spread the prior message, so a display-only update keeps
 * the same `parts` reference. Any change to parts, ids, roles or timestamps is
 * treated as real content growth.
 */
export function isAnnotationOnlyUpdate(previous: Message[], next: Message[]): boolean {
  if (previous.length === 0 || previous.length !== next.length) return false
  let sawAnnotationUpdate = false
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index]
    const after = next[index]
    if (before === after) continue
    if (
      before.id !== after.id ||
      before.role !== after.role ||
      before.kind !== after.kind ||
      before.createdAt !== after.createdAt ||
      before.parts !== after.parts
    ) {
      return false
    }
    sawAnnotationUpdate = true
  }
  return sawAnnotationUpdate
}
