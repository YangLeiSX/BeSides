import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import {
  textOf,
  type MemoryInterjection,
  type Message,
  type SourceBadge,
  type ToolCallPart,
  type ToolResultPart,
  type WhisperEvidence,
  type WhisperItem,
} from './types'

/** A ledger memory snapshot included in the annotation evidence bundle. */
export interface AnnotationMemoryInput {
  memoryId: string
  content: string
  version: number
  date?: string
  validFrom?: string | null
  validTo?: string | null
}

export interface AnnotationToolInput {
  id: string
  name: string
  args?: unknown
  result?: string
  isError?: boolean
}

export interface AnnotationContextInput {
  id: string
  role: 'user' | 'assistant'
  text: string
}

export interface AnnotationInput {
  /** Earlier turns before the latest user message, oldest first. */
  context: AnnotationContextInput[]
  user: { id: string; text: string }
  assistant: { text: string }
  tools: AnnotationToolInput[]
  memories: AnnotationMemoryInput[]
}

export interface MessageAnnotations {
  whispers: WhisperItem[]
  memoryRefs: MemoryInterjection[]
  sources: SourceBadge[]
}

export function emptyAnnotations(): MessageAnnotations {
  return { whispers: [], memoryRefs: [], sources: [] }
}

const MAX_WHISPERS = 3
const MAX_WHISPER_CHARS = 100
const MAX_MEMORY_REFS = 2
const MAX_TOOLS = 8
const MAX_MEMORIES = 8
const MAX_CONTEXT_MESSAGES = 6
const MAX_CONTEXT_CHARS = 500

const FILLER_WHISPER_RE =
  /^(?:(?:嗯+|哦+|好(?:的|吧)|行吧)[，,。.…：:\s]|(?:让我想想|我想想|我来想想|这很有意思|这很有趣|我们来梳理一下|我来分析一下)(?:[，,。.…：:\s]|$))/

const ANNOTATION_PROMPT = `你是对话证据注释器。只根据下面的证据包，为本轮助手回复生成可选的、可追溯的注释；不要续写或改写回复，不要扮演角色或模拟人格。
只输出一个严格 JSON 对象，不要 Markdown 代码块、不要解释：
{"whispers":[{"text":"...","evidence":[{"kind":"user|tool|memory","id":"..."}]}],"memoryRefs":["..."],"sources":["verified|inferred"]}

规则：
- whispers 是最多 3 条的低语注释，以“我”的克制口吻写，每条不超过 60 字。只允许提醒：用户的真实约束或收窄、回答中未获证据支撑的前提、本轮证据与说法之间的偏差、是否给多了。没有值得指出的内容就返回空数组。
- 每条 whisper 必须带至少一个 evidence，且 id 只能原样取自证据包中列出的 id：本轮用户原话用 kind=user，此前的对话上下文用 kind=context，工具用 kind=tool，记忆用 kind=memory。禁止引用不存在的 id。
- 对话上下文是此前轮次的原话与回复，用于判断本轮回复是否承接前文、前文是否已提供依据；可以引用上下文 id 作为证据，但不得据此编造证据包之外的事实。
- 禁止空泛填充（“嗯，让我想想”“这很有意思”“我们来梳理一下”等）、禁止自问自答、禁止把第一句里的假设在第二句当成事实、禁止纯推演。没有证据就不写。
- memoryRefs 填写本轮回复确实用到的记忆 id（只能从记忆证据里选，最多 2 个）；没有就返回空数组。
- sources 只能包含 "verified"（回复中确有本轮工具、记忆或对话上下文证据支撑的内容）和/或 "inferred"（回复含未核实的推断）；没有就返回空数组。
- 不要输出证据包之外的任何事实。

证据包：
{{evidence}}`

