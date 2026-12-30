import { getFetch, joinUrl } from '../http'
import { SSE_DONE, sseEvents } from '../sse'
import type { ChatRequest, ImagePart, Message } from '../types'
import { splitDataUrl } from '../images'
import { parseToolArgs } from './tool-args'
import type { ProviderAdapter, ProviderConfig } from './types'

/** Anthropic wants alternating roles; merge a same-role turn into the previous one. */
function pushTurn(out: unknown[], role: 'user' | 'assistant', content: unknown[]): void {
  const last = out[out.length - 1] as { role: string; content: unknown[] } | undefined
  if (last?.role === role) {
    last.content = [...last.content, ...content]
    return
  }
  out.push({ role, content })
}

function convertMessages(messages: Message[]): { system: string; messages: unknown[] } {
  const out: unknown[] = []
  let system = ''
  for (const m of messages) {
    const texts = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)
    const images = m.parts.filter((p): p is ImagePart => p.type === 'image')
    const calls = m.parts.filter((p) => p.type === 'tool_call') as Array<{
      id: string
      name: string
      args: unknown
    }>
    if (m.role === 'system') {
      system += texts.join('')
      continue
    }
    if (m.role === 'tool') {
      const content = m.parts
        .filter((p) => p.type === 'tool_result')
        .map((p) => {
          const r = p as { id: string; content: string; isError?: boolean }
          return { type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: Boolean(r.isError) }
        })
      if (content.length > 0) pushTurn(out, 'user', content)
      continue
    }
    // Anthropic requires the first message to be user. A compacted transcript
    // stores its summary as an assistant message for other providers, so send
    // that summary as user-supplied historical context on this protocol.
    if (m.kind === 'summary') {
      const summary = texts.join('')
      pushTurn(out, 'user', [
        {
          type: 'text',
          text: `以下为此前对话摘要，仅供上下文参考：\n${summary}`,
        },
      ])
      continue
    }
    if (m.role === 'assistant') {
      const content: unknown[] = []
      if (texts.join('')) content.push({ type: 'text', text: texts.join('') })
      for (const c of calls) {
        content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} })
      }
      // Anthropic rejects `content: []`; reasoning-only/empty assistant rows
      // (e.g. interrupted thinking or max_tokens during thinking) must not be
      // sent as empty turns.
      if (content.length > 0) pushTurn(out, 'assistant', content)
      continue
    }
    const content: unknown[] = []
    if (texts.join('')) content.push({ type: 'text', text: texts.join('') })
    for (const image of images) {
      const split = splitDataUrl(image.dataUrl)
      if (!split) continue
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: split.mimeType, data: split.base64 },
      })
    }
    // Never emit an empty text block (`text: ""` is rejected by Anthropic too).
    if (content.length > 0) pushTurn(out, 'user', content)
  }
  return { system, messages: out }
}

/** Map known Anthropic server-side tools; drop provider tools from other protocols. */
function anthropicNativeTool(type: string): { type: string; name: string } | null {
  // Anthropic web search tools are versioned like `web_search_20250305`;
  // OpenAI/other names such as `web_search_preview` must not leak through.
  return /^web_search_\d{8}$/.test(type) ? { type, name: 'web_search' } : null
}

const EFFORT_BUDGET: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
}

export const anthropicAdapter: ProviderAdapter = {
  async *stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal) {
    const { system, messages } = convertMessages(req.messages)
    const effort =
      req.reasoningEffort && req.reasoningEffort !== 'default' && req.reasoningEffort !== 'off'
        ? req.reasoningEffort
        : undefined
    const budget = effort ? EFFORT_BUDGET[effort] : 0
    const maxTokens = Math.max(req.maxTokens ?? 4096, effort ? budget + 2048 : 0)
    const body = {
      model: req.model,
      max_tokens: maxTokens,
      messages,
      stream: true,
      ...(system ? { system } : {}),
      ...(effort ? { thinking: { type: 'enabled', budget_tokens: budget } } : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.flatMap((t): unknown[] => {
              if (t.providerTool) {
                const native = anthropicNativeTool(t.providerTool.type)
                return native ? [native] : []
              }
              return [
                {
                  name: t.name,
                  description: t.description ?? '',
                  input_schema: t.parameters,
                },
              ]
            }),
          }
        : {}),
    }
    const fetchFn = await getFetch()
    let res: Response
    try {
      res = await fetchFn(joinUrl(cfg.baseUrl, 'v1/messages'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (e) {
      if (signal?.aborted) return
      yield { type: 'error', message: `network error: ${String(e)}` }
      return
    }
    if (!res.ok || !res.body) {
      if (signal?.aborted) return
      const body = await res.text().catch(() => '')
      if (signal?.aborted) return
      yield { type: 'error', message: `HTTP ${res.status}: ${body.slice(0, 400)}` }
      return
    }

    const calls = new Map<number, { id: string; name: string; args: string }>()
    let emittedDone = false
    let failed = false
    let stopReason: string | undefined
    try {
      for await (const ev of sseEvents(res.body)) {
        if (ev === SSE_DONE) continue
        const e = ev as {
          type?: string
          index?: number
          content_block?: { type?: string; id?: string; name?: string; input?: unknown; thinking?: string }
          delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; stop_reason?: string }
          message?: { stop_reason?: string | null }
        }
        if (e.type === 'error') {
          failed = true
          const error = (e as unknown as { error?: { message?: string } }).error
          yield { type: 'error', message: error?.message ?? 'anthropic stream error' }
          return
        } else if (e.type === 'message_start' && e.message?.stop_reason) {
          stopReason = e.message.stop_reason
        } else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') {
          calls.set(e.index ?? 0, {
            id: String(e.content_block.id ?? ''),
            name: String(e.content_block.name ?? ''),
            args: '',
          })
        } else if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') {
          if (e.content_block.thinking) {
            yield { type: 'reasoning_delta', text: e.content_block.thinking }
          }
        } else if (e.type === 'content_block_delta' && e.delta?.type === 'thinking_delta') {
          if (e.delta.thinking) yield { type: 'reasoning_delta', text: e.delta.thinking }
        } else if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          if (e.delta.text) yield { type: 'text_delta', text: e.delta.text }
        } else if (e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta') {
          const cur = calls.get(e.index ?? 0) ?? { id: '', name: '', args: '' }
          cur.args += e.delta.partial_json ?? ''
          calls.set(e.index ?? 0, cur)
        } else if (e.type === 'message_delta' && e.delta?.stop_reason) {
          stopReason = e.delta.stop_reason
        } else if (e.type === 'message_stop' && !failed) {
          for (const c of calls.values()) {
            const { args, error } = parseToolArgs(c.args)
            yield { type: 'tool_call', id: c.id, name: c.name, args, ...(error ? { argsError: error } : {}) }
          }
          calls.clear()
          if (!emittedDone) {
            emittedDone = true
            yield { type: 'done', finishReason: stopReason ?? 'stop' }
          }
          // message_stop is terminal: close the stream even if the gateway
          // keeps the response body open with heartbeats.
          return
        }
      }
    } catch (e) {
      if (signal?.aborted) return
      yield { type: 'error', message: `stream error: ${String(e)}` }
      return
    }
    if (signal?.aborted) return
    if (!emittedDone && !failed) {
      yield { type: 'error', message: 'stream ended before message_stop' }
    }
  },
}
