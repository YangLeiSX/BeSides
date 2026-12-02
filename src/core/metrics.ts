/** Cheap, tokenizer-free estimates for the context and speed readouts. */
import type { Message } from './types'

/** Provider-independent reserve for a single downscaled image input. */
export const ESTIMATED_IMAGE_TOKENS = 1024

/**
 * Rough token estimate: CJK/kana/hangul characters are about 1.5 per token,
 * everything else about 4 characters per token. Good enough for a status
 * readout, never for billing.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const wide =
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    if (wide) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk / 1.5 + other / 4)
}

/**
 * Tokens a message contributes to the next request. Reasoning parts are
 * display-only (never sent back), and images are not estimated.
 */
export function messageTokens(message: Message): number {
  let total = 0
  for (const part of message.parts) {
    if (part.type === 'text') {
      total += estimateTokens(part.text)
    } else if (part.type === 'tool_call') {
      total += estimateTokens(part.name) + estimateTokens(JSON.stringify(part.args ?? {}))
    } else if (part.type === 'tool_result') {
      total += estimateTokens(part.content)
    }
  }
  return total
}

/** Images have model-specific costs; reserve a conservative fixed amount each. */
export function estimateImageTokens(messages: Message[]): number {
  return messages.reduce(
    (total, message) =>
      total + message.parts.filter((part) => part.type === 'image').length * ESTIMATED_IMAGE_TOKENS,
    0,
  )
}

export function formatTokenCount(count: number): string {
  if (count < 1000) return String(Math.max(0, Math.round(count)))
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  return `${Math.round(count / 1000)}k`
}

export function formatTtft(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export interface GenerationMetrics {
  /** Request start to the first output token. */
  ttftMs?: number
  /** Estimated output tokens per second between the first and last token. */
  tps?: number
  outputTokens?: number
}
