import { getFetch, joinUrl } from './http'
import {
  embeddingFingerprint,
  reportEmbeddingFailure,
  reportEmbeddingSuccess,
  setEmbeddingHealth,
} from './embedding-health'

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

export interface EmbedTextsOptions {
  /** Abort the request (including queue wait) after this many milliseconds. */
  timeoutMs?: number
}

function embeddingAbortError(timedOut: boolean, timeoutMs?: number): Error {
  return new Error(
    timedOut ? `embedding 请求超时（${timeoutMs ?? 0}ms）` : 'embedding 请求已取消',
  )
}

/**
 * All embedding calls go through one queue. The app has several callers
 * (history backfill, search, memory), and a self-hosted bge-m3
 * deployment drops requests when they arrive concurrently. An optional
 * timeout aborts the in-flight fetch and releases the queue for later calls.
 */
export async function embedTexts(
  texts: string[],
  cfg: EmbeddingConfig,
  options: EmbedTextsOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return []
  const started = Date.now()
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let timeoutPromise: Promise<never> | undefined
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(embeddingAbortError(true, options.timeoutMs))
      }, options.timeoutMs)
    })
  }
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(embeddingAbortError(timedOut, options.timeoutMs))
    if (controller.signal.aborted) onAbort()
    else controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  // It may reject while this call is still waiting in the queue and nobody has
  // attached the in-task race yet; mark the rejection handled for that window.
  void abortPromise.catch(() => undefined)
  // Wall time includes queue waiting: that is what the user experiences, and
  // every real caller (backfill / search / recall) benefits from the status.
  const task = embeddingQueue.then(async () => {
    if (controller.signal.aborted) {
      throw embeddingAbortError(timedOut, options.timeoutMs)
    }
    try {
      // Race the abort signal inside the queue task too: even a fetch
      // implementation that ignores AbortSignal cannot hold the queue forever.
      const vectors = await Promise.race([
        embedTextsNow(
          texts,
          cfg,
          controller.signal,
          () => timedOut,
          options.timeoutMs,
        ),
        abortPromise,
      ])
      if (controller.signal.aborted) {
        throw embeddingAbortError(timedOut, options.timeoutMs)
      }
      reportEmbeddingSuccess(cfg, Date.now() - started, vectors[0]?.length)
      return vectors
    } catch (e: unknown) {
      reportEmbeddingFailure(cfg, String(e), Date.now() - started)
      throw e
    }
  })
  embeddingQueue = task.then(
    () => undefined,
    () => undefined,
  )
  const run = timeoutPromise ? Promise.race([task, timeoutPromise]) : task
  try {
    return await run
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface EmbeddingProbe {
  ok: boolean
  latencyMs: number
  dimensions?: number
  httpStatus?: number
  error?: string
}

/**
 * Small health check through the same serialized queue as real work — the
 * self-hosted endpoint resets connections under concurrency. A timeout aborts
 * the in-flight request (releasing the queue) and never starts a second one.
 */
export async function probeEmbedding(
  cfg: EmbeddingConfig,
  timeoutMs = 15000,
): Promise<EmbeddingProbe> {
  const started = Date.now()
  setEmbeddingHealth({ kind: 'checking', fingerprint: embeddingFingerprint(cfg), at: started })
  try {
    // The timeout lives inside embedTexts so a hung probe also aborts the
    // fetch and releases the shared embedding queue.
    const vectors = await embedTexts(['ping'], cfg, { timeoutMs })
    return { ok: true, latencyMs: Date.now() - started, dimensions: vectors[0]?.length ?? 0 }
  } catch (e) {
    const error = String(e)
    const match = /HTTP (\d+)/.exec(error)
    const result: EmbeddingProbe = {
      ok: false,
      latencyMs: Date.now() - started,
      httpStatus: match ? Number(match[1]) : undefined,
      error,
    }
    setEmbeddingHealth({
      kind: 'error',
      fingerprint: embeddingFingerprint(cfg),
      source: 'probe',
      error,
      httpStatus: result.httpStatus,
      latencyMs: result.latencyMs,
      at: Date.now(),
    })
    return result
  }
}

async function embedTextsNow(
  texts: string[],
  cfg: EmbeddingConfig,
  signal: AbortSignal,
  timedOut: () => boolean,
  timeoutMs?: number,
): Promise<number[][]> {
  const fetchFn = await getFetch()
  const url = joinUrl(cfg.baseUrl, 'embeddings')
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.apiKey}`,
  }
  const batchSize = 50
  const out: number[][] = []
  for (let start = 0; start < texts.length; start += batchSize) {
    if (signal.aborted) throw embeddingAbortError(timedOut(), timeoutMs)
    const batch = texts.slice(start, start + batchSize)
    const body = JSON.stringify({ input: batch, model: cfg.model })
    // Self-hosted endpoints occasionally reset the connection; one retry is
    // enough and saves a whole backfill from being thrown away.
    let res: Response | null = null
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted) throw embeddingAbortError(timedOut(), timeoutMs)
      try {
        res = await fetchFn(url, { method: 'POST', headers, body, signal })
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          res = null
          await delay(600)
          continue
        }
        break
      } catch (e) {
        if (signal.aborted) throw embeddingAbortError(timedOut(), timeoutMs)
        lastError = e
        res = null
        if (attempt === 0) await delay(600)
      }
    }
    if (!res) {
      if (signal.aborted) throw embeddingAbortError(timedOut(), timeoutMs)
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
