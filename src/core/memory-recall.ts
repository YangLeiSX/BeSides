import { api, type LedgerContextView } from './ipc'
import { embedTexts, type EmbeddingConfig } from './kb'

/**
 * Recall through the ledger, optionally embedding the query with the host's
 * embedding provider so the ledger can fuse lexical, semantic and graph
 * signals. Embedding failures degrade gracefully to lexical recall.
 */
export async function recallMemory(
  query: string,
  context: { conversation_id?: string },
  embedding: EmbeddingConfig | null,
  options: {
    expand?: boolean
    includeEvents?: boolean
    limit?: number
    signal?: AbortSignal
  } = {},
): Promise<LedgerContextView> {
  let vector: number[] | null = null
  let model: string | null = null
  if (embedding && embedding.baseUrl.trim() && embedding.model.trim() && query.trim()) {
    if (options.signal?.aborted) {
      return api.memoryLedgerRecall(
        {
          query,
          context,
          limit: options.limit ?? 8,
          include_core: true,
        },
        options.expand ?? true,
        options.includeEvents ?? false,
        null,
        null,
      )
    }
    try {
      // Never stall the chat send on a slow embedding endpoint: the timeout
      // also covers queue wait, aborts the fetch and releases the queue so a
      // hung endpoint cannot block later embedding work. Caller cancellation
      // (Stop / archive / purge) must also release it immediately.
      const [embedded] = await embedTexts([query], embedding, {
        timeoutMs: 2_500,
        priority: true,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (embedded && embedded.length > 0) {
        vector = embedded
        model = embedding.model
      }
    } catch {
      // Lexical recall still works when the embedding endpoint is slow, down
      // or the run was cancelled.
      if (options.signal?.aborted) {
        return api.memoryLedgerRecall(
          {
            query,
            context,
            limit: options.limit ?? 8,
            include_core: true,
          },
          options.expand ?? true,
          options.includeEvents ?? false,
          null,
          null,
        )
      }
    }
  }
  return api.memoryLedgerRecall(
    {
      query,
      context,
      limit: options.limit ?? 8,
      include_core: true,
    },
    options.expand ?? true,
    options.includeEvents ?? false,
    vector,
    model,
  )
}

/**
 * Backfill/refresh vectors for memories and events through the ledger's
 * embedding queue. The ledger decides what is missing or stale; the host only
 * embeds the returned texts and stores the vectors. Best-effort.
 */
let memorySyncTail: Promise<unknown> = Promise.resolve()

/**
 * Runs one sync at a time: overlapping syncs used to fetch the same
 * `pending_embeddings` batch twice (no in-flight claim in the ledger) and
 * starve each other on the queue.
 */
export function syncMemoryEmbeddings(
  embedding: EmbeddingConfig,
  options: { limit?: number; batches?: number } = {},
): Promise<number> {
  const run = memorySyncTail.then(
    () => syncMemoryEmbeddingsNow(embedding, options),
    () => syncMemoryEmbeddingsNow(embedding, options),
  )
  memorySyncTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function syncMemoryEmbeddingsNow(
  embedding: EmbeddingConfig,
  options: { limit?: number; batches?: number } = {},
): Promise<number> {
  const model = embedding.model.trim()
  if (!model) return 0
  // <= 50 keeps each embedTexts call to exactly one HTTP batch, so a timeout
  // (60s) never discards an already-computed first half of a larger batch.
  const batchSize = Math.min(50, Math.max(1, options.limit ?? 50))
  const maxBatches = options.batches ?? 4
  let stored = 0
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const targets = await api.memoryLedgerEmbeddingTargets(model, batchSize)
    if (targets.length === 0) break
    const vectors = await embedTexts(
      targets.map((target) => target.content),
      embedding,
      { timeoutMs: 60_000 },
    )
    if (vectors.length !== targets.length) {
      throw new Error(
        `embedding count mismatch: expected ${targets.length}, got ${vectors.length}`,
      )
    }
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]
      try {
        const accepted = await api.memoryLedgerPutEmbedding(
          target.owner_kind,
          target.owner_id,
          model,
          vectors[i],
          target.content_hash,
        )
        // false: the content changed while embedding; it is stale and will be
        // re-embedded by a later sync. One bad target must not discard the batch.
        if (accepted) stored += 1
      } catch {
        // Owner was purged or the write failed; keep storing the rest.
      }
    }
    if (targets.length < batchSize) break
  }
  return stored
}
