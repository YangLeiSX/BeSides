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
 * Repair model output: some models answer with 1-based indices, and a broken
 * response should never silently drop every extracted fact.
 */
export function normalizeActions(decisions: MemoryAction[], itemCount: number): MemoryAction[] {
  const valid = (d: MemoryAction) =>
    Number.isInteger(d.index) && d.index >= 0 && d.index < itemCount
  // A response that never mentions index 0 and stays within 1..itemCount is 1-based.
  const looksOneBased =
    itemCount > 1 &&
    decisions.length > 0 &&
    decisions.every((d) => Number.isInteger(d.index) && d.index >= 1 && d.index <= itemCount)
  const list = (looksOneBased ? decisions.map((d) => ({ ...d, index: d.index - 1 })) : decisions).filter(valid)
  if (list.length === 0) {
    return Array.from({ length: itemCount }, (_, index) => ({ index, action: 'NEW' as const }))
  }
  return list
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

  let saved = 0
  for (const decision of decisions) {
    const item = extracted[decision.index]
    if (!item || decision.action === 'SKIP') continue
    const now = Date.now()
    const entry: Partial<MemoryEntry> = {
      id: decision.action === 'MERGE' && decision.targetId ? decision.targetId : `mem_${now}_${decision.index}`,
      type: item.type,
      content: decision.content || item.content,
      source: 'extracted',
      scope,
      status: 'active',
      relatedIds: decision.action === 'MERGE' && decision.targetId ? [decision.targetId] : [],
      createdAt: now,
    }
    await store.saveMemory(entry as Record<string, unknown>)
    saved += 1
  }
  return saved
}
