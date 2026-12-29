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
  options: { expand?: boolean; includeEvents?: boolean; limit?: number } = {},
): Promise<LedgerContextView> {
  let vector: number[] | null = null
  let model: string | null = null
  if (embedding && embedding.baseUrl.trim() && embedding.model.trim() && query.trim()) {
    try {
      // Never stall the chat send on a slow embedding endpoint: the timeout
      // also covers queue wait, aborts the fetch and releases the queue so a
      // hung endpoint cannot block later embedding work.
      const [embedded] = await embedTexts([query], embedding, { timeoutMs: 2_500 })
      if (embedded && embedded.length > 0) {
        vector = embedded
        model = embedding.model
      }
    } catch {
      // Lexical recall still works when the embedding endpoint is slow or down.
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
export async function syncMemoryEmbeddings(
  embedding: EmbeddingConfig,
  options: { limit?: number; batches?: number } = {},
): Promise<number> {
  const model = embedding.model.trim()
  if (!model) return 0
  const batchSize = options.limit ?? 64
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
      await api.memoryLedgerPutEmbedding(
        target.owner_kind,
        target.owner_id,
        model,
        vectors[i],
      )
    }
    stored += targets.length
    if (targets.length < batchSize) break
  }
  return stored
}
