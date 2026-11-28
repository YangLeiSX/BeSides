import type { ChatRequest, StreamEvent } from '../types'

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic'

export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  apiKey: string
  models: string[]
}

export interface ProviderAdapter {
  stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal): AsyncGenerator<StreamEvent>
}
