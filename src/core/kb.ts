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

export interface EmbeddingConfig {
  baseUrl: string
  apiKey: string
  model: string
}

interface EmbeddingQueueItem {
  high: boolean
  run: () => Promise<void>
}

const embeddingQueue: EmbeddingQueueItem[] = []
let embeddingPumpRunning = false

/**
 * Strictly one embedding HTTP request at a time. Interactive callers (chat
 * recall, history search, the model-facing history tool) pass `priority: true`
 * so they run before queued bulk backfill instead of waiting many seconds
 * behind it and timing out into keyword-only mode.
 */
async function pumpEmbeddingQueue(): Promise<void> {
  if (embeddingPumpRunning) return
  embeddingPumpRunning = true
  try {
    while (embeddingQueue.length > 0) {
      let index = embeddingQueue.findIndex((item) => item.high)
      if (index < 0) index = 0
      const [item] = embeddingQueue.splice(index, 1)
      await item.run()
    }
  } finally {
    embeddingPumpRunning = false
  }
}

/** Every embedding call has a hard wall-clock limit, including queue wait. */
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000

export interface EmbedTextsOptions {
  /** Abort the request (including queue wait) after this many milliseconds. */
  timeoutMs?: number
  /** Optional caller cancellation (e.g. chat Stop, edit switch, panel unmount). */
  signal?: AbortSignal
  /** Run before queued bulk backfill work (interactive callers). */
  priority?: boolean
}

function embeddingAbortError(
  timedOut: boolean,
  timeoutMs?: number,
  externalAborted = false,
): Error {
  if (externalAborted) return new Error('embedding 请求已取消')
  return new Error(
    timedOut ? `embedding 请求超时（${timeoutMs ?? 0}ms）` : 'embedding 请求已取消',
  )
}

/**
 * All embedding calls go through one queue. The app has several callers
 * (history backfill, search, memory), and a self-hosted bge-m3
 * deployment drops requests when they arrive concurrently.
 *
 * The timeout always applies (default 30s) and covers both queue wait and the
 * HTTP request. The queue chain is bound to the task inside a slot, and the
 * slot races the same abort signal, so a timed-out or cancelled request can
 * never keep the global queue blocked for later callers.
 */
export async function embedTexts(
  texts: string[],
  cfg: EmbeddingConfig,
  options: EmbedTextsOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) return []
  const started = Date.now()
  const timeoutMs =
    options.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_EMBEDDING_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  let externalAborted = false
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () =>
      reject(embeddingAbortError(timedOut, timeoutMs, externalAborted))
    if (controller.signal.aborted) onAbort()
    else controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  // It may reject while this call is still waiting in the queue and nobody has
  // attached the in-task race yet; mark the rejection handled for that window.
  void abortPromise.catch(() => undefined)
  const onExternalAbort = () => {
    if (controller.signal.aborted) return
    externalAborted = true
    controller.abort()
  }
  if (options.signal) {
    if (options.signal.aborted) onExternalAbort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return
    timedOut = true
    controller.abort()
  }, timeoutMs)
  let resolveSlot!: (vectors: number[][]) => void
  let rejectSlot!: (error: unknown) => void
  const slot = new Promise<number[][]>((resolve, reject) => {
    resolveSlot = resolve
    rejectSlot = reject
  })
  // Rejections are always observed through `Promise.race` below; mark handled
  // for the window where the caller already timed out while queued.
  void slot.catch(() => undefined)
  embeddingQueue.push({
    high: Boolean(options.priority),
    run: async () => {
      if (controller.signal.aborted) {
        rejectSlot(embeddingAbortError(timedOut, timeoutMs, externalAborted))
        return
      }
      try {
        // Race the abort signal inside the queue slot too: even a fetch
        // implementation that ignores AbortSignal cannot hold the queue forever.
        const vectors = await Promise.race([
          embedTextsNow(
            texts,
            cfg,
            controller.signal,
            () => timedOut,
            () => externalAborted,
            timeoutMs,
          ),
          abortPromise,
        ])
        if (controller.signal.aborted) {
          throw embeddingAbortError(timedOut, timeoutMs, externalAborted)
        }
        reportEmbeddingSuccess(cfg, Date.now() - started, vectors[0]?.length)
        resolveSlot(vectors)
      } catch (e: unknown) {
        if (!externalAborted) {
          reportEmbeddingFailure(cfg, String(e), Date.now() - started)
        }
        rejectSlot(e)
      }
    },
  })
  void pumpEmbeddingQueue()
  try {
    // The caller rejects as soon as the timeout/cancellation fires, even while
    // the slot is still waiting in the queue; the slot itself releases the
    // queue when its turn arrives because the shared signal is already aborted.
    return await Promise.race([slot, abortPromise])
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onExternalAbort)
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

