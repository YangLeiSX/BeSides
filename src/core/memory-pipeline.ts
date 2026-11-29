import { api } from './ipc'
import {
  EXTRACT_PROMPT,
  GATEKEEPER_PROMPT,
  MEMORY_TYPES,
  SMART_ADD_BATCH_PROMPT,
  type MemoryEntry,
  type MemoryType,
} from './memory'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import type { Message } from './types'

export interface MemoryAction {
  index: number
  action: 'NEW' | 'MERGE' | 'CONFLICT' | 'SKIP'
  targetId?: string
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
 */
export function normalizeActions(decisions: MemoryAction[], itemCount: number): MemoryAction[] {
  if (itemCount <= 0) return []
  const candidates = decisions.filter((d) => d && typeof d === 'object')
  const valid = (d: MemoryAction) =>
    Number.isInteger(d.index) && d.index >= 0 && d.index < itemCount
  // A response that never mentions index 0 and stays within 1..itemCount is 1-based.
  const looksOneBased =
    itemCount > 1 &&
    candidates.length > 0 &&
    candidates.every((d) => Number.isInteger(d.index) && d.index >= 1 && d.index <= itemCount)
  return (looksOneBased ? candidates.map((d) => ({ ...d, index: d.index - 1 })) : candidates).filter(valid)
}

function conversationText(messages: Message[]): string {
  return messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role}: ${m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')}`)
    .join('\n')
    .slice(-8000)
}

export interface MemoryStore {
  listMemories(): Promise<Array<Record<string, unknown>>>
  saveMemory(entry: Record<string, unknown>): Promise<void>
}

/** Kelivo-style four-stage background pipeline: Gatekeeper -> Extract -> Smart Add -> (Distill is deferred). */
export async function runMemoryPipeline(
  messages: Message[],
  config: ProviderConfig,
  model: string,
  scope: 'global' | 'assistant' = 'global',
  store: MemoryStore = api,
): Promise<number> {
  if (messages.length === 0) return 0
  const convo = conversationText(messages)

  const gate = await complete(
    GATEKEEPER_PROMPT.replace('{{conversation}}', convo),
    config,
    model,
    128,
  )
  if (!parseGatekeeper(gate)) return 0

  const existing = await store.listMemories()
  const extracted = parseExtracted(
    await complete(
      EXTRACT_PROMPT.replace('{{existingMemory}}', JSON.stringify(existing)).replace('{{conversation}}', convo),
      config,
      model,
      512,
    ),
  )
  if (extracted.length === 0) return 0

  const decisions = normalizeActions(
    parseActions(
      await complete(
        SMART_ADD_BATCH_PROMPT.replace('{{entriesText}}', JSON.stringify(existing)).replace(
          '{{itemsText}}',
          JSON.stringify(extracted.map((item, index) => ({ index, ...item }))),
        ),
        config,
        model,
        512,
      ),
    ),
    extracted.length,
  )
  // Fail closed: a malformed Smart Add response must not create duplicates.
  if (decisions.length === 0) return 0

  const existingById = new Map(existing.map((entry) => [String(entry.id ?? ''), entry]))
  const relatedOf = (entry: Record<string, unknown>): string[] => {
    const raw = entry.relatedIds
    if (Array.isArray(raw)) return raw.map(String).filter(Boolean)
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw) as unknown
        return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [raw]
      } catch {
        return [raw]
      }
    }
    return []
  }

  let saved = 0
  for (const decision of decisions) {
    const item = extracted[decision.index]
    if (!item) continue
    if (decision.action !== 'NEW' && decision.action !== 'MERGE' && decision.action !== 'CONFLICT') {
      continue
    }
    const now = Date.now()
    const content = (decision.content ?? '').trim() || item.content
    const targetId = decision.targetId ? String(decision.targetId) : ''
    const target = targetId ? existingById.get(targetId) : undefined
    const saveNew = async (relatedIds: string[]) => {
      const entry: Partial<MemoryEntry> = {
        id: `mem_${now}_${decision.index}_${Math.random().toString(36).slice(2, 8)}`,
        type: item.type,
        content,
        source: 'extracted',
        scope,
        status: 'active',
        relatedIds,
        createdAt: now,
      }
      await store.saveMemory(entry as Record<string, unknown>)
      saved += 1
    }

    if (decision.action === 'MERGE') {
      // A deleted or unknown target must not be resurrected by the UPSERT.
      if (!target) {
        await saveNew([])
        continue
      }
      const merged: Record<string, unknown> = {
        ...target,
        id: target.id,
        type: item.type,
        content,
        scope,
        status: 'active',
        relatedIds: relatedOf(target).filter((id) => id !== targetId),
        createdAt: typeof target.createdAt === 'number' ? target.createdAt : now,
      }
      await store.saveMemory(merged)
      saved += 1
      continue
    }

    if (decision.action === 'CONFLICT' && target) {
      // Keep the old fact for audit, but hide it from the injected profile.
      await store.saveMemory({ ...target, status: 'archived' })
      await saveNew([targetId])
      continue
    }

    await saveNew(target ? [targetId] : [])
  }
  return saved
}
