/** Cancellation and persistence lifecycle shared by per-conversation chat runs. */
export interface RunLifecycle {
  controller: AbortController
  settled: Promise<void>
  finish: () => void
  discardOnFinish: boolean
  /** True only while a save IPC call is in flight. */
  persisting: boolean
}

export function createRunLifecycle(controller = new AbortController()): RunLifecycle {
  let resolve!: () => void
  let finished = false
  const settled = new Promise<void>((done) => {
    resolve = done
  })
  return {
    controller,
    settled,
    finish: () => {
      if (finished) return
      finished = true
      resolve()
    },
    discardOnFinish: false,
    persisting: false,
  }
}

/**
 * Cancel a run. Destructive actions mark its pending transcript as discarded
 * and wait for the whole run to settle (not just an in-flight save) so no
 * pre-stream save can land after the state mutation. A normal Stop waits only
 * while a save is already in flight.
 */
export async function cancelRunLifecycle(
  run: RunLifecycle,
  discardOnFinish = false,
): Promise<void> {
  if (discardOnFinish) run.discardOnFinish = true
  run.controller.abort()
  if (run.persisting || run.discardOnFinish) await run.settled
}

export function shouldPersistRun(run: RunLifecycle): boolean {
  return !run.discardOnFinish
}
