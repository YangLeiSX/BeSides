import type { LedgerContextView, LedgerMemorySummary } from './ipc'
import { formatDay } from './time-context'

/** Escape text/attribute values before interpolating them into prompt XML. */
export function escapeMemoryXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * `<user_profile>` built directly from the memory-ledger projection. Only
 * active memories are injected; conflicts are rendered separately so the model
 * asks the user instead of treating an unresolved claim as a fact.
 */
export function buildLedgerMemoriesXml(entries: LedgerMemorySummary[]): string {
  const active = entries.filter((entry) => entry.status === 'active')
  if (active.length === 0) return ''
  const items = active
    .map((entry) => {
      const date = entry.updated_at ? formatDay(Date.parse(entry.updated_at)) : ''
      const dateAttr = date ? ` date="${escapeMemoryXml(date)}"` : ''
      return `<item id="${escapeMemoryXml(entry.memory_id)}" v="${entry.version}"${dateAttr} confidence="${entry.confidence}">${escapeMemoryXml(entry.content)}</item>`
    })
    .join('\n')
  return `<user_profile>\n<user_memory type="ledger">\n${items}\n</user_memory>\n</user_profile>`
}

/** Query-relevant ContextView -> `<user_profile>` plus `<memory_conflicts>`. */
export function buildLedgerRecallXml(view: LedgerContextView): string {
  const blocks: string[] = []
  if (view.items.length > 0) {
    const items = view.items
      .map((item) => {
        const date = item.updated_at ? formatDay(Date.parse(item.updated_at)) : ''
        const dateAttr = date ? ` date="${escapeMemoryXml(date)}"` : ''
        return `<item id="${escapeMemoryXml(item.memory_id)}" v="${item.version}"${dateAttr} confidence="${item.confidence}">${escapeMemoryXml(item.content)}</item>`
      })
      .join('\n')
    blocks.push(`<user_memory type="ledger">\n${items}\n</user_memory>`)
  }
  if (view.conflicts.length > 0) {
    const conflicts = view.conflicts
      .map((conflict) => {
        const opposing = conflict.opposing_content
          ? `；对立说法：${escapeMemoryXml(conflict.opposing_content)}`
          : ''
        return `<conflict memory_id="${escapeMemoryXml(conflict.memory_id)}" status="${conflict.status}">${escapeMemoryXml(conflict.content)}${opposing}</conflict>`
      })
      .join('\n')
    blocks.push(`<memory_conflicts>\n${conflicts}\n</memory_conflicts>`)
  }
  return blocks.length > 0 ? `<user_profile>\n${blocks.join('\n')}\n</user_profile>` : ''
}

export const GATEKEEPER_PROMPT = `你是记忆分类器。判断下面的对话是否包含值得长期记住的用户信息（身份、工作习惯、表达风格、明确指令、稳定偏好）。
只输出严格 XML：<gate><user_memory>true|false</user_memory></gate>。纯技术问答且没有用户个人信息时输出 false。

对话：
{{conversation}}`

export const EXTRACT_PROMPT = `从对话中提取值得长期记住的用户信息，每条写成第三人称完整中文句子。
只提取用户本人明确说出的稳定事实、偏好、身份或长期约束；不要从助手回答、工具结果或你的推测中提取。
最多 10 条；只提取本轮新出现或发生变化的事实，不要重复已有记忆，不要复述技术问答内容。
不要提取敏感信息（密码、密钥、令牌、证件、银行卡）、文件路径、邮箱或临时任务状态（待办、进度、下一步、进行中）。
输出严格 XML：
<extracted><item>...</item>...</extracted>

已有记忆：
{{existingMemory}}

对话：
{{conversation}}`

