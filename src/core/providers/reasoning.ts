import type { ReasoningEffort } from '../types'
import type { ProviderConfig } from './types'

export function isQwenModel(model: string): boolean {
  return /qwen/i.test(model)
}

/**
 * Qwen toggles thinking in the chat template, not via a provider-level
 * `reasoning` field. new-api and self-hosted vLLM/llama.cpp read the nested
 * switch; DashScope also accepts the top-level one. Sending both keeps the
 * gateway's model-name mapping intact (no pass-through needed).
 */
export function qwenDisableThinkingFields(): Record<string, unknown> {
  return { enable_thinking: false, chat_template_kwargs: { enable_thinking: false } }
}

/** Thinking-control fields for background completions; adapters use the same helper for `off`. */
export function reasoningFields(
  protocol: ProviderConfig['protocol'],
  model: string,
  effort?: ReasoningEffort,
): Record<string, unknown> {
  if (!effort || effort === 'default') return {}

  const isGpt5 = /gpt-5/i.test(model)
  const isOpenAIReasoning = /(^|[/:])o[134](-|$)/i.test(model)
  if (protocol === 'anthropic') return {}
  if (isQwenModel(model) && effort === 'off') return qwenDisableThinkingFields()
  if (protocol === 'openai-responses') {
    if (effort === 'off') {
      if (isGpt5) return { reasoning: { effort: 'minimal' } }
      if (isOpenAIReasoning) return { reasoning: { effort: 'low' } }
      return {}
    }
    return { reasoning: { effort } }
  }
  if (isQwenModel(model)) return { enable_thinking: true }
  if (effort === 'off') {
    if (isGpt5) return { reasoning_effort: 'minimal' }
    if (isOpenAIReasoning) return { reasoning_effort: 'low' }
    return {}
  }
  return { reasoning_effort: effort }
}
