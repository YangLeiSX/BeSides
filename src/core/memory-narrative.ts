import { api, type LedgerContextView, type LedgerEvidenceRef } from './ipc'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'

/** Model-facing timeline hard caps, mirroring the history tools' 6000/800 budget. */
export const MAX_TIMELINE_CHARS = 6000
export const MAX_TIMELINE_QUOTE_CHARS = 240

function clip(text: string, max: number): string {
  const clean = text.trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** One deterministic timeline row rendered in the review view. */
export interface RecallTimelineItem {
  memoryId: string
  effectiveAt: string
  fromVersion: number
  toVersion: number
  fromContent: string
  toContent: string
  reason: string
  quotes: Array<{ role: string; content: string }>
  events: string[]
}

/**
 * Structured, faithful review of a recall view: viewpoint changes since
 * `as_of` with their reasons, event-layer nodes and quoted original messages.
 * This is always available and never model-generated.
 */
export function buildRecallTimeline(view: LedgerContextView): RecallTimelineItem[] {
  const evidenceById = new Map<string, LedgerEvidenceRef>()
  for (const ref of view.evidence ?? []) evidenceById.set(ref.message_id, ref)
  const eventContent = new Map<string, string>()
  for (const event of view.events ?? []) eventContent.set(event.event_id, event.content)
  return (view.changes ?? []).map((change) => ({
    memoryId: change.memory_id,
    effectiveAt: change.effective_at,
    fromVersion: change.from_version,
    toVersion: change.to_version,
    fromContent: change.from_content,
    toContent: change.to_content,
    reason: change.reason || '修正',
    quotes: change.source_ids
      .map((id) => evidenceById.get(id))
      .filter((ref): ref is LedgerEvidenceRef => Boolean(ref))
      .map((ref) => ({ role: ref.role, content: ref.content })),
    events: change.event_ids.map((id) => eventContent.get(id) ?? id),
  }))
}

/** Plain-text structured timeline fed to the narrative model. */
export function formatRecallTimeline(items: RecallTimelineItem[]): string {
  const text = items
    .map((item, index) => {
      const lines = [
        `#${index + 1} ${item.effectiveAt} 观点 v${item.fromVersion} → v${item.toVersion}：`,
        `旧观点：${clip(item.fromContent, MAX_TIMELINE_CHARS)}`,
        `新观点：${clip(item.toContent, MAX_TIMELINE_CHARS)}`,
        `原因：${clip(item.reason, MAX_TIMELINE_CHARS)}`,
      ]
      for (const event of item.events) lines.push(`相关事件：${clip(event, MAX_TIMELINE_QUOTE_CHARS)}`)
      for (const quote of item.quotes) {
        lines.push(`原文（${quote.role}）：${clip(quote.content, MAX_TIMELINE_QUOTE_CHARS)}`)
      }
      return lines.join('\n')
    })
    .join('\n\n')
  // The narrative prompt must stay bounded even when the recall view carries a
  // full page of changes and long conversation quotes.
  return text.length > MAX_TIMELINE_CHARS ? `${text.slice(0, MAX_TIMELINE_CHARS)}…` : text
}

/** Optional L3 layer: utility-model narrative grounded only in the timeline. */
export async function generateRecallNarrative(
  timeline: string,
  config: ProviderConfig,
  model: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const text = timeline.trim()
  if (!text) return ''
  // Prompt policy is owned by the ledger; the host only executes the call.
  const prompt = await api.memoryLedgerNarrativePrompt(text)
  if (!prompt) return ''
  const raw = await complete(prompt, config, model, 700, {
    reasoning: 'off',
    label: 'memory-narrative',
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return raw.trim()
}
