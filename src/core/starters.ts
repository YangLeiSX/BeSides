import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import { toMillis } from './time-context'
import type { Message } from './types'

export interface StarterCandidate {
  id: string
  text: string
  createdAt: number
}

export interface StarterState {
  version: 1
  fingerprint: string
  generatedAt: number
  queue: StarterCandidate[]
  consumed: string[]
  /** Set when the user has consumed the queue below the show count. */
  replenish: boolean
}

export interface StarterStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const STARTERS_KEY = 'besides.starters.v1'
export const STARTERS_IDLE_MS = 60_000
export const STARTERS_TTL_MS = 72 * 60 * 60 * 1000
export const STARTERS_RETRY_MS = 10 * 60 * 1000
export const STARTER_BATCH_SIZE = 6
export const STARTER_SHOW_COUNT = 3
export const MAX_STARTER_CHARS = 24

export const DEFAULT_SUGGESTIONS = [
  '帮我把这个需求拆成任务清单',
  '解释一下 MCP 和普通 API 的区别',
  '用三句话总结今天的会议记录',
] as const

const MAX_MEMORIES = 30
const MEMORY_BUDGET_CHARS = 3000
const MAX_CONVERSATIONS = 6
const MAX_MESSAGES_PER_CONVERSATION = 4
const MAX_MESSAGE_CHARS = 500
const CONVERSATION_BUDGET_CHARS = 6000
const MAX_CONSUMED = 20

function defaultStarterStorage(): StarterStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function emptyStarterState(): StarterState {
  return {
    version: 1,
    fingerprint: '',
    generatedAt: 0,
    queue: [],
    consumed: [],
    replenish: false,
  }
}

function normalizeStored(raw: unknown, now: number): StarterState {
  if (!raw || typeof raw !== 'object') return emptyStarterState()
  const record = raw as Record<string, unknown>
  const queue: StarterCandidate[] = []
  if (Array.isArray(record.queue)) {
    for (const item of record.queue) {
      let text = ''
      let id = ''
      let createdAt = now
      if (typeof item === 'string') {
        text = item
      } else if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>
        text = typeof entry.text === 'string' ? entry.text : ''
        id = typeof entry.id === 'string' ? entry.id : ''
        createdAt =
          typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? entry.createdAt
            : now
      }
      const cleaned = cleanSuggestion(text)
      if (!cleaned) continue
      queue.push({ id: id || `stored-${queue.length}`, text: cleaned, createdAt })
      if (queue.length >= STARTER_BATCH_SIZE) break
    }
  }
  const consumed = Array.isArray(record.consumed)
    ? record.consumed
        .filter((item): item is string => typeof item === 'string')
        .map(cleanSuggestion)
        .filter(Boolean)
        .slice(-MAX_CONSUMED)
    : []
  return {
    version: 1,
    fingerprint: typeof record.fingerprint === 'string' ? record.fingerprint : '',
    generatedAt:
      typeof record.generatedAt === 'number' && Number.isFinite(record.generatedAt)
        ? record.generatedAt
        : 0,
    queue,
    consumed,
    replenish: record.replenish === true,
  }
}

export function loadStarters(
  storage: StarterStorage | null = defaultStarterStorage(),
  now = Date.now(),
): StarterState {
  if (!storage) return emptyStarterState()
  try {
    const raw = storage.getItem(STARTERS_KEY)
    if (!raw) return emptyStarterState()
    return normalizeStored(JSON.parse(raw) as unknown, now)
  } catch {
    return emptyStarterState()
  }
}

export function saveStarters(
  state: StarterState,
  storage: StarterStorage | null = defaultStarterStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(STARTERS_KEY, JSON.stringify(state))
  } catch {
    // Suggestions are a regenerable cache; a full quota must not break chat.
  }
}

/** Strip list markers, labels, quotes and trailing punctuation from model output. */
export function cleanSuggestion(raw: string): string {
  let text = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
  for (let i = 0; i < 3; i += 1) {
    text = text.replace(/^(?:[-*•]|\d+\s*[.、)）])\s*/, '')
    text = text.replace(/^(?:建议|开场白|话题|suggestion|topic)\s*\d*\s*[:：]\s*/i, '')
  }
  for (let i = 0; i < 2; i += 1) {
    text = text.replace(/^["'“”‘’「」『』《》]+|["'“”‘’「」『』《》]+$/g, '')
    text = text.replace(/[。．.!！?？:：;；,，\s]+$/g, '')
  }
  return Array.from(text.replace(/\s+/g, ' ').trim())
    .slice(0, MAX_STARTER_CHARS)
    .join('')
    .trim()
}

/** Comparison key that ignores case, whitespace and punctuation. */
export function suggestionKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s"'“”‘’「」『』《》。，、,.!！?？:：;；…~～()（）[\]【】<>-]/g, '')
}

export interface StarterPromptInput {
  now: number
  memories: Array<Record<string, unknown>>
  conversations: Array<{
    id: string
    title: string
    updatedAt: number
    messages: Message[]
  }>
  avoid: string[]
}