function truncate(text: string, max: number): string {
  const clean = text.trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function stringifyArgs(args: unknown): string {
  if (args === undefined) return ''
  try {
    return JSON.stringify(args)
  } catch {
    return String(args)
  }
}

export function buildAnnotationPrompt(input: AnnotationInput): string {
  const lines: string[] = []
  lines.push('对话上下文:')
  if (input.context.length === 0) lines.push('（无）')
  for (const message of input.context.slice(-MAX_CONTEXT_MESSAGES)) {
    lines.push(`[id=${message.id} role=${message.role}] ${truncate(message.text, MAX_CONTEXT_CHARS)}`)
  }
  lines.push('')
  lines.push('用户原话:')
  lines.push(`[id=${input.user.id}] ${truncate(input.user.text, 1200)}`)
  lines.push('')
  lines.push('工具证据:')
  if (input.tools.length === 0) lines.push('（无）')
  for (const tool of input.tools.slice(0, MAX_TOOLS)) {
    const args = truncate(stringifyArgs(tool.args), 700)
    const result = tool.result === undefined ? '（无返回）' : truncate(tool.result, 900)
    lines.push(
      `[id=${tool.id} name=${tool.name}] args=${args} | result=${tool.isError ? 'ERROR: ' : ''}${result}`,
    )
  }
  lines.push('')
  lines.push('记忆证据:')
  if (input.memories.length === 0) lines.push('（无）')
  for (const memory of input.memories.slice(0, MAX_MEMORIES)) {
    const validity = `valid_to=${memory.validTo ?? 'null'}`
    lines.push(
      `[id=${memory.memoryId} v=${memory.version} date=${memory.date ?? 'unknown'} ${validity}] ${truncate(memory.content, 400)}`,
    )
  }
  lines.push('')
  lines.push('助手回复:')
  lines.push(truncate(input.assistant.text, 4000))
  return ANNOTATION_PROMPT.replace('{{evidence}}', () => lines.join('\n'))
}

type EvidenceKind = 'user' | 'tool' | 'memory' | 'context'

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
  const attempts = [trimmed]
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1))
  for (const attempt of attempts) {
    try {
      const value = JSON.parse(attempt) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>
      }
    } catch {
      // try next form
    }
  }
  return null
}

function isValidWhisperText(text: string): boolean {
  if (text.length < 2 || text.length > MAX_WHISPER_CHARS) return false
  if (FILLER_WHISPER_RE.test(text)) return false
  return true
}

function isPast(value: string | null | undefined, now: number): boolean {
  if (!value) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed < now
}

/**
 * Validate and normalize the model's annotation JSON. Anything not traceable
 * to this turn's user text, tool calls/results or memory snapshot is dropped;
 * failures degrade silently to no annotations.
 */
export function parseMessageAnnotations(
  raw: string,
  input: AnnotationInput,
  now = Date.now(),
): MessageAnnotations {
  const result = emptyAnnotations()
  const parsed = extractJsonObject(raw)
  if (!parsed) return result

  const allowed = new Map<string, EvidenceKind>()
  allowed.set(input.user.id, 'user')
  const toolNames = new Map<string, string>()
  for (const tool of input.tools.slice(0, MAX_TOOLS)) {
    allowed.set(tool.id, 'tool')
    toolNames.set(tool.id, tool.name)
  }
  const contextRoles = new Map<string, string>()
  for (const message of input.context.slice(-MAX_CONTEXT_MESSAGES)) {
    allowed.set(message.id, 'context')
    contextRoles.set(message.id, message.role === 'user' ? '用户' : '助手')
  }
  const memories = new Map<string, AnnotationMemoryInput>()
  for (const memory of input.memories.slice(0, MAX_MEMORIES)) {
    allowed.set(memory.memoryId, 'memory')
    memories.set(memory.memoryId, memory)
  }

  const seenWhispers = new Set<string>()
  if (Array.isArray(parsed.whispers)) {
    for (const item of parsed.whispers) {
      if (result.whispers.length >= MAX_WHISPERS) break
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const text = typeof entry.text === 'string' ? entry.text.trim() : ''
      if (!isValidWhisperText(text) || seenWhispers.has(text)) continue
      const refs: WhisperEvidence[] = []
      const seenRefs = new Set<string>()
      if (Array.isArray(entry.evidence)) {
        for (const ref of entry.evidence) {
          if (!ref || typeof ref !== 'object') continue
          const record = ref as Record<string, unknown>
          const id = typeof record.id === 'string' ? record.id.trim() : ''
          const kind = allowed.get(id)
          if (!id || !kind) continue
          if (typeof record.kind === 'string' && record.kind !== kind) continue
          const dedupeKey = `${kind}:${id}`
          if (seenRefs.has(dedupeKey) || refs.length >= 3) continue
          seenRefs.add(dedupeKey)
          const label =
            kind === 'tool'
              ? toolNames.get(id)
              : kind === 'context'
                ? contextRoles.get(id)
                : undefined
          refs.push({ kind, id, ...(label ? { label } : {}) })
        }
      }
      if (refs.length === 0) continue
      seenWhispers.add(text)
      result.whispers.push({ text, evidence: refs })
    }
  }

  const seenMemories = new Set<string>()
  if (Array.isArray(parsed.memoryRefs)) {
    for (const item of parsed.memoryRefs) {
      if (result.memoryRefs.length >= MAX_MEMORY_REFS) break
      const id =
        typeof item === 'string'
          ? item.trim()
          : item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string'
            ? String((item as Record<string, unknown>).id).trim()
            : ''
      const memory = memories.get(id)
      if (!memory || seenMemories.has(id)) continue
      seenMemories.add(id)
      const expired = isPast(memory.validTo, now)
      result.memoryRefs.push({
        memoryId: memory.memoryId,
        content: memory.content,
        version: memory.version,
        date: memory.date,
        validFrom: memory.validFrom ?? null,
        validTo: memory.validTo ?? null,
        ...(expired ? { expired: true } : {}),
      })
    }
  }

  const seenSources = new Set<'verified' | 'inferred'>()
  // "verified" must rest on at least one independent basis (tool result,
  // recalled memory or earlier context); a plain first-turn answer with no
  // evidence must not get a "has sources" badge.
  const hasVerifiedBasis =
    input.tools.length > 0 || input.memories.length > 0 || input.context.length > 0
  const rawSources = Array.isArray(parsed.sources)
    ? parsed.sources
    : typeof parsed.sources === 'string'
      ? [parsed.sources]
      : []
  for (const item of rawSources) {
    if (result.sources.length >= 2) break
    const kind =
      typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object'
          ? String((item as Record<string, unknown>).kind ?? '').trim()
          : ''
    if (kind !== 'verified' && kind !== 'inferred') continue
    if (kind === 'verified' && !hasVerifiedBasis) continue
    if (seenSources.has(kind)) continue
    seenSources.add(kind)
    const note =
      item && typeof item === 'object' && typeof (item as Record<string, unknown>).note === 'string'
        ? String((item as Record<string, unknown>).note).trim().slice(0, 120)
        : undefined
    result.sources.push({ kind, ...(note ? { note } : {}) })
  }

  return result
}

