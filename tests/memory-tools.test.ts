import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/ipc', () => ({
  api: {
    memoryLedgerFeedback: vi.fn(),
    memoryLedgerArchive: vi.fn(),
    memoryLedgerRestore: vi.fn(),
  },
}))

import { api } from '../src/core/ipc'
import { runMemoryTool } from '../src/core/memory-tools'

const feedback = vi.mocked(api.memoryLedgerFeedback)
const archive = vi.mocked(api.memoryLedgerArchive)
const restore = vi.mocked(api.memoryLedgerRestore)

const result = (value: string) => JSON.parse(value) as Record<string, unknown>

describe('memory ledger tools', () => {
  beforeEach(() => {
    feedback.mockReset()
    archive.mockReset()
    restore.mockReset()
  })

  it('sends explicit user content straight to the ledger as agent_tool without the extraction-only filter', async () => {
    feedback.mockResolvedValue({
      memory_id: 'm1',
      action: 'remember',
      status: 'active',
      version: 1,
    })
    const out = result(
      await runMemoryTool('memory_save', { content: '用户邮箱是 bob@example.com' }),
    )
    expect(out).toMatchObject({ action: 'remember', status: 'applied', id: 'm1', version: 1 })
    expect(feedback).toHaveBeenCalledWith(
      {
        kind: 'remember',
        content: '用户邮箱是 bob@example.com',
        evidence_ids: [],
      },
      'agent_tool',
    )
  })

  it('requires expectedVersion when updating an existing memory', async () => {
    const missing = result(
      await runMemoryTool('memory_save', { id: 'm1', content: '新说法' }),
    )
    expect(missing).toMatchObject({ action: 'correct', status: 'invalid' })
    expect(feedback).not.toHaveBeenCalled()

    feedback.mockResolvedValue({
      memory_id: 'm1',
      action: 'correct',
      status: 'active',
      version: 2,
    })
    const out = result(
      await runMemoryTool('memory_save', { id: 'm1', content: '新说法', expectedVersion: 1 }),
    )
    expect(out).toMatchObject({ action: 'correct', status: 'applied', version: 2 })
    expect(feedback).toHaveBeenCalledWith(
      { kind: 'correct', target_memory_id: 'm1', content: '新说法' },
      'agent_tool',
      1,
    )
  })

  it('surfaces conflict / duplicate / missing / invalid separately', async () => {
    feedback.mockRejectedValueOnce('conflict: correcting memory m1 would leave it active')
    expect(
      result(
        await runMemoryTool('memory_save', { id: 'm1', content: '新说法', expectedVersion: 2 }),
      ),
    ).toMatchObject({
      action: 'correct',
      status: 'conflict',
    })

    feedback.mockRejectedValueOnce('duplicate memory content (existing m2)')
    expect(result(await runMemoryTool('memory_save', { content: '重复内容' }))).toMatchObject({
      status: 'duplicate',
    })

    feedback.mockRejectedValueOnce('not found: memory m9')
    expect(
      result(await runMemoryTool('memory_expire', { id: 'm9', expectedVersion: 1 })),
    ).toMatchObject({
      action: 'expire',
      status: 'missing',
    })

    feedback.mockRejectedValueOnce('invalid transition: cannot expire memory m1 in status archived')
    expect(
      result(await runMemoryTool('memory_forget', { id: 'm1', expectedVersion: 1 })),
    ).toMatchObject({
      status: 'invalid',
    })
  })

  it('maps ledger content-validation errors to invalid', async () => {
    feedback.mockRejectedValueOnce('记忆内容包含不安全字符')
    const out = result(await runMemoryTool('memory_save', { content: 'a <b>' }))
    expect(out.status).toBe('invalid')
  })

  it('routes archive and restore through their commands with provenance and version', async () => {
    archive.mockResolvedValue({ memory_id: 'm1', action: 'archive', status: 'archived', version: 1 })
    restore.mockResolvedValue({ memory_id: 'm1', action: 'restore', status: 'active', version: 1 })
    expect(
      result(await runMemoryTool('memory_archive', { id: 'm1', expectedVersion: 3 })),
    ).toMatchObject({
      status: 'applied',
      memory_status: 'archived',
    })
    expect(archive).toHaveBeenCalledWith('m1', 'tool', 'agent_tool', 3)
    expect(
      result(await runMemoryTool('memory_restore', { id: 'm1', expectedVersion: 4 })),
    ).toMatchObject({
      status: 'applied',
      memory_status: 'active',
    })
    expect(restore).toHaveBeenCalledWith('m1', 'agent_tool', 4)
  })
})