export const SMART_ADD_BATCH_PROMPT = `你在维护用户的长期记忆（候选需要用户确认后才会生效，历史版本与证据会保留）。
对每条新信息判断相对已有记忆的动作：
- NEW：已有记忆里没有这个事实
- SUPPORT：与某条已有记忆是同一事实，或提供新证据 / 补充细节（会强化已有记忆的证据，不改写用户确认的内容）
- CONTRADICT：与某条已有记忆矛盾（改名、换了工具、纠正错误等；会生成待确认候选并标记冲突）
- SKIP：重复、临时上下文、没有长期价值

已有记忆（target 填这里的 i）：
{{entriesText}}

新信息：
{{itemsText}}

只输出 JSON 数组，每项 {"index": 新信息序号, "action": "...", "target": 已有记忆的 i, "content": "..."}。
index 和 target 都是从 0 开始的整数下标（已给出 JSON 数组的 i，不是 1-based）。
SUPPORT / CONTRADICT 必须给 target；找不到对应条目就用 SKIP，绝对不要猜。
content 只在 NEW / SUPPORT / CONTRADICT 时给出，写成第三人称完整中文句子。`

export const MEMORY_CONTEXT_RULES_ZH = `你会收到 <user_profile> 中的 <user_memory> 条目，每条带 id、v（版本号）、date（最后更新日期）和 confidence（置信度）。
- 时间敏感的内容以当前时间为准；不要把较早 date 的记忆当成现在的状态，必要时说明它记于哪天。
- 每次回答前先阅读这份用户画像：与当前问题相关的条目要主动应用，尤其是用户偏好、常用术语、语气和长期约束。
- 不要让用户重复已经告诉过你的信息；记忆里没有的当前状态、时间敏感事实仍然要询问或说明不确定，不要从旧记忆推断。
- 不要在无关回答中主动宣称“我记得”或原样复述记忆；自然地按相关记忆执行即可。用户主动询问记忆时，可以基于画像如实概括相关内容。若用户明确否认或更新了某条记忆，以用户当前说法为准。
- 若上下文出现 <memory_conflicts>，其中列出的未确认候选或冲突条目尚未确认，不要当作事实；应说明存在不确定或冲突，并向用户确认。
- 未确认候选不会作为已确认事实自动注入；若出现在 <memory_conflicts> 中，只能视为待确认说法，不要替用户假装已经记住。`

export const MEMORY_TOOL_RULES_ZH = `- 只有在用户明确说“记住”“以后都这样”“不对，是……”时才写记忆，不要根据推测修改记忆。规则：
  - 新增事实：调用 memory_save（不带 id 和 expectedVersion）。
  - 更正已有条目：调用 memory_save（带 <item> 的 id、expectedVersion（<item v="...">）与新的 content，生成新版本）。
  - “我已经不这样了 / 现在不再这样”：调用 memory_expire（带 id 与 expectedVersion，只结束现实有效期，历史仍可追溯）。
  - “以后不要再记这个 / 忘掉”：调用 memory_forget（带 id 与 expectedVersion，软遗忘，可在记忆归档恢复）。
  - “暂时不用 / 先别用”：调用 memory_archive（带 id 与 expectedVersion，软归档）。
  - 用户要求恢复归档或遗忘的记忆：只有当前对话已明确给出该记忆的 id 与 expectedVersion 时，才调用 memory_restore（带 id 与 expectedVersion）；<user_profile> 只含 active 条目，不要猜隐藏条目的 id/版本；不知道时告知用户到「历史与归档 → 记忆归档」恢复。
- 只使用画像或当前对话中真实存在的 id 与版本，不要猜 id/版本；不要记录临时上下文、未确认的推测，或可以从历史消息查到的事实。“这只是这次，不是长期偏好”不要写成长期偏好，必要时用 memory_archive 收起旧条目。
- 工具返回 conflict（包括版本过期）时不要重复提交旧操作，明确告知用户记忆已被其他操作修改，请用户确认后再试；invalid 时只修正确定有误的参数，否则放弃并告知用户需要手动处理，不要循环重试。`

export const MEMORY_RULES_ZH = `${MEMORY_CONTEXT_RULES_ZH}\n${MEMORY_TOOL_RULES_ZH}`

/** Memory comprehension rules always apply; tool instructions only when tools are enabled. */
export function buildMemoryRules(enableTools: boolean): string {
  return enableTools ? MEMORY_RULES_ZH : MEMORY_CONTEXT_RULES_ZH
}
