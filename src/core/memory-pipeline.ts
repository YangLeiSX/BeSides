import { api } from './ipc'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'

/**
 * Host adapter for the memory ledger engine.
 *
 * All memory policy (prompts, validation, extraction, auto-resolution, thread
 * digest) lives in the Rust `memory-ledger` crate. The host only executes the
 * model jobs the ledger asks for and feeds raw text back. Every request uses
 * the utility model with reasoning off.
 */
export async function runMemoryPipeline(
  conversationId: string,
  config: ProviderConfig,
  model: string,
  autoConfirm = true,
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  if (options.signal?.aborted) return 0
  let step = await api.memoryLedgerBeginTurn(conversationId, autoConfirm)
  let guard = 0
  while (!step.done && step.job && step.run_id) {
    if (options.signal?.aborted || guard >= 8) {
      await api.memoryLedgerCancelTurn(step.run_id).catch(() => undefined)
      break
    }
    guard += 1
    const runId = step.run_id
    const job = step.job
    let output: string
    try {
      // `complete` enforces its own hard timeout (60s default) and merges it
      // with the caller's signal, so a hung provider can never wedge the
      // global pipeline queue: on failure/abort the turn is cancelled and the
      // queue advances to the next task.
      output = await complete(job.prompt, config, model, job.max_tokens, {
        reasoning: job.reasoning_off ? 'off' : undefined,
        label: job.label,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      await api.memoryLedgerCancelTurn(runId).catch(() => undefined)
      throw error
    }
    if (options.signal?.aborted) {
      await api.memoryLedgerCancelTurn(runId).catch(() => undefined)
      break
    }
    step = await api.memoryLedgerAdvanceTurn(runId, output)
  }
  return step.saved
}

let pipelineQueue: Promise<unknown> = Promise.resolve()

/** Serialize background memory jobs so two quick turns cannot race. */
export function enqueueMemoryPipeline(
  conversationId: string,
  config: ProviderConfig,
  model: string,
  autoConfirm = true,
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  const task = pipelineQueue.then(() =>
    runMemoryPipeline(conversationId, config, model, autoConfirm, options),
  )
  pipelineQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}