function abortErrorFrom(
  signal: AbortSignal,
  timedOut: () => boolean,
  externalAborted: () => boolean,
  timeoutMs?: number,
): Error | null {
  if (!signal.aborted) return null
  return embeddingAbortError(timedOut(), timeoutMs, externalAborted())
}

async function embedTextsNow(
  texts: string[],
  cfg: EmbeddingConfig,
  signal: AbortSignal,
  timedOut: () => boolean,
  externalAborted: () => boolean,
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
  let expectedDim: number | null = null
  for (let start = 0; start < texts.length; start += batchSize) {
    const aborted = abortErrorFrom(signal, timedOut, externalAborted, timeoutMs)
    if (aborted) throw aborted
    const batch = texts.slice(start, start + batchSize)
    const body = JSON.stringify({ input: batch, model: cfg.model })
    // Self-hosted endpoints occasionally reset the connection; one retry is
    // enough and saves a whole backfill from being thrown away.
    let res: Response | null = null
    let lastError: unknown = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = abortErrorFrom(signal, timedOut, externalAborted, timeoutMs)
      if (before) throw before
      try {
        res = await fetchFn(url, { method: 'POST', headers, body, signal })
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          res = null
          await delay(600)
          continue
        }
        break
      } catch (e) {
        const during = abortErrorFrom(signal, timedOut, externalAborted, timeoutMs)
        if (during) throw during
        lastError = e
        res = null
        if (attempt === 0) await delay(600)
      }
    }
    if (!res) {
      const during = abortErrorFrom(signal, timedOut, externalAborted, timeoutMs)
      if (during) throw during
      throw new Error(
        `embedding 请求失败：${lastError ? String(lastError) : '服务端持续返回错误'}`,
      )
    }
    if (!res.ok) {
      throw new Error(`embedding HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
    }
    const json = (await res.json()) as {
      data?: Array<{ embedding?: unknown; index?: unknown }>
    }
    const data = json.data
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new Error(
        `embedding 返回 ${Array.isArray(data) ? data.length : 0} 条，但请求了 ${batch.length} 条`,
      )
    }
    // Never trust response order blindly: map each vector by its `index` and
    // reject duplicates / out-of-range indices instead of attaching the wrong
    // vector to a text hash. A single-input response may omit `index`.
    const rows: Array<number[] | undefined> = new Array(batch.length)
    let dim: number | null = null
    for (const item of data) {
      const rawIndex = item?.index
      const index =
        rawIndex === undefined && batch.length === 1 ? 0 : rawIndex
      if (
        typeof index !== 'number' ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= batch.length ||
        rows[index] !== undefined
      ) {
        throw new Error('embedding 返回的 index 非法或重复，无法与输入对齐')
      }
      const vec = item?.embedding
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('embedding 返回了空向量')
      }
      const numbers: number[] = []
      for (const value of vec) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new Error('embedding 返回了非数值向量')
        }
        numbers.push(value)
      }
      if (dim === null) dim = numbers.length
      if (numbers.length !== dim) {
        throw new Error('embedding 返回的向量维度不一致')
      }
      rows[index] = numbers
    }
    if (dim === null || rows.some((row) => row === undefined)) {
      throw new Error('embedding 返回的向量不完整')
    }
    if (expectedDim !== null && dim !== expectedDim) {
      throw new Error('embedding 同一请求内各批次的向量维度不一致')
    }
    expectedDim = dim
    out.push(...(rows as number[][]))
  }
  return out
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
