import { api } from './ipc'
import { MEMORY_TYPES, type MemoryType } from './memory'
import type { ToolSchema } from './types'

export const MEMORY_TOOL_NAMES = ['memory_save', 'memory_archive'] as const
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number]

export const MEMORY_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'memory_save',
    description:
      '新增或更正一条长期记忆。用户明确说“记住”“以后都这样”“不对，是……”时才调用。' +
      '更新已有条目时必须先从 <user_profile> 找到对应条目，带其 id 与 expectedUpdatedAt（<item v="...">）。' +
      '画像里没有对应条目时按新增处理，不要猜 id；不要根据推测写记忆，也不要记录临时上下文。',
    parameters: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: '第三人称完整陈述，例如“用户偏好 TypeScript 严格模式”',
        },
        type: {
          type: 'string',
          enum: MEMORY_TYPES,
          description: 'identity 身份 / workflow 习惯 / voice 语气 / instruction 指令',
        },
        id: { type: 'string', description: '更新已有记忆时填写，来自 <item id="...">' },
        expectedUpdatedAt: {
          type: 'integer',
          description: '更新已有记忆时必填，来自 <item v="...">',
        },
      },
      required: ['content', 'type'],
    },
  },
  {
    name: 'memory_archive',
    description:
      '归档一条不再正确的长期记忆，可在记忆归档中恢复。仅当用户明确要求忘掉或删除且没有替代事实时调用；更正请用 memory_save 更新。' +
      '必须先从 <user_profile> 找到对应条目，带其 id 与 expectedUpdatedAt；画像里没有就告知用户未找到，不要猜 id。' +
      '不要删除用户没有提到的记忆。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '来自 <item id="...">' },
        expectedUpdatedAt: { type: 'integer', description: '来自 <item v="...">' },
      },
      required: ['id', 'expectedUpdatedAt'],
    },
  },
]

function asType(value: unknown): MemoryType {
  const type = String(value ?? '')
  return (MEMORY_TYPES as string[]).includes(type) ? (type as MemoryType) : 'identity'
}

export async function runMemoryTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (name === 'memory_save') {
    const content = String(args.content ?? '').trim()
    if (!content) throw new Error('content 不能为空')
    const type = asType(args.type)
    const id = String(args.id ?? '').trim()
    const expected = Number(args.expectedUpdatedAt)
    if (id) {
      if (!Number.isFinite(expected)) {
        throw new Error('更新记忆必须带 expectedUpdatedAt（<item v="...">）')
      }
      const [result] = await api.applyMemories([
        {
          action: 'update',
          id,
          content,
          type,
          source: 'tool',
          expectedUpdatedAt: expected,
        },
      ])
      return JSON.stringify(result ?? { action: 'update', status: 'invalid' })
    }
    const [result] = await api.applyMemories([
      { action: 'add', content, type, source: 'tool', scope: 'global' },
    ])
    return JSON.stringify(result ?? { action: 'add', status: 'invalid' })
  }

  if (name === 'memory_archive') {
    const id = String(args.id ?? '').trim()
    const expected = Number(args.expectedUpdatedAt)
    if (!id) throw new Error('id 不能为空')
    if (!Number.isFinite(expected)) {
      throw new Error('归档记忆必须带 expectedUpdatedAt（<item v="...">）')
    }
    const [result] = await api.applyMemories([
      { action: 'archive', id, source: 'tool', expectedUpdatedAt: expected },
    ])
    return JSON.stringify(result ?? { action: 'archive', status: 'invalid' })
  }

  throw new Error(`未知记忆工具：${name}`)
}

export function isMemoryTool(name: string): name is MemoryToolName {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name)
}
