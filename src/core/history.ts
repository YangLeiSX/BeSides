import { chunkText, embedTexts, type EmbeddingConfig } from './kb'
import { api, type HistoryHit } from './ipc'

export interface MergedHistoryHit extends HistoryHit {
  /** Reciprocal-rank-fusion score; only used for ordering. */
  score: number
  sources: Array<'keyword' | 'semantic'>
}

const RRF_K = 60

function dedupeByMessage(hits: HistoryHit[]): HistoryHit[] {
  const seen = new Set<string>()
  const out: HistoryHit[] = []
  for (const hit of hits) {
    const key = `${hit.convId}/${hit.msgId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(hit)
  }
  return out
}

/**
 * Reciprocal rank fusion: a message that both the keyword index and the vector
 * index rank highly should beat a message that only one of them likes.
 */
export function mergeHistoryHits(
  keyword: HistoryHit[],
  semantic: HistoryHit[],
  limit = 50,
): MergedHistoryHit[] {
  const merged = new Map<string, MergedHistoryHit>()
  const add = (hits: HistoryHit[], source: 'keyword' | 'semantic') => {
    dedupeByMessage(hits).forEach((hit, rank) => {
      const key = `${hit.convId}/${hit.msgId}`
      const contribution = 1 / (RRF_K + rank + 1)
      const existing = merged.get(key)
      if (existing) {
        existing.score += contribution
        if (!existing.sources.includes(source)) existing.sources.push(source)
        return
      }
      merged.set(key, { ...hit, score: contribution, sources: [source] })
    })
  }
  add(keyword, 'keyword')
  add(semantic, 'semantic')
  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
}

/**
 * Semantic hits are cosine scores, and an embedding model gives every unrelated
 * chunk a middling score. Keep only the strong band: a fixed floor plus a margin
 * below the best hit, otherwise one vague query floods the result list.
 *
 * The defaults are tuned for bge-m3's cosine distribution; a different embedding
 * model would need its own floor/margin (reindexing happens automatically when
 * the model changes, but the threshold here does not).
 */
export function filterSemanticHits(
  hits: HistoryHit[],
  minScore = 0.45,
  margin = 0.12,
): HistoryHit[] {
  if (hits.length === 0) return []
  const best = hits[0].score
  const cutoff = Math.max(minScore, best - margin)
  return hits.filter((hit) => hit.score >= cutoff)
}

export interface HistoryGroup {
  convId: string
  title: string
  archived: boolean
  updatedAt: number
  items: MergedHistoryHit[]
}

/** Group time-ordered hits per conversation, keeping the best hit first. */
export function groupHistoryHits(hits: MergedHistoryHit[]): HistoryGroup[] {
  const groups = new Map<string, HistoryGroup>()
  for (const hit of hits) {
    const group = groups.get(hit.convId)
    if (group) {
      group.items.push(hit)
      continue
    }
    groups.set(hit.convId, {
      convId: hit.convId,
      title: hit.title,
      archived: hit.archived,
      updatedAt: hit.updatedAt,
      items: [hit],
    })
  }
  // A title match is only worth a row when no message matched, otherwise the
  // conversation header already shows the same text.
  for (const group of groups.values()) {
    if (group.items.length > 1 && group.items.some((item) => item.role !== 'title')) {
      group.items = group.items.filter((item) => item.role !== 'title')
    }
  }
  return [...groups.values()]
}

export interface HighlightPart {
  text: string
  hit: boolean
}

/** Split text into plain and matched segments for <mark> rendering. */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (terms.length === 0) return [{ text, hit: false }]
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts: HighlightPart[] = []
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > cursor) parts.push({ text: text.slice(cursor, index), hit: false })
    parts.push({ text: match[0], hit: true })
    cursor = index + match[0].length
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts.length > 0 ? parts : [{ text, hit: false }]
}

let running = false

export interface IndexResult {
  processed: number
  remaining: boolean
}

/**
 * Embed messages that have no vector yet (or whose text changed). Runs in the
 * background: keyword search keeps working when the embedding endpoint is down.
 */
export async function indexHistory(
  cfg: EmbeddingConfig,
  maxMessages = 40,
): Promise<IndexResult> {
  const model = cfg.model.trim()
  if (running || !model || !cfg.baseUrl.trim()) return { processed: 0, remaining: false }
  running = true
  let processed = 0
  try {
    for (let round = 0; round < 3; round += 1) {
      const pending = await api.historyIndexPending(model, maxMessages)
      if (pending.length === 0) return { processed, remaining: false }
      const chunked = pending.map((msg) => chunkText(msg.text))
      const flat = chunked.flat()
      if (flat.length > 0) {
        const vectors = await embedTexts(flat, cfg)
        let cursor = 0
        for (let i = 0; i < pending.length; i += 1) {
          const texts = chunked[i]
          const embeddings = vectors.slice(cursor, cursor + texts.length)
          cursor += texts.length
          if (texts.length === 0) continue
          const written = await api.historyPutEmbeddings(
            pending[i].convId,
            pending[i].msgId,
            model,
            pending[i].hash,
            texts,
            embeddings,
          )
          // A write racing with an edit carries a stale hash and is dropped; do not
          // count it as progress.
          if (written > 0) processed += 1
        }
      }
      if (pending.length < maxMessages) return { processed, remaining: false }
    }
    return { processed, remaining: true }
  } finally {
    running = false
  }
}