import type { LedgerContextView, LedgerMemorySummary, LedgerContextItem } from './ipc'
import type { Message } from './types'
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
  const active = entries.filter(
    (entry) => entry.status === 'active' && (entry.kind ?? 'viewpoint') !== 'thread',
  )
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

/** Query built from the latest user turn for selective memory recall. */
export function buildRecallQuery(messages: Message[]): string {
  const userTurns = messages.filter((m) => m.role === 'user' && m.id !== 'streaming')
  const latest = userTurns[userTurns.length - 1]
  if (!latest) return ''
  return latest.parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('')
    .trim()
    .slice(-400)
}

function renderMemoryItem(item: LedgerContextItem | LedgerMemorySummary): string {
  const date = item.updated_at ? formatDay(Date.parse(item.updated_at)) : ''
  const dateAttr = date ? ` date="${escapeMemoryXml(date)}"` : ''
  return `<item id="${escapeMemoryXml(item.memory_id)}" v="${item.version}"${dateAttr} confidence="${item.confidence}">${escapeMemoryXml(item.content)}</item>`
}

function renderThreadItem(item: LedgerContextItem): string {
  const lastActive = item.last_active_at ?? item.updated_at
  const date = lastActive ? formatDay(Date.parse(lastActive)) : ''
  const attrs = [
    `id="${escapeMemoryXml(item.memory_id)}"`,
    `v="${item.version}"`,
    `state="${escapeMemoryXml(item.thread_state ?? 'open')}"`,
    item.topic ? `topic="${escapeMemoryXml(item.topic)}"` : '',
    date ? `last_active="${escapeMemoryXml(date)}"` : '',
    `confidence="${item.confidence}"`,
  ]
    .filter(Boolean)
    .join(' ')
  const question = item.open_question
    ? `\n<open_question>${escapeMemoryXml(item.open_question)}</open_question>`
    : ''
  return `<thread ${attrs}>${escapeMemoryXml(item.content)}${question}</thread>`
}

