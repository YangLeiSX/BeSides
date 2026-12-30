/** Compress the older part of a transcript into one model-written summary. */
import { messageTokens } from './metrics'
import { complete } from './providers/complete'
import type { ProviderConfig } from './providers/types'
import { uid, type ProviderSetting } from './settings'
import { formatCoverage, formatStamp } from './time-context'
import type { Message } from './types'

export interface CompactOptions {
  /** Output budget for the summary itself. */
  maxTokens?: number
  /** Token budget for the recent messages kept verbatim after the summary. */
  keepTokens?: number
  /** Also cap the verbatim tail by message count (used by manual compaction). */
  keepMessages?: number
  /** Abort the summary request after this many ms. */
  timeoutMs?: number
  /** Cancel the summary when the caller stops the run that is waiting on it. */
  signal?: AbortSignal
}

export interface CompactionTask {
  controller: AbortController
  settled: Promise<void>
  finish: () => void
}

/** Create a cancellable manual-compaction task with an awaitable cleanup edge. */
export function createCompactionTask(): CompactionTask {
  let resolve!: () => void
  let finished = false
  const settled = new Promise<void>((done) => {
    resolve = done
  })
  return {
    controller: new AbortController(),
    settled,
    finish: () => {
      if (finished) return
      finished = true
      resolve()
    },
  }
}

/** Abort and wait until the owner has stopped before changing conversation state. */
export async function cancelCompactionTask(task?: CompactionTask): Promise<void> {
  if (!task) return
  task.controller.abort()
  await task.settled
}

/** A summary is a single bounded call; never let a dead gateway hang the UI. */
const DEFAULT_TIMEOUT_MS = 90_000

/**
 * Index of the first message kept verbatim. The prefix before it becomes the
 * summary; the tail stays in the transcript so the model still sees the latest
 * turns exactly as they were.
 */
export function compactSplitIndex(
  messages: Message[],
  keepTokens: number,
  keepMessages?: number,
): number {
  if (messages.length < 2) return messages.length
  const budget = Math.max(200, keepTokens)
  let start = messages.length
  let used = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const tokens = messageTokens(messages[i])
    if (used + tokens > budget && start < messages.length) break
    used += tokens
    start = i
  }
  if (keepMessages !== undefined) {
    // Manual compaction summarizes even a single older turn: the tail keeps at
    // most `keepMessages` messages, but the token budget still wins when those
    // messages are too large to fit (`start` moves later, never earlier).
    start = Math.max(start, messages.length - Math.max(2, keepMessages), 1)
  }
  // Tool results only make sense after the assistant tool_call that introduced
  // them. Keep or summarize the whole consecutive result block as one unit.
  while (start < messages.length && messages[start].role === 'tool') start += 1
  // Keep the latest message verbatim. A huge latest message must not make the
  // whole transcript uncompressible, and a single large older message is
  // enough to justify a summary; a tiny prefix is not worth a model call.
  const prefixTokens = messages
    .slice(0, start)
    .reduce((total, message) => total + messageTokens(message), 0)
  const minPrefixTokens = keepMessages === undefined ? 200 : 0
  if (start < 1 || start >= messages.length || prefixTokens < minPrefixTokens) {
    return messages.length
  }
  return start
}

const PREFIX_BUDGET_CHARS = 30_000

