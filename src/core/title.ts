import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'

const TITLE_PROMPT = `根据下面这轮对话，生成一个不超过 12 个字的中文标题。
只输出标题本身，不要引号、不要前缀、不要标点结尾。

用户：{{user}}
助手：{{assistant}}`

/** Manual rename: collapse whitespace and cap at 30 code points. */
export function cleanManualTitle(raw: string): string {
  return Array.from(raw.replace(/\s+/g, ' ').trim()).slice(0, 30).join('')
}

/** Strip quotes, "标题：" prefixes and trailing punctuation from model output. */
export function cleanTitle(raw: string): string {
  let title = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
  title = title.replace(/^(标题|title)\s*[:：]\s*/i, '')
  for (let i = 0; i < 2; i += 1) {
    title = title.replace(/^["'“”‘’「」『』《》]+|["'“”‘’「」『』《》]+$/g, '')
    title = title.replace(/[。．.!！?？:：;；,，\s]+$/g, '')
  }
  return title.trim().slice(0, 30)
}

export async function generateTitle(
  userText: string,
  assistantText: string,
  config: ProviderConfig,
  model: string,
): Promise<string> {
  const prompt = TITLE_PROMPT.replace('{{user}}', userText.slice(0, 1200)).replace(
    '{{assistant}}',
    assistantText.slice(0, 1200),
  )
  const raw = await complete(prompt, config, model, 512, {
    reasoning: 'off',
    label: 'title',
  })
  return cleanTitle(raw)
}