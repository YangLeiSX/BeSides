export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface TextPart {
  type: 'text'
  text: string
}
/** Provider reasoning / thinking trace. Never sent back to the model. */
export interface ReasoningPart {
  type: 'reasoning'
  text: string
}
export interface ToolCallPart {
  type: 'tool_call'
  id: string
  name: string
  args: unknown
}
export interface ToolResultPart {
  type: 'tool_result'
  id: string
  name: string
  content: string
  isError?: boolean
  /** `running` while the tool has been announced but has not returned yet. */
  status?: 'running' | 'done'
}
/** Inline image input. Stored as a data URL so transcripts survive file moves. */
export interface ImagePart {
  type: 'image'
  dataUrl: string
  mimeType: string
  name?: string
}
/** Display-only evidence reference attached to a low whisper. */
export interface WhisperEvidence {
  kind: 'user' | 'tool' | 'memory' | 'context'
  /** Source message / tool call / memory id. */
  id?: string
  /** Optional human label such as a tool name or the referenced user phrase. */
  label?: string
}

/**
 * Optional, evidence-backed low whisper. Display-only: it is never sent to a
 * provider and reasoning parts are a separate model-thought layer.
 */
export interface WhisperItem {
  text: string
  evidence?: WhisperEvidence[]
}

/** Display-only memory interjection; expired entries never count as current facts. */
export interface MemoryInterjection {
  memoryId: string
  content: string
  version: number
  /** YYYY-MM-DD shown in the trailing ledger badge. */
  date?: string
  validFrom?: string | null
  validTo?: string | null
  /** Explicit stale flag from the annotation source; validTo in the past also expires it. */
  expired?: boolean
}

/** Display-only conclusion provenance: underlined verified vs italic inferred. */
export interface SourceBadge {
  kind: 'verified' | 'inferred'
  note?: string
}

export type MessagePart = TextPart | ReasoningPart | ToolCallPart | ToolResultPart | ImagePart

export interface Message {
  id: string
  role: Role
  parts: MessagePart[]
  createdAt: number
  /** A model-written summary that replaces older turns; sent back like normal text. */
  kind?: 'summary'
  /** Display-only whisper layer; never part of requests. */
  whispers?: WhisperItem[]
  /** Display-only memory interjections; rendered from ledger refs. */
  memoryRefs?: MemoryInterjection[]
  /** Display-only source badges attached to this turn's visible claims. */
  sources?: SourceBadge[]
}

export interface ToolSchema {
  name: string
  description?: string
  parameters: Record<string, unknown>
  /** Provider-native server-side tool (e.g. DeepSeek deepseek_web_search), not an MCP tool. */
  providerTool?: { type: string }
}

export interface ChatRequest {
  model: string
  messages: Message[]
  tools?: ToolSchema[]
  temperature?: number
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown; argsError?: string }
  | { type: 'done'; finishReason?: string }
  | { type: 'error'; message: string }

export type ReasoningEffort = 'default' | 'off' | 'low' | 'medium' | 'high'

export function textOf(message: Message): string {
  return message.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('')
}
