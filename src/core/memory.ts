import { formatDay } from './time-context'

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
  /** Millisecond version used for optimistic concurrency. */
  updatedAt?: number
}

export const MEMORY_TYPES: MemoryType[] = ['identity', 'workflow', 'voice', 'instruction']

export function buildMemoryXml(entries: MemoryEntry[]): string {
  const active = entries.filter((e) => e.status === 'active')
  if (active.length === 0) return ''
  const groups = MEMORY_TYPES.map((type) => {
    const items = active.filter((e) => e.type === type)
    if (items.length === 0) return ''
    const body = items
      .map((e) => {
        const version = e.updatedAt ?? e.createdAt
        const date = version > 0 ? ` date="${formatDay(version)}"` : ''
        return `<item id="${e.id}" v="${version}"${date}>${e.content}</item>`
      })
      .join('\n')
    return `<user_memory type="${type}">\n${body}\n</user_memory>`
  }).filter(Boolean)
  return groups.length ? `<user_profile>\n${groups.join('\n')}\n</user_profile>` : ''
}

export const GATEKEEPER_PROMPT = `你是记忆分类器。判断下面的对话是否包含值得长期记住的用户信息（身份、工作习惯、表达风格、明确指令）。
只输出严格 XML：<gate><user_memory>true|false</user_memory></gate>。纯技术问答且没有用户个人信息时输出 false。

对话：
{{conversation}}`

export const EXTRACT_PROMPT = `从对话中提取值得长期记住的用户信息，每条归入 identity / workflow / voice / instruction 之一。
最多 10 条；只提取本轮新出现或发生变化的事实，不要重复已有记忆，不要复述技术问答内容。输出严格 XML：
<extracted><item type="identity">...</item>...</extracted>

已有记忆：
{{existingMemory}}

对话：
{{conversation}}`

export const SMART_ADD_BATCH_PROMPT = `你在维护用户的长期记忆。对每条新信息判断相对已有记忆的动作：
- NEW：已有记忆里没有这个事实
- MERGE：与某条已有记忆是同一事实，需要更新措辞或补充细节
- CONFLICT：与某条已有记忆矛盾（改名、换了工具、纠正错误等），旧事实仍有审计价值
- DELETE：新信息明确否定了某条记忆，且没有替代事实（例如“我不再用 X 了”）
- SKIP：重复、临时上下文、没有长期价值

已有记忆（target 填这里的 i）：
{{entriesText}}

新信息：
{{itemsText}}

只输出 JSON 数组，每项 {"index": 新信息序号, "action": "...", "target": 已有记忆的 i, "content": "..."}。
MERGE / CONFLICT / DELETE 必须给 target；找不到对应条目就用 SKIP，绝对不要猜。
content 只在 NEW / MERGE / CONFLICT 时给出，写成第三人称完整中文句子。`

export const MEMORY_RULES_ZH = `你会收到 <user_profile> 中的 <user_memory> 条目，每条带 id、v（版本号）和 date（最后更新日期）。
- 时间敏感的内容以当前时间为准；不要把较早 date 的记忆当成现在的状态，必要时说明它记于哪天。
- 每次回答前先阅读这份用户画像：与当前问题相关的 identity / workflow / voice / instruction 条目要主动应用，尤其是用户偏好、常用术语、语气和长期约束。
- 不要让用户重复已经告诉过你的信息；记忆里没有的当前状态、时间敏感事实仍然要询问或说明不确定，不要从旧记忆推断。
- 不要在无关回答中主动宣称“我记得”或原样复述记忆；自然地按相关记忆执行即可。用户主动询问记忆时，可以基于画像如实概括相关内容。若用户明确否认或更新了某条记忆，以用户当前说法为准。
- 用户明确要求记住或纠正某条记忆时，调用 memory_save（带 id 与 expectedUpdatedAt 表示更新）；明确要求忘掉或删除且没有替代事实时，才调用 memory_archive（带 id 与 expectedUpdatedAt）。
- 只有在用户明确说“记住”“以后都这样”“不对，是……”“忘掉……”时才写，不要根据推测修改记忆。
- 不要记录临时上下文、未确认的推测，或可以从历史消息查到的事实。
- 工具返回 conflict 时先重新读取记忆再试一次；仍然冲突就放弃，并告知用户需要手动处理。`

/** Chinese display labels for the memory types. */
export const MEMORY_LABEL: Record<string, string> = {
  identity: '身份',
  workflow: '习惯',
  voice: '语气',
  instruction: '指令',
}
