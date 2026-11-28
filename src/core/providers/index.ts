import { anthropicAdapter } from './anthropic'
import { openAIChatAdapter } from './openai-chat'
import { openAIResponsesAdapter } from './openai-responses'
import type { Protocol, ProviderAdapter } from './types'

export const adapters: Record<Protocol, ProviderAdapter> = {
  'openai-chat': openAIChatAdapter,
  'openai-responses': openAIResponsesAdapter,
  anthropic: anthropicAdapter,
}

export type { Protocol, ProviderAdapter, ProviderConfig } from './types'
