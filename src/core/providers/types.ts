import type { ChatRequest, ReasoningEffort, StreamEvent } from '../types'

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic'

export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  apiKey: string
  models: string[]
  contextWindow?: number
  maxOutputTokens?: number
  supportsReasoning?: boolean
  reasoningEffort?: ReasoningEffort
}

export interface ProviderAdapter {
  stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal): AsyncGenerator<StreamEvent>
}
