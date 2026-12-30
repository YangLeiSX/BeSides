/**
 * Time labels for the model. Everything here is a pure function of the stored
 * `createdAt` values, so a label never changes once its message exists: the
 * request prefix stays byte-identical across turns and keeps the prompt cache.
 */
import type { Message } from './types'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** A gap this long is worth saying out loud ("上次" vs "刚才"). */
export const GAP_LABEL_MS = 30 * 60_000

const pad = (n: number) => String(n).padStart(2, '0')

/** Normalize Unix seconds and JavaScript milliseconds to milliseconds. */
export function toMillis(ts: number): number {
  if (!ts) return 0
  return ts > 1e12 ? ts : ts * 1000
}

/** Local calendar day, `YYYY-MM-DD`. Accepts seconds or milliseconds. */
export function formatDay(ts: number): string {
  const ms = toMillis(ts)
  if (!Number.isFinite(ms)) return '未知日期'
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local date, weekday and minute: `2026-12-10 周四 21:30`. */
export function formatStamp(ts: number): string {
  const ms = toMillis(ts)
  if (!Number.isFinite(ms)) return '未知时间'
  const d = new Date(ms)
  return `${formatDay(ms)} ${WEEKDAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Coarse, human gap: minutes under an hour, hours under two days, then days. */
export function formatGap(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `约 ${minutes} 分钟`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `约 ${hours} 小时`
  return `约 ${Math.round(hours / 24)} 天`
}

/** Date range of a summarized prefix: one day, or `A 至 B`. */
export function formatCoverage(from: number, to: number): string {
  const start = formatDay(from)
  const end = formatDay(to)
  return start === end ? start : `${start} 至 ${end}`
}

/** Rough city for common IANA zones. A zone is not a place: this is a hint only. */
const ZONE_CITY: Record<string, string> = {
  'Asia/Shanghai': '上海',
  'Asia/Hong_Kong': '香港',
  'Asia/Macau': '澳门',
  'Asia/Taipei': '台北',
  'Asia/Tokyo': '东京',
  'Asia/Seoul': '首尔',
  'Asia/Singapore': '新加坡',
  'Asia/Bangkok': '曼谷',
  'Asia/Kolkata': '印度',
  'Asia/Dubai': '迪拜',
  'Europe/London': '伦敦',
  'Europe/Paris': '巴黎',
  'Europe/Berlin': '柏林',
  'Europe/Moscow': '莫斯科',
  'Australia/Sydney': '悉尼',
  'Pacific/Auckland': '奥克兰',
  'America/New_York': '纽约',
  'America/Chicago': '芝加哥',
  'America/Los_Angeles': '洛杉矶',
  'America/Toronto': '多伦多',
  'America/Vancouver': '温哥华',
  'America/Sao_Paulo': '圣保罗',
}

/** The system time zone (IANA name), or '' when the runtime cannot say. */
export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    return ''
  }
}

/** Rough city for a time zone, or '' when it is not in the table. */
export function approximateCity(timeZone: string): string {
  return ZONE_CITY[timeZone] ?? ''
}

/** One static system line; empty when there is no city to report. */
export function buildLocationPrompt(city: string): string {
  if (!city) return ''
  return `用户大致所在地：${city}（根据系统时区推断，可能不准确，仅供参考，不要据此断言用户的具体位置）。`
}

/**
 * Prefix each user message with its send time (and the gap since the previous
 * message when it is long). Returns a request-side copy: the stored transcript
 * is not touched. Messages without a real timestamp stay unlabeled.
 */
export function labelUserMessages(messages: Message[]): Message[] {
  let previous = 0
  return messages.map((message) => {
    // Stored timestamps may be Unix seconds (legacy rows) or milliseconds;
    // non-finite values are treated as "no timestamp" instead of leaking NaN.
    const at = Number.isFinite(message.createdAt) ? toMillis(message.createdAt) : 0
    if (!(at > 0)) return message
    const gap = previous > 0 ? at - previous : 0
    previous = at
    if (message.role !== 'user') return message
    const note = gap >= GAP_LABEL_MS ? `，距上一条消息${formatGap(gap)}` : ''
    const label = `[${formatStamp(at)}${note}]\n`
    return { ...message, parts: [{ type: 'text', text: label }, ...message.parts] }
  })
}