/** Query-relevant ContextView -> `<user_profile>` plus `<memory_conflicts>`. */
export function buildLedgerRecallXml(view: LedgerContextView): string {
  const blocks: string[] = []
  const viewpoints = view.items.filter((item) => (item.kind ?? 'viewpoint') !== 'thread')
  const threads = view.items.filter((item) => item.kind === 'thread')
  if (viewpoints.length > 0) {
    const items = viewpoints.map(renderMemoryItem).join('\n')
    blocks.push(`<user_memory type="ledger">\n${items}\n</user_memory>`)
  }
  if (threads.length > 0) {
    const items = threads.map(renderThreadItem).join('\n')
    blocks.push(`<open_threads>\n${items}\n</open_threads>`)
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
  if (view.changes && view.changes.length > 0) {
    const changes = view.changes
      .map((change) => {
        const quotes = (view.evidence ?? [])
          .filter((ref) => change.source_ids.includes(ref.message_id))
          .map((ref) => `${ref.role}: ${ref.content.slice(0, 120)}`)
          .join(' | ')
        return `<change memory_id="${escapeMemoryXml(change.memory_id)}" from_v="${change.from_version}" to_v="${change.to_version}" at="${escapeMemoryXml(change.effective_at)}">${escapeMemoryXml(change.from_content)} → ${escapeMemoryXml(change.to_content)}${change.reason ? `；原因：${escapeMemoryXml(change.reason)}` : ''}${quotes ? `；原文：${escapeMemoryXml(quotes)}` : ''}</change>`
      })
      .join('\n')
    blocks.push(`<memory_changes>\n${changes}\n</memory_changes>`)
  }
  return blocks.length > 0 ? `<user_profile>\n${blocks.join('\n')}\n</user_profile>` : ''
}

export const GATEKEEPER_PROMPT = `你是记忆分类器。判断下面的对话是否包含值得长期记住的用户信息（身份、工作习惯、表达风格、明确指令、稳定偏好）。
只输出严格 XML：<gate><user_memory>true|false</user_memory></gate>。纯技术问答且没有用户个人信息时输出 false。

对话：
{{conversation}}`

/**
 * Layer 1b extraction: factual events only, each citing the conversation
 * message ids it came from. No judgements, preferences or advice here.
 */
export const EVENT_EXTRACT_PROMPT = `你是对话事件抽取器。只记录本轮对话里发生的事实性事件：
- 只写中性的第三人称事件描述，例如“用户提到 12 月 20 日更换了工作”“用户说昨晚只睡了 4 小时”。
- 不要写判断、评价、偏好结论、建议或推测；不要复述助手的回答内容。
- 每条事件必须引用来源消息 id（方括号里的 id，只能取对话中出现过的）。
- 同一件事只写一条；一次性寒暄、纯技术问答、助手自我介绍不是事件。
- 最多 8 条；没有事件就返回 {"events":[]}。
- 不要记录密码、密钥、令牌、证件、银行卡、文件路径、邮箱。

只输出严格 JSON：
{"events":[{"content":"事件描述","evidence":["消息id"]}]}

本轮对话（每行开头的 [id] 是证据 id）：
{{conversation}}`

/**
 * L2b: ongoing thought threads / unfinished topics. Separate from factual
 * events and stable viewpoints: captures what the user is currently turning
 * over, where they are stuck, and what was left unfinished.
 */
export const THREAD_DIGEST_PROMPT = `你在维护用户的思考线索（不是用户画像，也不是事实清单）。
从本轮对话中识别：
- 用户当前正在思考的主题
- 卡住或还没解决的问题
- 反复出现但尚无结论的念头
- 上次聊完留下的未完结线索
只记录用户的思考轨迹，不写评价、建议或对用户的推测；不要记录一次性寒暄、纯技术问答结论或已经结束的事项。
每条线索必须引用本轮对话中出现过的消息 id。

已有线索（target 填这里的 i）：
{{threadsText}}

本轮对话（每行开头的 [id] 是证据 id）：
{{conversation}}

只输出严格 JSON：
{"threads":[{"action":"NEW|UPDATE|RESOLVE|SKIP","target":0,"content":"当前思路/问题的简洁描述","topic":"主题","open_question":"卡在哪/还没解决什么","state":"open|paused|resolved","confidence":0.7,"evidence":["消息id"]}]}
规则：
- NEW：新出现且值得下次接上的思路；content、topic、open_question 必填。
- UPDATE：与已有某条线索是同一主题，补充进展或改写描述；必须给 target。
- RESOLVE：用户明确说已经解决/不再想这条线索；必须给 target，state 填 resolved。
- SKIP：不产生可延续的思考线索。
- index 与 target 都从 0 开始；找不到对应已有线索就 NEW 或 SKIP，不要猜 target。
- 最多 3 条；没有线索返回 {"threads":[]}。
- 不要记录密码、密钥、令牌、证件、银行卡、文件路径、邮箱。`

export const SMART_ADD_BATCH_PROMPT = `你在维护用户的长期观点画像（观点是会影响未来行动的判断、偏好或约束，从事件中提炼，不是事件复述）。
对每条新事件判断相对已有观点的动作：
- NEW：事件里有一个会影响后续行动的新观点/偏好/长期约束，且已有观点里没有
- SUPPORT：事件与某条已有观点是同一取向，提供新证据 / 补充细节（会强化已有观点的证据，不改写用户确认的内容）
- CONTRADICT：事件显示某条已有观点已经改变或与旧观点矛盾（换工具、改名、纠正错误等；会生成待确认候选并标记冲突）
- SKIP：事件本身不产生会影响未来行动的观点（一次性经历、情绪波动、技术问答事实、临时任务状态）
只从事件中提炼观点；不要从已有观点或推测里补全事件没说的内容。content 写成第三人称完整中文句子。

已有观点（target 填这里的 i）：
{{entriesText}}

新事件（index 填这里的 i）：
{{itemsText}}

只输出 JSON 数组，每项 {"index": 事件序号, "action": "...", "target": 已有观点的 i, "content": "..."}。
index 和 target 都是从 0 开始的整数下标（已给出 JSON 数组的 i，不是 1-based）。
SUPPORT / CONTRADICT 必须给 target；找不到对应条目就用 SKIP，绝对不要猜。
SKIP 可以不写 content。`

export const MEMORY_CONTEXT_RULES_ZH = `你会收到 <user_profile> 中的 <user_memory> 条目，每条带 id、v（版本号）、date（最后更新日期）和 confidence（置信度）。
- 若收到 <open_threads>，其中是用户仍在延续的思考线索与未完成问题，带 state、topic、last_active 和 open_question。用户说“继续上次那个 / 接着聊 / 还没聊完”时优先从这些线索接上话题，再按需用历史对话工具补上下文；不要把它们当成已确认事实或长期偏好。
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
- 用户问“我以前怎么想 / 为什么改主意 / 观点怎么变成现在这样”时，调用 memory_timeline（只读，默认回看 7 天前）获取观点变化、原因、相关事件与原文出处，再据此回答；不要把时间线结果当成新记忆写回。
- 工具返回 conflict（包括版本过期）时不要重复提交旧操作，明确告知用户记忆已被其他操作修改，请用户确认后再试；invalid 时只修正确定有误的参数，否则放弃并告知用户需要手动处理，不要循环重试。`

export const MEMORY_RULES_ZH = `${MEMORY_CONTEXT_RULES_ZH}\n${MEMORY_TOOL_RULES_ZH}`

/** Memory comprehension rules always apply; tool instructions only when tools are enabled. */
export function buildMemoryRules(enableTools: boolean): string {
  return enableTools ? MEMORY_RULES_ZH : MEMORY_CONTEXT_RULES_ZH
}
