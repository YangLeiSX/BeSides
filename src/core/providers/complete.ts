import { getFetch, joinUrl } from '../http'
import type { ProviderConfig } from './types'

/** Non-streaming single-turn completion, used by memory and title jobs. */
export async function complete(
  prompt: string,
  cfg: ProviderConfig,
  model: string,
  maxTokens = 1024,
): Promise<string> {
  const fetchFn = await getFetch()
  const isAnthropic = cfg.protocol === 'anthropic'
  const isResponses = cfg.protocol === 'openai-responses'
  const url = joinUrl(cfg.baseUrl, isAnthropic ? 'v1/messages' : isResponses ? 'responses' : 'chat/completions')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (isAnthropic) {
    headers['x-api-key'] = cfg.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  const isOpenAIReasoning = /gpt-5|(^|[/:])o[134](-|$)/i.test(model)
  const body = isAnthropic
    ? { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }
    : isResponses
      ? { model, input: prompt, max_output_tokens: maxTokens, stream: false }
      : {
          model,
          ...(isOpenAIReasoning ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
          messages: [{ role: 'user', content: prompt }],
          stream: false,
        }

  const res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`complete HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>
    choices?: Array<{ message?: { content?: string } }>
    output_text?: string
    output?: Array<{ content?: Array<{ type?: string; text?: string }> }>
  }
  if (isAnthropic) {
    return (json.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('')
  }
  if (isResponses) {
    if (json.output_text) return json.output_text
    return (json.output ?? [])
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === 'output_text' || part.type === 'text')
      .map((part) => part.text ?? '')
      .join('')
  }
  return json.choices?.[0]?.message?.content ?? ''
}