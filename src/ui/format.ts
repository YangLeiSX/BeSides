import { toMillis } from '../core/history-tools'

export function formatTime(ts: number): string {
  if (!ts) return ''
  const ms = toMillis(ts)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function formatDate(ts: number): string {
  if (!ts) return ''
  const d = new Date(toMillis(ts))
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')} ${formatTime(d.getTime())}`
}

/** Days left before the 30-day trash retention window expires. */
export function trashDaysLeft(deletedAt: number): number {
  const expires = toMillis(deletedAt) + 30 * 86_400_000
  return Math.max(0, Math.ceil((expires - Date.now()) / 86_400_000))
}
