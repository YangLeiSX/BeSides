import type { ChatRequest, ReasoningEffort, StreamEvent } from '../types'

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic'

/** Human-readable protocol names used when the identity prompt has no provider name. */
export const PROTOCOL_LABELS: Record<Protocol, string> = {
  'openai-chat': 'OpenAI Chat 兼容接口',
  'openai-responses': 'OpenAI Responses 接口',
  anthropic: 'Anthropic 接口',
}

export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  apiKey: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsReasoning?: boolean
  reasoningEffort?: ReasoningEffort
}

export interface ProviderAdapter {
  stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal): AsyncGenerator<StreamEvent>
}
