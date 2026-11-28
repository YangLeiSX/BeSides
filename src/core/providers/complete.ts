import { getFetch, joinUrl } from '../http'
import type { ProviderConfig } from './types'

/** Non-streaming single-turn completion, used by the memory background pipeline. */
export async function complete(prompt: string, cfg: ProviderConfig, model: string, maxTokens = 1024): Promise<string> {
  const fetchFn = await getFetch()
  const isAnthropic = cfg.protocol === 'anthropic'
  const url = joinUrl(cfg.baseUrl, isAnthropic ? 'v1/messages' : 'chat/completions')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (isAnthropic) {
    headers['x-api-key'] = cfg.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }
  const body = isAnthropic
    ? { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }
    : { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }], stream: false }

  const res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!res.ok) throw new Error(`complete HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>
    choices?: Array<{ message?: { content?: string } }>
  }
  if (isAnthropic) {
    return (json.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('')
  }
  return json.choices?.[0]?.message?.content ?? ''
}
