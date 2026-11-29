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

let embeddingQueue: Promise<void> = Promise.resolve()

/**
 * All embedding calls go through one queue. The app has several callers
 * (KB import, history backfill, search, memory), and a self-hosted bge-m3
 * deployment drops requests when they arrive concurrently.
 */
export async function embedTexts(texts: string[], cfg: EmbeddingConfig): Promise<number[][]> {
  if (texts.length === 0) return []
  const run = embeddingQueue.then(() => embedTextsNow(texts, cfg))
  embeddingQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function embedTextsNow(texts: string[], cfg: EmbeddingConfig): Promise<number[][]> {
  const fetchFn = await getFetch()
  const url = joinUrl(cfg.baseUrl, 'embeddings')
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
  }
  const batchSize = 50
  const out: number[][] = []
  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize)
    const body = JSON.stringify({ input: batch, model: cfg.model })
    // Self-hosted endpoints occasionally reset the connection; one retry is
    // enough and saves a whole import/backfill from being thrown away.
    let res: Response | null = null
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        res = await fetchFn(url, { method: 'POST', headers, body })
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          res = null
          await delay(600)
          continue
        }
        break
      } catch (e) {
        lastError = e
        res = null
        if (attempt === 0) await delay(600)
      }
    }
    if (!res) {
      throw new Error(
        `embedding 请求失败：${lastError ? String(lastError) : '服务端持续返回错误'}`,
      )
    }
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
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
