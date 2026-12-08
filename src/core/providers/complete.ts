import { getFetch, joinUrl } from '../http'
import { reasoningFields } from './reasoning'
import type { ProviderConfig } from './types'
import type { ReasoningEffort } from '../types'

export interface CompleteOptions {
  /** Background jobs pass `off` so a reasoning model does not spend seconds thinking. */
  reasoning?: ReasoningEffort
  /** Abort the request; compaction uses this for a hard timeout. */
  signal?: AbortSignal
  /** Job name used in truncation warnings; never carries a key or URL. */
  label?: string
}

export class CompletionTruncatedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CompletionTruncatedError'
  }
}

interface CompletionResponse {
  content?: Array<{ type?: string; text?: string }>
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>
  output_text?: string
  output?: Array<{ content?: Array<{ type?: string; text?: string }>; finish_reason?: string }>
  status?: string
  incomplete_details?: { reason?: string }
  stop_reason?: string
}

function isTruncated(json: CompletionResponse, protocol: ProviderConfig['protocol']): boolean {
  if (protocol === 'anthropic') return json.stop_reason === 'max_tokens'
  if (protocol === 'openai-responses') {
    return (
      json.status === 'incomplete' ||
      json.incomplete_details?.reason === 'max_output_tokens' ||
      (json.output ?? []).some(
        (item) =>
          item.finish_reason === 'incomplete' ||
          item.finish_reason === 'max_output_tokens' ||
          item.finish_reason === 'length',
      )
    )
  }
  const finish = json.choices?.[0]?.finish_reason
  return finish === 'length' || finish === 'max_tokens'
}

/** Non-streaming single-turn completion, used by memory and title jobs. */
export async function complete(
  prompt: string,
  cfg: ProviderConfig,
  model: string,
  maxTokens = 1024,
  options: CompleteOptions = {},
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
  const extra = reasoningFields(cfg.protocol, model, options.reasoning)
  const body = isAnthropic
    ? { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }
    : isResponses
      ? { model, input: prompt, max_output_tokens: maxTokens, stream: false, ...extra }
      : {
          model,
          ...(isOpenAIReasoning ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
          messages: [{ role: 'user', content: prompt }],
          stream: false,
          ...extra,
        }

  const res = await fetchFn(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: options.signal,
  })
  if (!res.ok) throw new Error(`complete HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as CompletionResponse
  const text = isAnthropic
    ? (json.content ?? [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('')
    : isResponses
      ? json.output_text ||
        (json.output ?? [])
          .flatMap((item) => item.content ?? [])
          .filter((part) => part.type === 'output_text' || part.type === 'text')
          .map((part) => part.text ?? '')
          .join('')
      : (json.choices?.[0]?.message?.content ?? '')

  if (isTruncated(json, cfg.protocol)) {
    const message = `后台补全被 max tokens 截断：${options.label ?? 'complete'} / ${model}`
    console.warn(`[complete] ${message}`)
    throw new CompletionTruncatedError(message)
  }
  if (!text) console.warn(`[complete] 无最终文本：${options.label ?? 'complete'} / ${model}`)
  return text
}