import { api, type MemoryOpResult } from './ipc'
import {
  EXTRACT_PROMPT,
  GATEKEEPER_PROMPT,
  MEMORY_TYPES,
  SMART_ADD_BATCH_PROMPT,
  type MemoryType,
} from './memory'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import type { Message } from './types'

export type { MemoryOpResult } from './ipc'

export interface MemoryAction {
  index: number
  action: 'NEW' | 'MERGE' | 'CONFLICT' | 'DELETE' | 'SKIP'
  /** Index into the compact existing-memory list, not a raw id. */
  target?: number
  content?: string
}

export function parseGatekeeper(text: string): boolean {
  const match = text.match(/<user_memory>\s*(true|false)\s*<\/user_memory>/i)
  return match?.[1]?.toLowerCase() === 'true'
}

export function parseExtracted(text: string): Array<{ type: MemoryType; content: string }> {
  const out: Array<{ type: MemoryType; content: string }> = []
  const re = /<item\s+type="([^"]+)"[^>]*>([\s\S]*?)<\/item>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const type = match[1] as MemoryType
    const content = match[2].trim()
    if (MEMORY_TYPES.includes(type) && content) out.push({ type, content })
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
  // A response that never mentions index 0 and stays within 1..itemCount is 1-based.
  const looksOneBased =
    itemCount > 1 &&
    candidates.length > 0 &&
    candidates.every((d) => Number.isInteger(d.index) && d.index >= 1 && d.index <= itemCount)
  const shifted = (looksOneBased ? candidates.map((d) => ({ ...d, index: d.index - 1 })) : candidates)
    .filter(valid)

  // Targets are never re-based: guessing could rewrite the wrong memory, so an
  // out-of-range target is dropped and the decision fails closed.
  return shifted.map((d) => {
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

/** Cheap first stage, also used on its own when the agent already touched memory. */
export async function runMemoryGatekeeper(
  messages: Message[],
  config: ProviderConfig,
  model: string,
): Promise<boolean> {
  if (messages.length === 0) return false
  const gate = await complete(
    GATEKEEPER_PROMPT.replace('{{conversation}}', conversationText(messages)),
    config,
    model,
    256,
    GATEKEEPER_OPTS,
  )
  return parseGatekeeper(gate)
}

/** Compact `{ i, type, content }` list: the model returns `target: i`. */
export function compactMemories(
  existing: Array<Record<string, unknown>>,
): Array<{ i: number; type: string; content: string }> {
  return existing.map((entry, i) => ({
    i,
    type: String(entry.type ?? 'identity'),
    content: String(entry.content ?? ''),
  }))
}

export interface MemoryStore {
  listMemories(): Promise<Array<Record<string, unknown>>>
  applyMemories(ops: Array<Record<string, unknown>>): Promise<MemoryOpResult[]>
}

const NO_REASONING = { reasoning: 'off' as const }
const GATEKEEPER_OPTS = { ...NO_REASONING, label: 'memory-gatekeeper' }
const EXTRACT_OPTS = { ...NO_REASONING, label: 'memory-extract' }
const SMART_ADD_OPTS = { ...NO_REASONING, label: 'memory-smart-add' }

/**
 * Kelivo-style four-stage background pipeline: Gatekeeper -> Extract -> Smart Add
 * -> (Distill is deferred). Every write goes through `memory_apply`, so a stale
 * decision becomes `conflict`/`forbidden` instead of silently duplicating a row.
 */
export async function runMemoryPipeline(
  messages: Message[],
  config: ProviderConfig,
  model: string,
  scope: 'global' | 'assistant' = 'global',
  store: MemoryStore = api,
): Promise<number> {
  if (messages.length === 0) return 0
  const convo = conversationText(messages)

  if (!(await runMemoryGatekeeper(messages, config, model))) return 0

  const existing = (await store.listMemories()).filter((entry) => entry.status === 'active')
  const compact = compactMemories(existing)
  const extracted = parseExtracted(
    await complete(
      EXTRACT_PROMPT.replace('{{existingMemory}}', JSON.stringify(compact)).replace(
        '{{conversation}}',
        convo,
      ),
      config,
      model,
      1024,
      EXTRACT_OPTS,
    ),
  )
  if (extracted.length === 0) return 0

  const decisions = normalizeActions(
    parseActions(
      await complete(
        SMART_ADD_BATCH_PROMPT.replace('{{entriesText}}', JSON.stringify(compact)).replace(
          '{{itemsText}}',
          JSON.stringify(extracted.map((item, index) => ({ index, ...item }))),
        ),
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

  let saved = 0
  for (const decision of decisions) {
    const item = extracted[decision.index]
    if (!item) continue
    const content = (decision.content ?? '').trim() || item.content
    const target = decision.target !== undefined ? existing[decision.target] : undefined
    const targetId = target ? String(target.id ?? '') : ''
    const expectedUpdatedAt =
      target && typeof target.updatedAt === 'number' ? target.updatedAt : undefined

    if (decision.action === 'NEW') {
      const [result] = await store.applyMemories([
        { action: 'add', type: item.type, content, source: 'extracted', scope },
      ])
      if (result?.status === 'applied') saved += 1
      continue
    }
    if (decision.action === 'SKIP') continue
    // MERGE / CONFLICT / DELETE without a valid target must never degrade into
    // "add another copy" — that was the source of parallel, contradictory memories.
    if (!targetId) continue

    if (decision.action === 'MERGE') {
      const [result] = await store.applyMemories([
        {
          action: 'update',
          id: targetId,
          content,
          type: item.type,
          source: 'extracted',
          expectedUpdatedAt,
        },
      ])
      if (result?.status === 'applied') saved += 1
      continue
    }

    if (decision.action === 'DELETE') {
      const [result] = await store.applyMemories([
        { action: 'archive', id: targetId, source: 'extracted', expectedUpdatedAt },
      ])
      if (result?.status === 'applied') saved += 1
      continue
    }

    if (decision.action === 'CONFLICT') {
      const [archived] = await store.applyMemories([
        { action: 'archive', id: targetId, source: 'extracted', expectedUpdatedAt },
      ])
      if (archived?.status !== 'applied') continue
      const [added] = await store.applyMemories([
        {
          action: 'add',
          type: item.type,
          content,
          source: 'extracted',
          scope,
          relatedIds: [targetId],
        },
      ])
      if (added?.status === 'applied') saved += 1
    }
  }
  return saved
}

let pipelineQueue: Promise<unknown> = Promise.resolve()

/**
 * Serialize background memory jobs. Two turns can finish within seconds; without
 * a queue both pipelines read the same snapshot and race on the same rows. The
 * queue keeps them strictly ordered, and `memory_apply` version checks catch any
 * writer that still holds a stale row (manual edits, agent tools).
 */
export function enqueueMemoryPipeline(
  messages: Message[],
  config: ProviderConfig,
  model: string,
  scope: 'global' | 'assistant' = 'global',
  store: MemoryStore = api,
): Promise<number> {
  const snapshot = [...messages]
  const task = pipelineQueue.then(() => runMemoryPipeline(snapshot, config, model, scope, store))
  pipelineQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}
