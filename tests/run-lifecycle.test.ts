import { describe, expect, it } from 'vitest'
import {
  cancelRunLifecycle,
  createRunLifecycle,
  shouldPersistRun,
} from '../src/core/run-lifecycle'

describe('conversation run lifecycle', () => {
  it('aborts and waits for an in-flight save before a destructive action continues', async () => {
    const run = createRunLifecycle()
    run.persisting = true
    let settled = false
    const cancellation = cancelRunLifecycle(run, true).then(() => {
      settled = true
    })

    expect(run.controller.signal.aborted).toBe(true)
    expect(shouldPersistRun(run)).toBe(false)
    expect(settled).toBe(false)
    run.finish()
    await cancellation
    expect(settled).toBe(true)
  })

  it('does not wait when no save is in flight and keeps normal stop output persistable', async () => {
    const run = createRunLifecycle()
    await cancelRunLifecycle(run)

    expect(run.controller.signal.aborted).toBe(true)
    expect(shouldPersistRun(run)).toBe(true)
  })

  it('resolves the settlement edge only once', async () => {
    const run = createRunLifecycle()
    run.finish()
    run.finish()
    await expect(run.settled).resolves.toBeUndefined()
  })
})
