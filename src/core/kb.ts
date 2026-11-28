import { getFetch, joinUrl } from './http'

export function chunkText(text: string, maxSize = 1200, overlap = 150): string[] {
  // Operate on Unicode code points so astral characters (emoji, rare CJK) are never split.
  const chars = Array.from(text)
  if (chars.length === 0) return []
  const step = Math.max(1, maxSize - overlap)
  const out: string[] = []
  for (let i = 0; i < chars.length; i += step) {
    const chunk = chars.slice(i, i + maxSize).join('')
    if (chunk.trim()) out.push(chunk)
    if (i + maxSize >= chars.length) break
  }
  return out
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

export interface EmbeddingConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export async function embedTexts(texts: string[], cfg: EmbeddingConfig): Promise<number[][]> {
  if (texts.length === 0) return []
  const fetchFn = await getFetch()
  const batchSize = 50
  const out: number[][] = []
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize)
    const res = await fetchFn(joinUrl(cfg.baseUrl, 'embeddings'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ input: batch, model: cfg.model }),
    })
    if (!res.ok) {
      throw new Error(`embedding HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
    }
    const json = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> }
    const rows = (json.data ?? [])
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((r) => r.embedding ?? [])
    if (rows.length !== batch.length) {
      throw new Error(`embedding 返回 ${rows.length} 条，但请求了 ${batch.length} 条`)
    }
    out.push(...rows)
  }
  return out
}

export interface Scored {
  text: string
  score: number
  filename: string
  chunkIndex: number
}

export function searchChunks(
  queryEmbedding: number[],
  chunks: Array<{ text: string; embedding: number[]; filename: string; chunkIndex: number }>,
  topK = 5,
): Scored[] {
  return chunks
    .map((c) => ({ ...c, score: cosineSimilarity(queryEmbedding, c.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(({ text, score, filename, chunkIndex }) => ({ text, score, filename, chunkIndex }))
}