function messageText(message: Message): string {
  return message.parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

export function parseStarterCandidates(raw: string): string[] {
  const source = raw.trim()
  if (!source) return []
  const fenced = source.replace(/```(?:json)?/gi, '').trim()
  let values: unknown[] = []
  const bracketed = /\[[\s\S]*\]/.exec(fenced)?.[0]
  if (bracketed) {
    try {
      const parsed = JSON.parse(bracketed) as unknown
      if (Array.isArray(parsed)) values = parsed
    } catch {
      // Fall through to line parsing for loosely formatted answers.
    }
  }
  if (values.length === 0) {
    values = fenced
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = cleanSuggestion(value)
    const key = suggestionKey(text)
    if (Array.from(text).length < 4 || !key || seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= STARTER_BATCH_SIZE * 2) break
  }
  return out
}

/** Remove defaults, already-consumed suggestions, duplicates and short lines. */
export function filterStarterCandidates(candidates: string[], consumed: string[]): string[] {
  const blocked = new Set(
    [...DEFAULT_SUGGESTIONS, ...consumed].map((text) => suggestionKey(cleanSuggestion(text))),
  )
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of candidates) {
    const text = cleanSuggestion(candidate)
    const key = suggestionKey(text)
    if (Array.from(text).length < 4 || !key || seen.has(key) || blocked.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= STARTER_BATCH_SIZE) break
  }
  return out
}

/**
 * Turn a raw model answer into a fresh batch. Returns null when nothing usable
 * came back so callers can keep the previous queue and back off.
 */
export function applyGeneratedStarters(
  state: StarterState,
  candidates: string[],
  meta: { fingerprint: string; now: number; makeId?: (index: number) => string },
): StarterState | null {
  const accepted = filterStarterCandidates(candidates, state.consumed)
  if (accepted.length === 0) return null
  return {
    version: 1,
    fingerprint: meta.fingerprint,
    generatedAt: meta.now,
    queue: accepted.map((text, index) => ({
      id: meta.makeId?.(index) ?? `starter-${meta.now}-${index}`,
      text,
      createdAt: meta.now,
    })),
    consumed: state.consumed.slice(-MAX_CONSUMED),
    replenish: false,
  }
}

/** Mark a visible candidate as used: drop it and remember it to avoid repeats. */
export function consumeStarter(state: StarterState, text: string): StarterState {
  const key = suggestionKey(cleanSuggestion(text))
  if (!key) return state
  const index = state.queue.findIndex((item) => suggestionKey(item.text) === key)
  const isDefault = DEFAULT_SUGGESTIONS.some(
    (suggestion) => suggestionKey(suggestion) === key,
  )
  if (index < 0 && !isDefault) return state
  const usedText = index >= 0 ? state.queue[index].text : cleanSuggestion(text)
  const queue =
    index >= 0
      ? [...state.queue.slice(0, index), ...state.queue.slice(index + 1)]
      : state.queue
  const consumed = [
    ...state.consumed.filter((item) => suggestionKey(cleanSuggestion(item)) !== key),
    usedText,
  ].slice(-MAX_CONSUMED)
  return { ...state, queue, consumed, replenish: queue.length < STARTER_SHOW_COUNT }
}

/** Up to three queue items, padded with the static defaults when short. */
export function displayStarters(
  state: StarterState,
  enabled = true,
  count = STARTER_SHOW_COUNT,
): string[] {
  if (!enabled) return [...DEFAULT_SUGGESTIONS].slice(0, count)
  const out: string[] = []
  const seen = new Set(state.consumed.map((text) => suggestionKey(cleanSuggestion(text))))
  for (const item of state.queue) {
    const key = suggestionKey(item.text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(item.text)
    if (out.length >= count) return out
  }
  for (const fallback of DEFAULT_SUGGESTIONS) {
    if (out.length >= count) break
    const key = suggestionKey(fallback)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(fallback)
  }
  return out
}

export function needsStarterGeneration(
  state: StarterState,
  fingerprint: string,
  now: number,
): boolean {
  if (!fingerprint) return false
  if (!state.fingerprint || state.fingerprint !== fingerprint) return true
  if (state.generatedAt <= 0 || now - state.generatedAt >= STARTERS_TTL_MS) return true
  return state.replenish
}

/** Remaining backoff for a failed context; a changed context may retry sooner. */
export function starterRetryDelay(
  failure: { fingerprint: string; at: number } | null,
  fingerprint: string,
  now: number,
): number | null {
  if (!failure || now - failure.at >= STARTERS_RETRY_MS) return null
  if (failure.fingerprint && failure.fingerprint !== fingerprint) return null
  return Math.max(STARTERS_IDLE_MS, STARTERS_RETRY_MS - (now - failure.at))
}

function hashString(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16).padStart(8, '0')}:${input.length.toString(16)}`
}

/** Changes whenever a recent conversation or an active memory changes. */
export function starterFingerprint(
  conversations: Array<{ id: string; updatedAt: number }>,
  memories: Array<Record<string, unknown>>,
): string {
  const conv = [...conversations]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    // Same window as the prompt context; changes outside it cannot affect the
    // generated suggestions and must not trigger a regeneration.
    .slice(0, MAX_CONVERSATIONS)
    .map((item) => `${item.id}@${item.updatedAt}`)
    .join('|')
  const mem = memories
    .filter((entry) => (entry.status ?? 'active') === 'active')
    .map((entry) => `${String(entry.id ?? '')}@${String(entry.updatedAt ?? entry.createdAt ?? '')}`)
    .sort()
    .join(',')
  return hashString(`${conv}#${mem}`)
}

function formatLocalDateTime(ts: number): string {
  // Conversation timestamps come from SQLite in Unix seconds while Date.now()
  // is milliseconds; normalize both before formatting.
  const ms = toMillis(ts)
  if (!Number.isFinite(ms)) return '未知时间'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatAgo(now: number, ts: number): string {
  const diff = Math.max(0, now - toMillis(ts))
  if (!Number.isFinite(diff)) return '未知时间'
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

function truncateChars(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : `${chars.slice(0, limit).join('')}…`
}

export const STARTERS_PROMPT = `你是桌面 AI 助手的开场白策划。根据下面的长期记忆和最近对话，推测用户接下来最可能想聊的 6 个话题，并写成用户视角的开场白。

规则：
1. 每条都是用户会直接发出的一条自然中文消息，不超过 24 个字，不加引号、编号或解释。
2. 优先延续尚未完成的任务、待决定的问题、下一步行动，或对最近对话的自然追问；不要重复已经得出结论的内容。
3. 要具体、有信息量，避免“帮我总结一下”这类空泛说法；只依据材料，不要编造不存在的事实。
4. 6 条角度各不相同，且不要与“已用过或已有建议”重复。
5. 只输出 JSON 字符串数组，例如 ["…", "…"]，不要代码块或任何额外文字。

当前时间：{{now}}

{{context}}

已用过或已有建议：
{{avoid}}`

export function buildStartersPrompt(input: StarterPromptInput): string {
  const activeMemories = input.memories
    .filter((entry) => (entry.status ?? 'active') === 'active')
    .slice(0, MAX_MEMORIES)
  const memoryLines: string[] = []
  let memoryChars = 0
  for (const entry of activeMemories) {
    const content = String(entry.content ?? '').replace(/\s+/g, ' ').trim()
    if (!content) continue
    const type = String(entry.type ?? '').trim()
    const line = `- ${type ? `[${type}] ` : ''}${truncateChars(content, 300)}`
    if (memoryChars + line.length > MEMORY_BUDGET_CHARS) break
    memoryLines.push(line)
    memoryChars += line.length + 1
  }

  const conversationBlocks: string[] = []
  let conversationChars = 0
  const recent = [...input.conversations]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS)
  for (const conversation of recent) {
    const lines = conversation.messages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .map((message) => ({ role: message.role, text: messageText(message) }))
      .filter((message) => message.text.length > 0)
      .slice(-MAX_MESSAGES_PER_CONVERSATION)
      .map(
        (message) =>
          `${message.role === 'user' ? '用户' : '助手'}：${truncateChars(message.text.replace(/\s+/g, ' '), MAX_MESSAGE_CHARS)}`,
      )
    if (lines.length === 0) continue
    const block = [
      `### ${conversation.title || '未命名对话'}（最后更新：${formatLocalDateTime(conversation.updatedAt)}，${formatAgo(input.now, conversation.updatedAt)}）`,
      ...lines,
    ].join('\n')
    if (conversationChars + block.length > CONVERSATION_BUDGET_CHARS) break
    conversationBlocks.push(block)
    conversationChars += block.length + 2
  }

  const context = [
    '长期记忆：',
    memoryLines.length > 0 ? memoryLines.join('\n') : '（暂无）',
    '',
    '最近对话：',
    conversationBlocks.length > 0 ? conversationBlocks.join('\n\n') : '（暂无）',
  ].join('\n')

  const avoid: string[] = []
  const seen = new Set<string>()
  for (const text of input.avoid) {
    const cleaned = cleanSuggestion(text)
    const key = suggestionKey(cleaned)
    if (!key || seen.has(key)) continue
    seen.add(key)
    avoid.push(`- ${cleaned}`)
    if (avoid.length >= 20) break
  }

  const values = {
    now: formatLocalDateTime(input.now),
    context,
    avoid: avoid.length > 0 ? avoid.join('\n') : '（无）',
  }
  return STARTERS_PROMPT.replace(
    /\{\{(now|context|avoid)\}\}/g,
    (_match, key: string) => values[key as keyof typeof values],
  )
}

export async function generateStarterCandidates(
  input: StarterPromptInput,
  config: ProviderConfig,
  model: string,
  options: { signal?: AbortSignal } = {},
): Promise<string[]> {
  const raw = await complete(buildStartersPrompt(input), config, model, 512, {
    reasoning: 'off',
    label: 'starters',
    signal: options.signal,
  })
  return parseStarterCandidates(raw)
}
