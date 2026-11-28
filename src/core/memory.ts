export type MemoryType = 'identity' | 'workflow' | 'voice' | 'instruction'
export type MemorySource = 'manual' | 'tool' | 'extracted' | 'distilled'

export interface MemoryEntry {
  id: string
  type: MemoryType
  content: string
  source: MemorySource
  scope: 'global' | 'assistant'
  assistantId?: string
  status: 'active' | 'archived'
  relatedIds?: string[]
  createdAt: number
}

export const MEMORY_TYPES: MemoryType[] = ['identity', 'workflow', 'voice', 'instruction']

export function buildMemoryXml(entries: MemoryEntry[]): string {
  const active = entries.filter((e) => e.status === 'active')
  if (active.length === 0) return ''
  const groups = MEMORY_TYPES.map((type) => {
    const items = active.filter((e) => e.type === type)
    if (items.length === 0) return ''
    return `<user_memory type="${type}">\n${items.map((e) => `- ${e.content}`).join('\n')}\n</user_memory>`
  }).filter(Boolean)
  return groups.length ? `<user_profile>\n${groups.join('\n')}\n</user_profile>` : ''
}

export const GATEKEEPER_PROMPT = `你是记忆分类器。判断下面的对话是否包含值得长期记住的用户信息（身份、工作习惯、表达风格、明确指令）。
只输出严格 XML：<gate><user_memory>true|false</user_memory></gate>。纯技术问答且没有用户个人信息时输出 false。

对话：
{{conversation}}`

export const EXTRACT_PROMPT = `从对话中提取值得长期记住的用户信息，每条归入 identity / workflow / voice / instruction 之一。
最多 10 条，不要重复已有记忆。输出严格 XML：
<extracted><item type="identity">...</item>...</extracted>

已有记忆：
{{existingMemory}}

对话：
{{conversation}}`

export const SMART_ADD_BATCH_PROMPT = `判断每条新信息相对已有记忆的动作：NEW / MERGE / CONFLICT / SKIP。
输出 JSON 数组，每项 {index, action, targetId?, content}。

已有记忆：
{{entriesText}}

新信息：
{{itemsText}}`

export const MEMORY_RULES_ZH = `你会收到 <user_profile> 中的 <user_memory> 条目。把它们当作已知事实使用，不要重复询问。
用 memory_update 记录用户明确说出的稳定事实；用 memory_edit / memory_delete 修正过时条目。
不要记录临时上下文、未确认的推测、可以从历史消息查到的事实。`
