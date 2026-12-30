import type { ToolSchema } from './types'

/** Consecutive unusable tool calls tolerated before the run stops correcting. */
export const MAX_TOOL_CALL_RETRIES = 2

const MAX_LISTED_TOOLS = 12
const MAX_LIST_CHARS = 400
const MAX_PSEUDO_CALLS = 4
const MAX_PSEUDO_PARAMS = 16
const MAX_PSEUDO_VALUE_CHARS = 2000

export interface PseudoToolCall {
  name: string
  args: Record<string, unknown>
  /** Exact matched text, used to replace the raw markup in the displayed answer. */
  raw: string
}

export interface ToolCallDecision {
  count: number
  shouldStop: boolean
}

export interface ToolCallGuard {
  recordFailure(): ToolCallDecision
  recordSuccess(): void
  readonly count: number
  reset(): void
}

/** Provider-native tools are advertised by type, never by name, so nothing dispatches them. */
function isDispatchable(schema: ToolSchema): boolean {
  return !schema.providerTool
}

/** The whitelist is what the model can actually call this turn. */
export function isKnownTool(name: string, schemas: ToolSchema[]): boolean {
  return schemas.some((schema) => isDispatchable(schema) && schema.name === name)
}

/** Compact "name(param, …)" list for an actionable error message. */
export function formatAvailableTools(schemas: ToolSchema[]): string {
  const dispatchable = schemas.filter(isDispatchable)
  if (!dispatchable.length) return '（无）'
  const listed = dispatchable.slice(0, MAX_LISTED_TOOLS)
  const parts = listed.map((schema) => {
    const properties = schema.parameters?.properties
    const keys = properties && typeof properties === 'object' ? Object.keys(properties) : []
    return keys.length ? `${schema.name}(${keys.join(', ')})` : `${schema.name}()`
  })
  let text = parts.join(', ')
  if (dispatchable.length > listed.length) text += ` 等 ${dispatchable.length} 个工具`
  if (text.length > MAX_LIST_CHARS) text = `${text.slice(0, MAX_LIST_CHARS - 1)}…`
  return text
}