function hasImages(message: Message): boolean {
  return message.parts.some((part) => part.type === 'image')
}

/** Build the latest-turn evidence bundle for a completed assistant reply. */
export function buildAnnotationInput(
  messages: Message[],
  assistantMessageId: string,
  memories: AnnotationMemoryInput[],
): AnnotationInput | null {
  const assistantIndex = messages.findIndex((message) => message.id === assistantMessageId)
  if (assistantIndex < 0) return null
  const assistant = messages[assistantIndex]
  if (assistant.role !== 'assistant') return null
  const assistantText = textOf(assistant).trim()
  if (!assistantText) return null

  let userIndex = -1
  for (let i = assistantIndex - 1; i >= 0; i -= 1) {
    // Compaction summaries are harness text, never the user's own request.
    if (messages[i].role === 'user' && messages[i].kind !== 'summary') {
      userIndex = i
      break
    }
  }
  if (userIndex < 0) return null
  const user = messages[userIndex]
  const userText = textOf(user).trim() || (hasImages(user) ? '[用户发送了图片]' : '')
  if (!userText) return null

  const calls = new Map<string, { id: string; name: string; args?: unknown }>()
  const results = new Map<string, { id: string; name: string; content: string; isError?: boolean }>()
  for (const message of messages.slice(userIndex + 1, assistantIndex + 1)) {
    for (const part of message.parts) {
      if (part.type === 'tool_call') {
        const call = part as ToolCallPart
        calls.set(call.id, { id: call.id, name: call.name, args: call.args })
      } else if (part.type === 'tool_result') {
        const result = part as ToolResultPart
        if (result.status === 'running') continue
        results.set(result.id, {
          id: result.id,
          name: result.name,
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        })
      }
    }
  }
  const ids = new Set([...calls.keys(), ...results.keys()])
  const tools: AnnotationToolInput[] = []
  for (const id of ids) {
    const call = calls.get(id)
    const result = results.get(id)
    const name = call?.name || result?.name || 'tool'
    const tool: AnnotationToolInput = { id, name }
    if (call && call.args !== undefined) tool.args = call.args
    if (result) {
      tool.result = result.content
      if (result.isError) tool.isError = true
    }
    tools.push(tool)
  }

  const context: AnnotationContextInput[] = []
  for (let i = userIndex - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.kind === 'summary') continue
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text = textOf(message).trim() || (hasImages(message) ? '[图片]' : '')
    if (!text) continue
    context.push({ id: message.id, role: message.role, text })
    if (context.length >= MAX_CONTEXT_MESSAGES) break
  }
  context.reverse()

  return {
    context,
    user: { id: user.id, text: userText },
    assistant: { text: assistantText },
    tools: tools.slice(0, MAX_TOOLS),
    memories: memories.slice(0, MAX_MEMORIES),
  }
}

/** Run the background evidence-annotation pass on the utility model. */
export async function generateAnnotations(
  input: AnnotationInput,
  config: ProviderConfig,
  model: string,
  options: { signal?: AbortSignal } = {},
): Promise<MessageAnnotations> {
  const raw = await complete(buildAnnotationPrompt(input), config, model, 512, {
    reasoning: 'off',
    label: 'heartspeech',
    ...(options.signal ? { signal: options.signal } : {}),
  })
  return parseMessageAnnotations(raw, input)
}
