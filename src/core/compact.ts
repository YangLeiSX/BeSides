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
    // Manual compaction may summarize even a single older turn.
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

function serializePrefix(messages: Message[]): string {
  const lines: string[] = []
  let chars = 0
  for (const message of messages) {
    const parts = message.parts
      .filter((part) => part.type === 'text' || part.type === 'tool_call' || part.type === 'tool_result')
      .map((part) => {
        if (part.type === 'text') return part.text
        if (part.type === 'tool_call') return `调用工具 ${part.name}：${JSON.stringify(part.args ?? {})}`
        return `工具结果 ${part.name}：${part.content}`
      })
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!parts) continue
    const who = message.role === 'user' ? '用户' : message.role === 'tool' ? '工具' : '助手'
    const stamp = message.createdAt > 0 ? `[${formatStamp(message.createdAt)}] ` : ''
    const line = `${stamp}${who}：${parts.slice(0, 1500)}`
    if (chars + line.length > 30_000) break
    lines.push(line)
    chars += line.length
  }
  return lines.join('\n')
}

/** Returns a compacted transcript, or `null` when nothing worth compressing. */
export async function compactMessages(
  messages: Message[],
  cfg: ProviderSetting | ProviderConfig,
  model: string,
  options: CompactOptions = {},
): Promise<Message[] | null> {
  const split = compactSplitIndex(messages, options.keepTokens ?? 4000, options.keepMessages)
  if (split >= messages.length) return null
  const prefix = serializePrefix(messages.slice(0, split))
  if (!prefix) return null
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
        label: 'compact',
      })
    ).trim()
    if (!summary) return null
    // The date range comes from stored timestamps, not from the model.
    const stamps = messages.slice(0, split).map((m) => m.createdAt).filter((t) => t > 0)
    const from = stamps.length ? Math.min(...stamps) : 0
    const to = stamps.length ? Math.max(...stamps) : Date.now()
    const header = from ? `以下为 ${formatCoverage(from, to)} 的对话摘要：` : '以下为此前对话的摘要：'
    return [
      {
        id: uid(),
        role: 'assistant',
        kind: 'summary',
        parts: [{ type: 'text', text: `${header}\n${summary}` }],
        createdAt: to,
      },
      ...messages.slice(split),
    ]
  } catch (e) {
    if (timedOut) {
      throw new Error(`压缩超时（${Math.round(timeoutMs / 1000)} 秒）`, { cause: e })
    }
    throw e
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forward)
  }
}
