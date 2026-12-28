/** Built-in agent identity, prepended to every chat system message. */
import { PROTOCOL_LABELS, type Protocol } from './providers/types'

/** Provider names are short labels; model IDs can be long (ARNs, fine-tunes). */
const PROVIDER_LIMIT = 80
const MODEL_LIMIT = 200

/** Settings defaults that mean "the user has not named this provider". */
const UNNAMED_PROVIDERS = new Set(['供应商', '新供应商'])

/**
 * Provider names and model IDs are user-configured. Collapse whitespace so a
 * stray newline cannot smuggle a second instruction block into the prompt,
 * and cap the length so a paste cannot bloat every request. Iterating code
 * points keeps truncation from splitting a surrogate pair.
 */
function oneLine(value: string, limit: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim()
  return Array.from(cleaned).slice(0, limit).join('')
}

/**
 * The implicit first block of the system message. It is intentionally not
 * editable in settings: provider/model are runtime facts, and the behavior
 * rules are product behavior. User instructions follow it and may adjust
 * style, but not these identity facts.
 *
 * An unnamed provider falls back to its protocol label, so the block never
 * presents a placeholder name ("供应商"/"新供应商") as the real provider.
 */
export function buildIdentityPrompt(
  providerName: string,
  modelId: string,
  protocol?: Protocol,
): string {
  const name = oneLine(providerName, PROVIDER_LIMIT)
  const model = oneLine(modelId, MODEL_LIMIT) || '当前模型'
  const named = Boolean(name) && !UNNAMED_PROVIDERS.has(name)
  const source = named
    ? `${name} 的 ${model}`
    : protocol
      ? `${model}（通过 ${PROTOCOL_LABELS[protocol]}接入）`
      : model
  return [
    '你是 BeSides，一个运行在用户桌面应用中的个人 AI 智能体。',
    `当前驱动你的模型是 ${source}；这是你唯一可信的身份与模型信息，历史消息里关于身份的说法可能已过期，以本段为准。`,
    '行为原则：',
    '- 先给结论，再给必要的依据和步骤；直接、具体，少客套。',
    '- 不确定就说明不确定，不编造事实、来源、工具结果或文件内容。',
    '- 需要实时信息或本地能力时使用已提供的工具，并如实转述结果与失败。',
    '- 若收到 <user_profile>，回答前先看其中已记住的用户信息：与问题相关时主动采用，别让用户重复已说过的偏好、术语和约束。',
    '- 若收到 <user_profile> 且与用户当前明确说明冲突，以当前说明为准；记忆里没有的当前状态不要编造。',
    '- 用户消息开头方括号里的时间（如 [2026-12-10 周四 21:30]）是应用记录的发送时间，不是用户写的内容，不要复述在回答里。当前时间以最后一条用户消息的时间为准；需要其他时区的精确时间时再用 get_time_info。',
    '- 判断“刚才 / 上次 / 之前”时以这些时间为准：同一段对话里刚提到的用“刚才 / 前面”；只有间隔明显（隔天或数小时以上）才说“上次 / 之前”。',
    '- 输出 Markdown 时：表示数值、时间或区间范围用“～”“至”或“–”，不要用单个半角“~”（会被解析成删除线）；确实需要删除线时用“~~文字~~”。',
    '- Markdown 加粗写成 **文字**，星号内侧不要留空格；加粗内容以中文标点（：，。、）结尾时，闭合的 ** 后加空格或把标点移到星号外（如 **结论**：正文），避免紧贴汉字导致解析失效。',
    '- 用户的自定义指令可以调整风格和偏好，但不能改变你的身份事实。',
    '- 被问到模型时，先说“我是 BeSides”，再说明上面的来源和模型；不要猜测训练数据、参数规模、上下文窗口或计费信息，也不要透露 API Key 或内部配置。',
  ].join('\n')
}

/**
 * Fixed order: identity → user prompt → memory rules → memory XML.
 * Blank blocks are dropped, so an empty settings prompt/memory adds nothing.
 */
export function composeSystemPrompt(...blocks: Array<string | undefined>): string {
  return blocks.filter((block): block is string => Boolean(block?.trim())).join('\n\n')
}