function formatPrefixLine(message: Message): string {
  const parts = message.parts
    .filter(
      (part) => part.type === 'text' || part.type === 'tool_call' || part.type === 'tool_result',
    )
    .map((part) => {
      if (part.type === 'text') return part.text
      if (part.type === 'tool_call') return `调用工具 ${part.name}：${JSON.stringify(part.args ?? {})}`
      return `工具结果 ${part.name}：${part.content}`
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!parts) return ''
  const who = message.role === 'user' ? '用户' : message.role === 'tool' ? '工具' : '助手'
  const stamp = message.createdAt > 0 ? `[${formatStamp(message.createdAt)}] ` : ''
  return `${stamp}${who}：${parts.slice(0, 1500)}`
}

/**
 * Pick the longest oldest-first prefix of `messages[0..split)` whose
 * serialized form fits the summarizer budget. The summary replaces exactly
 * `messages[0..covered)`; anything from `covered` on stays verbatim in the
 * tail, so no message is silently dropped from context or duplicated in both
 * the summary prompt and the tail.
 */
function fitSerializedPrefix(
  messages: Message[],
  split: number,
  budget = PREFIX_BUDGET_CHARS,
): { text: string; split: number } {
  const lines: string[] = []
  let chars = 0
  let covered = 0
  for (let i = 0; i < split; i += 1) {
    const line = formatPrefixLine(messages[i])
    if (!line) {
      // Reasoning-only / image-only rows contribute no summary text but are
      // still covered by the summary once the messages around them are.
      covered = i + 1
      continue
    }
    const added = line.length + (lines.length > 0 ? 1 : 0)
    if (chars + added > budget) {
      if (lines.length === 0) {
        // The very first non-empty message alone exceeds the budget:
        // summarize its bounded head so compaction can still make progress.
        lines.push(line.slice(0, budget))
        covered = i + 1
      }
      break
    }
    lines.push(line)
    chars += added
    covered = i + 1
  }
  if (lines.length === 0) return { text: '', split: 0 }
  // Never cut between an assistant tool_call and its tool results: if the
  // budget boundary lands on a `tool` row, move it back over the whole
  // tool-result block (a subset of the lines already fits) and rebuild the
  // summary text from the shorter prefix.
  const fitted = covered
  while (covered > 0 && messages[covered]?.role === 'tool') covered -= 1
  if (covered === 0) return { text: '', split: 0 }
  if (covered !== fitted) {
    const kept: string[] = []
    for (let i = 0; i < covered; i += 1) {
      const line = formatPrefixLine(messages[i])
      if (line) kept.push(line)
    }
    if (kept.length === 0) return { text: '', split: 0 }
    return { text: kept.join('\n'), split: covered }
  }
  return { text: lines.join('\n'), split: covered }
}

/** Returns a compacted transcript, or `null` when nothing worth compressing. */
export async function compactMessages(
  messages: Message[],
  cfg: ProviderSetting | ProviderConfig,
  model: string,
  options: CompactOptions = {},
): Promise<Message[] | null> {
  const candidateSplit = compactSplitIndex(
    messages,
    options.keepTokens ?? 4000,
    options.keepMessages,
  )
  if (candidateSplit >= messages.length) return null
  const fitted = fitSerializedPrefix(messages, candidateSplit)
  const split = fitted.split
  const prefix = fitted.text
  if (!prefix || split < 1 || split >= messages.length) return null
  const prompt = [
    '请把下面的对话历史压缩成一段中文摘要，供后续继续对话使用。',
    '保留：用户目标与约束、已做出的决定、关键事实和数据、已完成与待办事项、需要延续的上下文。',
    '去掉：寒暄、重复内容、冗长的工具原始输出。',
    '只输出摘要正文，不要标题、不要解释，控制在 800 字以内。',
    '',
    '---',
    prefix,
  ].join('\n')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const forward = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  options.signal?.addEventListener('abort', forward)
  try {
    const summary = (
      await complete(prompt, cfg, model, options.maxTokens ?? 2000, {
        reasoning: 'off',
        signal: controller.signal,
        timeoutMs,
        label: 'compact',
      })
    ).trim()
    if (!summary) return null
    // The date range comes from stored timestamps, not from the model.
    const stamps = messages.slice(0, split).map((m) => m.createdAt).filter((t) => t > 0)
    const from = stamps.length ? Math.min(...stamps) : 0
    const to = stamps.length ? Math.max(...stamps) : Date.now()
    const header = from ? `以下为 ${formatCoverage(from, to)} 的对话摘要：` : '以下为此前对话的摘要：'
    const tail = messages.slice(split)
    // The summary is always an assistant row (kind='summary') so UI, evidence
    // annotations and memory extraction never mistake harness text for a user
    // turn. `fitSerializedPrefix` keeps the tail starting at a user turn when
    // possible; Anthropic converts the leading summary to user context.
    return [
      {
        id: uid(),
        role: 'assistant',
        kind: 'summary',
        parts: [{ type: 'text', text: `${header}\n${summary}` }],
        createdAt: to,
      },
      ...tail,
    ]
  } catch (e) {
    if (timedOut || (e instanceof Error && e.message.includes('后台补全超时'))) {
      throw new Error(`压缩超时（${Math.round(timeoutMs / 1000)} 秒）`, { cause: e })
    }
    throw e
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forward)
  }
}