function tagValue(attrs: string): string | undefined {
  const cleaned = attrs.trim().replace(/^=\s*/, '')
  const match = cleaned.match(/^(?:name\s*=\s*)?["']?([\w.:-]+)["']?/i)
  return match?.[1]
}

function parseParameters(body: string): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  let count = 0
  for (const param of body.matchAll(/<parameter\b([^>]*)>([\s\S]*?)<\/parameter\s*>/gi)) {
    if (count >= MAX_PSEUDO_PARAMS) break
    const key = tagValue(param[1])
    if (!key) continue
    args[key] = param[2].trim().slice(0, MAX_PSEUDO_VALUE_CHARS)
    count += 1
  }
  return args
}

function asArgs(value: unknown): Record<string, unknown> {
  let parsed = value
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return {}
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Record<string, unknown>
}

interface ParsedCall {
  name: string
  args: Record<string, unknown>
}

/** `<tool_call>{"name": …, "arguments": …}</tool_call>` is the Qwen / Hermes shape. */
function parseJsonCall(body: string): ParsedCall | undefined {
  const cleaned = body
    .trim()
    .replace(/^```[\w-]*\s*/, '')
    .replace(/```$/, '')
    .trim()
  if (!cleaned.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as { name?: unknown; arguments?: unknown; parameters?: unknown }
  if (typeof record.name !== 'string' || !record.name.trim()) return undefined
  return {
    name: record.name.trim(),
    args: asArgs(record.arguments ?? record.parameters ?? {}),
  }
}

/** `<function=name><parameter=…>` XML or a JSON body inside the tags. */
function parseCallBody(body: string): ParsedCall | undefined {
  const functionMatch = body.match(/<function\b([^>]*)>([\s\S]*?)<\/function\s*>/i)
  if (functionMatch) {
    const name = tagValue(functionMatch[1])
    if (name) return { name, args: parseParameters(functionMatch[2]) }
  }
  return parseJsonCall(body)
}

/** Text that reads as documentation: fenced blocks and inline code. */
function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g)) {
    ranges.push([match.index, match.index + match[0].length])
  }
  for (const match of text.matchAll(/`[^`\n]+`/g)) {
    if (isInside(ranges, match.index)) continue
    ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

function isInside(ranges: Array<[number, number]>, at: number): boolean {
  return ranges.some(([start, end]) => at >= start && at < end)
}

/**
 * Recognises tool calls a model wrote as text instead of emitting a protocol
 * tool_call event. Handled shapes: `<function=…><parameter=…>` XML, a JSON body
 * (Qwen / Hermes), `<invoke name=…>` (Anthropic XML) and self-closing tags.
 * Markup inside code fences or inline code counts as documentation, not a call.
 */
export function parsePseudoToolCalls(text: string): PseudoToolCall[] {
  const ranges = codeRanges(text)
  const found: Array<{ index: number; length: number; name: string; args: Record<string, unknown> }> =
    []
  const accept = (index: number, length: number, call: ParsedCall | undefined) => {
    // Stop as soon as the output cap is reached: a model stuck in a degenerate
    // repetition of thousands of tags must not make parsing super-linear.
    if (found.length >= MAX_PSEUDO_CALLS) return
    if (!call || isInside(ranges, index)) return
    // Overlapping matches would strip the same text twice.
    if (found.some((c) => index < c.index + c.length && c.index < index + length)) return
    found.push({ index, length, name: call.name, args: call.args })
  }

  // Self-closing tags first: the open-tag pattern would otherwise pair a `/>`
  // with a later `</tool_call>` and swallow the block in between. Build the
  // masked text from slices once instead of rebuilding the whole string per match.
  const parts: string[] = []
  let cursor = 0
  for (const match of text.matchAll(/<tool_call\b([^>]*?)\/>/gi)) {
    if (found.length >= MAX_PSEUDO_CALLS) break
    const index = match.index
    const name = tagValue(match[1])
    const rawArgs = match[1].match(/\b(?:arguments|parameters)\s*=\s*(["'])([\s\S]*?)\1/i)?.[2]
    accept(index, match[0].length, name ? { name, args: rawArgs ? asArgs(rawArgs) : {} } : undefined)
    parts.push(text.slice(cursor, index), '\u0000'.repeat(match[0].length))
    cursor = index + match[0].length
  }
  parts.push(text.slice(cursor))
  const masked = parts.join('')

  // Pair each opening tag with the nearest closing tag using indexOf. If a
  // closing tag is missing, stop immediately instead of rescanning the rest of
  // the text from every subsequent opening tag.
  const scanPaired = (
    openTag: string,
    closeTag: string,
    parse: (attrs: string, body: string) => ParsedCall | undefined,
  ) => {
    const lower = masked.toLowerCase()
    let from = 0
    while (found.length < MAX_PSEUDO_CALLS) {
      const open = lower.indexOf(openTag, from)
      if (open < 0) break
      const afterName = open + openTag.length
      const next = masked[afterName] ?? ''
      if (!/[\s>/]/.test(next)) {
        from = afterName
        continue
      }
      const openEnd = masked.indexOf('>', afterName)
      if (openEnd < 0) break
      const close = lower.indexOf(closeTag, openEnd + 1)
      if (close < 0) break
      const closeEnd = masked.indexOf('>', close + closeTag.length)
      if (closeEnd < 0) break
      const attrs = masked.slice(afterName, openEnd).replace(/\/$/, '')
      const body = masked.slice(openEnd + 1, close)
      accept(open, closeEnd + 1 - open, parse(attrs, body))
      from = closeEnd + 1
    }
  }
  scanPaired('<tool_call', '</tool_call', (_attrs, body) => parseCallBody(body))
  scanPaired('<invoke', '</invoke', (attrs, body) => {
    const name = tagValue(attrs)
    return name ? { name, args: parseParameters(body) } : undefined
  })

  return found
    .sort((a, b) => a.index - b.index)
    .slice(0, MAX_PSEUDO_CALLS)
    .map((call) => ({
      name: call.name,
      args: call.args,
      raw: text.slice(call.index, call.index + call.length),
    }))
}

/**
 * Remove matched markup from the answer so the UI shows a tool row instead.
 * Matches inside code fences / inline code are left untouched even when the
 * same literal text appears both as documentation and as a real bare call.
 */
export function stripPseudoToolCalls(text: string, calls: PseudoToolCall[]): string {
  const ranges = codeRanges(text)
  const spans: Array<[number, number]> = []
  // Resume searching after the last occurrence consumed for each distinct raw
  // markup; identical repeated calls must strip successive occurrences instead
  // of all targetting the first one (which corrupts the text between them).
  const cursors = new Map<string, number>()
  for (const call of calls) {
    if (!call.raw) continue
    let from = cursors.get(call.raw) ?? 0
    while (from <= text.length) {
      const at = text.indexOf(call.raw, from)
      if (at < 0) break
      const end = at + call.raw.length
      if (
        !isInside(ranges, at) &&
        !spans.some(([start, stop]) => at < stop && end > start)
      ) {
        spans.push([at, end])
        cursors.set(call.raw, end)
        break
      }
      from = at + 1
    }
  }
  spans.sort((a, b) => b[0] - a[0])
  let result = text
  for (const [start, end] of spans) {
    result = `${result.slice(0, start)}${result.slice(end)}`
  }
  return result.trim()
}

/** Serialized across tool rounds of one run; reset by any successful call. */
export function createToolCallGuard(limit = MAX_TOOL_CALL_RETRIES): ToolCallGuard {
  let count = 0
  return {
    recordFailure() {
      count += 1
      return { count, shouldStop: count > limit }
    },
    recordSuccess() {
      count = 0
    },
    get count() {
      return count
    },
    reset() {
      count = 0
    },
  }
}
