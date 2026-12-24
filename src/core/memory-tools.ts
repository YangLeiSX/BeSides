import { api } from './ipc'
import { buildRecallTimeline, formatRecallTimeline } from './memory-narrative'
import type { ToolSchema } from './types'

export const MEMORY_TOOL_NAMES = [
  'memory_save',
  'memory_expire',
  'memory_forget',
  'memory_archive',
  'memory_restore',
  'memory_timeline',
] as const
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number]

export const MEMORY_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'memory_save',
    description:
      '新增或更正一条长期记忆（用户明确表达的记忆，由助手执行时记录来源为助手工具，直接生效为 active）。' +
      '仅在用户明确说“记住”“以后都这样”“不对，是……”时调用。' +
      '更正已有条目时必须先从 <user_profile> 找到对应条目并带其 id（来自 <item id="...">）与 expectedVersion（来自 <item v="...">），会生成新版本并保留旧版本历史；' +
      '画像里没有对应条目时按新增处理，不要猜 id；不要根据推测写记忆，也不要记录临时上下文。',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: '第三人称完整陈述，例如“用户偏好 TypeScript 严格模式”',
        },
        id: {
          type: 'string',
          description: '更正已有记忆时填写，来自 <item id="...">；新增时不传',
        },
        expectedVersion: {
          type: 'integer',
          description: '更正已有记忆时必填，来自 <item v="...">；新增时不传',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'memory_expire',
    description:
      '把一条记忆标记为“现实中已经不再成立”（设置 valid_to=now，状态/内容保留）。' +
      '仅当用户明确说“我已经不这样了”“现在不再……”时调用；必须先从 <user_profile> 找到条目并带其 id 与 expectedVersion（来自 <item v="...">）。' +
      '它不是删除也不是归档，历史时间点仍可追溯。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '来自 <item id="...">' },
        expectedVersion: { type: 'integer', description: '来自 <item v="...">' },
      },
      required: ['id', 'expectedVersion'],
    },
  },
  {
    name: 'memory_forget',
    description:
      '软遗忘一条记忆（内容保留但默认不再召回，可在记忆归档中由用户显式恢复）。' +
      '仅当用户明确要求“忘掉 / 以后不要再记这个”且没有替代事实时调用；' +
      '必须先从 <user_profile> 找到条目并带其 id 与 expectedVersion（来自 <item v="...">），不要猜 id；更正事实请用 memory_save 更新。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '来自 <item id="...">' },
        expectedVersion: { type: 'integer', description: '来自 <item v="...">' },
      },
      required: ['id', 'expectedVersion'],
    },
  },
  {
    name: 'memory_archive',
    description:
      '把一条记忆软归档为 archived（暂时不参与召回，可恢复）。' +
      '用于用户说“暂时不用 / 先别用这个”或“这只是这次，不是长期偏好”时收起对应条目；' +
      '必须先从 <user_profile> 找到条目并带其 id 与 expectedVersion（来自 <item v="...">），不要猜 id；更正事实请用 memory_save 更新。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '来自 <item id="...">' },
        expectedVersion: { type: 'integer', description: '来自 <item v="...">' },
      },
      required: ['id', 'expectedVersion'],
    },
  },
  {
    name: 'memory_restore',
    description:
      '恢复一条被归档（archived）或遗忘（forgotten）的记忆到进入隐藏前的状态。' +
      '仅当当前对话已明确给出该记忆的 id 与 expectedVersion 时调用；<user_profile> 只有 active 条目，不要在画像里寻找隐藏条目或猜 id/版本；' +
      '否则告知用户到「历史与归档 → 记忆归档」恢复。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '当前对话中已明确给出的记忆 id' },
        expectedVersion: { type: 'integer', description: '当前对话中已明确给出的记忆版本 v' },
      },
      required: ['id', 'expectedVersion'],
    },
  },
  {
    name: 'memory_timeline',
    description:
      '回看某个时间点至今的观点变化、原因、相关事件与原文出处（只读）。' +
      '当用户问“我以前怎么想/为什么改主意/我的观点怎么变成这样”时调用；' +
      'as_of 是可选 ISO 时间点（默认 7 天前）。返回结构化时间线，不要把它当作新的记忆写入。',
    parameters: {
      type: 'object',
      properties: {
        as_of: { type: 'string', description: 'ISO 8601 时间点，例如 2026-12-20T00:00:00Z' },
        query: { type: 'string', description: '可选的主题关键词，留空表示全部观点' },
      },
    },
  },
]

/** Map a ledger/Tauri rejection onto the status the prompt tells the model to handle. */
function memoryFailureStatus(error: unknown): string {
  const text = String(error)
  if (text.includes('conflict:')) return 'conflict'
  if (text.includes('duplicate memory')) return 'duplicate'
  if (text.includes('not found:')) return 'missing'
  if (text.includes('invalid input:') || text.includes('invalid transition:')) return 'invalid'
  if (text.includes('记忆内容')) return 'invalid'
  return 'error'
}

