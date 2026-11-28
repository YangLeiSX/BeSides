import { getFetch, joinUrl } from '../http'
import { sseEvents } from '../sse'
import type { ChatRequest, Message } from '../types'
import type { ProviderAdapter, ProviderConfig } from './types'

function convertMessages(messages: Message[]): { system: string; messages: unknown[] } {
  const out: unknown[] = []
  let system = ''
  for (const m of messages) {
    const texts = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)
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
      out.push({ role: 'user', content })
      continue
    }
    if (m.role === 'assistant') {
      const content: unknown[] = []
      if (texts.join('')) content.push({ type: 'text', text: texts.join('') })
      for (const c of calls) {
        content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} })
      }
      out.push({ role: 'assistant', content })
      continue
    }
    out.push({ role: 'user', content: [{ type: 'text', text: texts.join('') }] })
  }
  return { system, messages: out }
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
            tools: req.tools.map((t) => ({
              name: t.name,
              description: t.description ?? '',
              input_schema: t.parameters,
            })),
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
      yield { type: 'error', message: `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 400)}` }
      return
    }

    const calls = new Map<number, { id: string; name: string; args: string }>()
    let emittedDone = false
    let failed = false
    try {
      for await (const ev of sseEvents(res.body)) {
        const e = ev as {
          type?: string
          index?: number
          content_block?: { type?: string; id?: string; name?: string; input?: unknown; thinking?: string }
          delta?: { type?: string; text?: string; partial_json?: string; thinking?: string }
        }
        if (e.type === 'error') {
          failed = true
          const error = (e as unknown as { error?: { message?: string } }).error
          yield { type: 'error', message: error?.message ?? 'anthropic stream error' }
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
        } else if (e.type === 'message_stop' && !failed) {
          for (const c of calls.values()) {
            let args: unknown = {}
            try {
              args = c.args ? JSON.parse(c.args) : {}
            } catch {
              args = {}
            }
            yield { type: 'tool_call', id: c.id, name: c.name, args }
          }
          calls.clear()
          if (!emittedDone) {
            emittedDone = true
            yield { type: 'done', finishReason: 'stop' }
          }
        }
      }
    } catch (e) {
      if (signal?.aborted) return
      yield { type: 'error', message: `stream error: ${String(e)}` }
      return
    }
    if (!emittedDone && !failed) yield { type: 'done', finishReason: 'stop' }
  },
}
