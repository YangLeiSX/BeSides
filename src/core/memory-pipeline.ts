import { api } from './ipc'
import { EXTRACT_PROMPT, GATEKEEPER_PROMPT, SMART_ADD_BATCH_PROMPT } from './memory'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import type { Message } from './types'

export interface MemoryAction {
  index: number
  action: 'NEW' | 'SUPPORT' | 'CONTRADICT' | 'SKIP'
  /** Index into the compact existing-memory list, not a raw id. */
  target?: number
  content?: string
}

export function parseGatekeeper(text: string): boolean {
  const match = text.match(/<user_memory>\s*(true|false)\s*<\/user_memory>/i)
  return match?.[1]?.toLowerCase() === 'true'
}

/** Accepts `<item>…</item>` and tolerates a legacy `type="…"` attribute. */
export function parseExtracted(text: string): Array<{ content: string }> {
  const out: Array<{ content: string }> = []
  const re = /<item(?:\s+type="[^"]*")?[^>]*>([\s\S]*?)<\/item>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const content = match[1].trim()
    if (content) out.push({ content })
  }
  return out.slice(0, 10)
}

export function parseActions(text: string): MemoryAction[] {
  const match = text.match(/\[[\s\S]*\]/)
  if (!match) return []
  try {
    const parsed = JSON.parse(match[0]) as MemoryAction[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Repair model output: some models answer with 1-based indices. Invalid or
 * empty decisions are dropped rather than defaulting every item to NEW, which
 * would silently duplicate memories when the model response is malformed.
 * `target` indexes the existing list and gets the same 1-based repair.
 */
export function normalizeActions(
  decisions: MemoryAction[],
  itemCount: number,
  entryCount = 0,
): MemoryAction[] {
  if (itemCount <= 0) return []
  const candidates = decisions.filter((d) => d && typeof d === 'object')
  const valid = (d: MemoryAction) =>
    Number.isInteger(d.index) && d.index >= 0 && d.index < itemCount
  // Repair 1-based output only when the response is an exact permutation of
  // 1..itemCount. A sparse response (e.g. only indexes 1 and 2 of 3) is
  // ambiguous and is kept as-is instead of silently shifting the wrong items.
  const looksOneBased =
    itemCount > 1 &&
    candidates.length === itemCount &&
    candidates.every((d) => Number.isInteger(d.index) && d.index >= 1 && d.index <= itemCount) &&
    new Set(candidates.map((d) => d.index)).size === itemCount
  if (looksOneBased) {
    return candidates
      .map((d) => ({
        ...d,
        index: d.index - 1,
        // In 1-based mode the target list is 1-based too; an out-of-range or 0
        // target is dropped rather than rewriting the wrong memory.
        target:
          Number.isInteger(d.target) &&
          (d.target as number) >= 1 &&
          (d.target as number) <= entryCount
            ? (d.target as number) - 1
            : undefined,
      }))
      .filter(valid)
  }

  // Targets are never re-based in 0-based mode: guessing could rewrite the
  // wrong memory, so an out-of-range target is dropped and fails closed.
  return candidates.filter(valid).map((d) => {
    if (!Number.isInteger(d.target)) return { ...d, target: undefined }
    const target = d.target as number
    return { ...d, target: target >= 0 && target < entryCount ? target : undefined }
  })
}

function conversationText(messages: Message[]): string {
  return messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role}: ${m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}`)
    .join('\n')
    .slice(-8000)
}

/** Only the latest user turn (plus its replies) is extracted/cited per run. */
export function latestTurn(messages: Message[]): Message[] {
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      lastUser = i
      break
    }
  }
  return lastUser >= 0 ? messages.slice(lastUser) : messages
}

const UNSAFE_MEMORY_CONTENT_RE =
  /[\u200b-\u200f\u202a-\u202e\u2060\ufeff<>`]|(?:密码|口令|密钥|私钥|访问凭据|身份证|银行卡|令牌)(?!学)(?:是|为|[:：])|(?:api[_ -]?key|password|passwd|access[_ -]?key|bearer|authorization|private key|secret|cookie|token)\s*(?:is|[:=])|sk-[a-z0-9]{4,}|:\/\/|\/Users\/|\/home\/|[a-z]:\\|[\w.-]+@[\w.-]+\.[a-z]+/i

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true
    }
  }
  return false
}

const TRANSIENT_TASK_RE =
  /待办事项|待办清单|任务进度|执行进度|执行状态|下一步计划|尚未完成|未完成的?任务|remaining\s+(?:tasks?|items?)|task\s+(?:progress|status)|in[- ]progress/i

/**
 * Conservative post-extraction guard: drop credentials, paths, invisible
 * characters, prompt-markup characters and turn-local task state before they
 * become long-term candidates. Mirrors the model-facing prompt so a
 * hallucinated or injected item cannot bypass it.
 */
export function isMemoryContentAllowed(content: string): boolean {
  const text = content.trim()
  if (text.length < 2 || text.length > 1000) return false
  if (hasControlChars(text)) return false
  return !UNSAFE_MEMORY_CONTENT_RE.test(text) && !TRANSIENT_TASK_RE.test(text)
}

/** Single-pass template fill so inserted content cannot trigger later keys. */
export function fillPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (token, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : token,
  )
}

/** Cheap first stage, also used on its own when the agent already touched memory. */
export async function runMemoryGatekeeper(
  messages: Message[],
  config: ProviderConfig,
  model: string,
): Promise<boolean> {
  if (messages.length === 0) return false
  const gate = await complete(
    fillPrompt(GATEKEEPER_PROMPT, { conversation: conversationText(messages) }),
    config,
    model,
    256,
    GATEKEEPER_OPTS,
  )
  return parseGatekeeper(gate)
}