function memoryToolFailure(action: string, error: unknown): string {
  return JSON.stringify({
    action,
    status: memoryFailureStatus(error),
    error: String(error),
  })
}

function expectedVersionArg(args: Record<string, unknown>): number | undefined {
  if (args.expectedVersion === undefined || args.expectedVersion === null || args.expectedVersion === '') {
    return undefined
  }
  const value = Number(args.expectedVersion)
  return Number.isInteger(value) && value >= 1 ? value : undefined
}

function missingVersionFailure(action: string): string {
  return JSON.stringify({
    action,
    status: 'invalid',
    error: '操作已有记忆必须带 expectedVersion（来自 <item v="...">）；请从画像或当前对话中读取版本',
  })
}

export async function runMemoryTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (name === 'memory_timeline') {
    const rawAsOf = String(args.as_of ?? '').trim()
    const parsedAsOf = rawAsOf ? Date.parse(rawAsOf) : NaN
    const asOf = Number.isFinite(parsedAsOf)
      ? new Date(parsedAsOf).toISOString()
      : new Date(Date.now() - 7 * 86_400_000).toISOString()
    const query = String(args.query ?? '').trim()
    try {
      const view = await api.memoryLedgerRecall({ query, as_of: asOf, limit: 30 }, true, true)
      const timeline = formatRecallTimeline(buildRecallTimeline(view))
      return JSON.stringify({
        action: 'timeline',
        as_of: view.as_of,
        changes: view.changes?.length ?? 0,
        timeline: timeline || '所选时间点至今没有观点变化记录。',
        viewpoints: view.items.map((item) => ({
          id: item.memory_id,
          v: item.version,
          content: item.content.length > 120 ? `${item.content.slice(0, 120)}…` : item.content,
        })),
      })
    } catch (e) {
      return memoryToolFailure('timeline', e)
    }
  }
  const expectedVersion = expectedVersionArg(args)
  if (name === 'memory_save') {
    const content = String(args.content ?? '').trim()
    const id = String(args.id ?? '').trim()
    const action = id ? 'correct' : 'remember'
    if (!content) {
      return JSON.stringify({ action, status: 'invalid', error: 'content 不能为空' })
    }
    if (id && expectedVersion === undefined) return missingVersionFailure(action)
    try {
      if (id) {
        const result = await api.memoryLedgerFeedback(
          {
            kind: 'correct',
            target_memory_id: id,
            content,
          },
          'agent_tool',
          expectedVersion,
        )
        return JSON.stringify({
          action: 'correct',
          status: 'applied',
          id: result.memory_id,
          version: result.version,
        })
      }
      const result = await api.memoryLedgerFeedback(
        {
          kind: 'remember',
          content,
          evidence_ids: [],
        },
        'agent_tool',
      )
      return JSON.stringify({
        action: 'remember',
        status: 'applied',
        id: result.memory_id,
        version: result.version,
      })
    } catch (e) {
      return memoryToolFailure(action, e)
    }
  }

  const id = String(args.id ?? '').trim()
  if (!id) throw new Error('id 不能为空')

  if (name === 'memory_expire') {
    if (expectedVersion === undefined) return missingVersionFailure('expire')
    try {
      const result = await api.memoryLedgerFeedback(
        { kind: 'expire', target_memory_id: id },
        'agent_tool',
        expectedVersion,
      )
      return JSON.stringify({
        action: 'expire',
        status: 'applied',
        id: result.memory_id,
        version: result.version,
      })
    } catch (e) {
      return memoryToolFailure('expire', e)
    }
  }
  if (name === 'memory_forget') {
    if (expectedVersion === undefined) return missingVersionFailure('forget')
    try {
      const result = await api.memoryLedgerFeedback(
        { kind: 'forget', target_memory_id: id },
        'agent_tool',
        expectedVersion,
      )
      return JSON.stringify({
        action: 'forget',
        status: 'applied',
        id: result.memory_id,
        version: result.version,
      })
    } catch (e) {
      return memoryToolFailure('forget', e)
    }
  }
  if (name === 'memory_archive') {
    if (expectedVersion === undefined) return missingVersionFailure('archive')
    try {
      const result = await api.memoryLedgerArchive(id, 'tool', 'agent_tool', expectedVersion)
      return JSON.stringify({
        action: 'archive',
        status: 'applied',
        id: result.memory_id,
        memory_status: result.status,
        version: result.version,
      })
    } catch (e) {
      return memoryToolFailure('archive', e)
    }
  }
  if (name === 'memory_restore') {
    if (expectedVersion === undefined) return missingVersionFailure('restore')
    try {
      const result = await api.memoryLedgerRestore(id, 'agent_tool', expectedVersion)
      return JSON.stringify({
        action: 'restore',
        status: 'applied',
        id: result.memory_id,
        memory_status: result.status,
        version: result.version,
      })
    } catch (e) {
      return memoryToolFailure('restore', e)
    }
  }

  throw new Error(`未知记忆工具：${name}`)
}

export function isMemoryTool(name: string): name is MemoryToolName {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name)
}