/** Compact `{ i, content }` list: the model returns `target: i`. */
export function compactMemories(
  existing: Array<Record<string, unknown>>,
): Array<{ i: number; content: string }> {
  return existing.map((entry, i) => ({
    i,
    content: String(entry.content ?? ''),
  }))
}

export interface MemoryStore {
  listActiveMemories(): Promise<Array<Record<string, unknown>>>
  proposeMemory(input: {
    content: string
    evidence_ids: string[]
    relations?: Array<{ target_memory_id: string; kind: string }>
    confidence?: number
  }): Promise<{ outcome: string }>
}

const ledgerStore: MemoryStore = {
  listActiveMemories: async () =>
    (await api.memoryLedgerListAll({ status: 'active' })) as unknown as Array<
      Record<string, unknown>
    >,
  proposeMemory: async (input) => api.memoryLedgerPropose(input),
}

const NO_REASONING = { reasoning: 'off' as const }
const GATEKEEPER_OPTS = { ...NO_REASONING, label: 'memory-gatekeeper' }
const EXTRACT_OPTS = { ...NO_REASONING, label: 'memory-extract' }
const SMART_ADD_OPTS = { ...NO_REASONING, label: 'memory-smart-add' }

/**
 * Background extraction pipeline mapped onto the memory ledger's dedicated
 * candidate path: Gatekeeper -> Extract -> Smart Add -> `propose_memory`.
 *
 * Extracted items always become `candidate` memories and never overwrite or
 * archive user-confirmed memories. Supports reinforce the target; conflicts
 * create a candidate with a `contradicts` relation so the UI / recall exposes
 * the pair for user confirmation.
 */
export async function runMemoryPipeline(
  messages: Message[],
  config: ProviderConfig,
  model: string,
  _scope: 'global' | 'assistant' = 'global',
  store: MemoryStore = ledgerStore,
): Promise<number> {
  if (messages.length === 0) return 0
  const turn = latestTurn(messages)
  const convo = conversationText(turn)

  if (!(await runMemoryGatekeeper(turn, config, model))) return 0

  const existing = await store.listActiveMemories()
  const compact = compactMemories(existing)
  const extracted = parseExtracted(
    await complete(
      fillPrompt(EXTRACT_PROMPT, {
        existingMemory: JSON.stringify(compact),
        conversation: convo,
      }),
      config,
      model,
      1024,
      EXTRACT_OPTS,
    ),
  ).filter((item) => isMemoryContentAllowed(item.content))
  if (extracted.length === 0) return 0

  const decisions = normalizeActions(
    parseActions(
      await complete(
        fillPrompt(SMART_ADD_BATCH_PROMPT, {
          entriesText: JSON.stringify(compact),
          itemsText: JSON.stringify(extracted.map((item, index) => ({ index, ...item }))),
        }),
        config,
        model,
        1024,
        SMART_ADD_OPTS,
      ),
    ),
    extracted.length,
    compact.length,
  )
  // Fail closed: a malformed Smart Add response must not create duplicates.
  if (decisions.length === 0) return 0

  // Every candidate must cite immutable conversation evidence ingested by the
  // host's save path. Only the latest turn is cited; messages are stable ids
  // supplied by BeSides.
  const evidenceIds = turn
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.id && m.id !== 'streaming')
    .map((m) => m.id)
  if (evidenceIds.length === 0) return 0

  let saved = 0
  for (const decision of decisions) {
    const item = extracted[decision.index]
    if (!item) continue
    const rawContent = typeof decision.content === 'string' ? decision.content.trim() : ''
    const content = rawContent || item.content
    if (!isMemoryContentAllowed(content)) continue
    const target = decision.target !== undefined ? existing[decision.target] : undefined
    const targetId = target ? String(target.memory_id ?? target.id ?? '') : ''

    if (decision.action === 'SKIP') continue
    try {
      if (decision.action === 'NEW') {
        const result = await store.proposeMemory({
          content,
          evidence_ids: evidenceIds,
          confidence: 0.5,
        })
        if (result.outcome === 'created') saved += 1
        continue
      }
      if (decision.action === 'SUPPORT') {
        if (!targetId) continue
        const result = await store.proposeMemory({
          content,
          evidence_ids: evidenceIds,
          relations: [{ target_memory_id: targetId, kind: 'supports' }],
        })
        if (result.outcome === 'reinforced') saved += 1
        continue
      }
      if (decision.action === 'CONTRADICT') {
        if (!targetId) continue
        const result = await store.proposeMemory({
          content,
          evidence_ids: evidenceIds,
          relations: [{ target_memory_id: targetId, kind: 'contradicts' }],
        })
        if (result.outcome === 'created') saved += 1
        continue
      }
      // Unknown / extracted destructive actions are ignored: only explicit
      // user feedback can archive or forget a user-confirmed memory.
    } catch {
      // Extraction is best-effort; one rejected candidate never blocks the rest.
    }
  }
  return saved
}

let pipelineQueue: Promise<unknown> = Promise.resolve()

/**
 * Serialize background memory jobs. Extracted proposals are candidates, so the
 * queue mainly keeps duplicate proposals from racing across two quick turns.
 */
export function enqueueMemoryPipeline(
  messages: Message[],
  config: ProviderConfig,
  model: string,
  scope: 'global' | 'assistant' = 'global',
  store: MemoryStore = ledgerStore,
): Promise<number> {
  const snapshot = [...messages]
  const task = pipelineQueue.then(() => runMemoryPipeline(snapshot, config, model, scope, store))
  pipelineQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}
