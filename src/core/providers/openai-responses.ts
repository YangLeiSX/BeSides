import { getFetch, joinUrl } from '../http'
import { sseEvents } from '../sse'
import type { ChatRequest, Message } from '../types'
import type { ProviderAdapter, ProviderConfig } from './types'

function convertMessages(messages: Message[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    const texts = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)
    const calls = m.parts.filter((p) => p.type === 'tool_call') as Array<{
      id: string
      name: string
      args: unknown
    }>
    if (m.role === 'assistant') {
      for (const c of calls) {
        out.push({
          type: 'function_call',
          call_id: c.id,
          name: c.name,
          arguments: JSON.stringify(c.args ?? {}),
        })
      }
      if (texts.join('')) out.push({ role: 'assistant', content: [{ type: 'output_text', text: texts.join('') }] })
      continue
    }
    if (m.role === 'tool') {
      for (const p of m.parts) {
        if (p.type === 'tool_result') {
          out.push({ type: 'function_call_output', call_id: p.id, output: p.content })
        }
      }
      continue
    }
    out.push({ role: m.role, content: [{ type: 'input_text', text: texts.join('') }] })
  }
  return out
}

interface PendingCall {
  callId: string
  name: string
  args: string
}

function parseArgs(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

const EFFORT_LABEL: Record<'low' | 'medium' | 'high' | 'off', string> = {
  off: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
}

export const openAIResponsesAdapter: ProviderAdapter = {
  async *stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal) {
    const effort =
      req.reasoningEffort && req.reasoningEffort !== 'default' ? req.reasoningEffort : undefined
    const body = {
      model: req.model,
      input: convertMessages(req.messages),
      stream: true,
      ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
      ...(effort ? { reasoning: { effort: EFFORT_LABEL[effort] } } : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              name: t.name,
              description: t.description ?? '',
              parameters: t.parameters,
            })),
          }
        : {}),
    }
    const fetchFn = await getFetch()
    let res: Response
    try {
      res = await fetchFn(joinUrl(cfg.baseUrl, 'responses'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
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

    // Responses uses distinct item_id (stream key) and call_id (round-trip key).
    const calls = new Map<string, PendingCall>()
    let emittedDone = false
    let failed = false

    function* emitCall(itemId: string, authoritativeArgs?: string, nameOverride?: string) {
      const call = calls.get(itemId)
      if (!call) return
      const raw = authoritativeArgs ?? call.args
      yield {
        type: 'tool_call' as const,
        id: call.callId,
        name: nameOverride || call.name,
        args: parseArgs(raw),
      }
      calls.delete(itemId)
    }

    try {
      for await (const ev of sseEvents(res.body)) {
        const e = ev as {
          type?: string
          delta?: string
          item?: Record<string, unknown>
          item_id?: string
          name?: string
          arguments?: string
          response?: { status?: string; error?: { message?: string } }
        }
        if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
          yield { type: 'text_delta', text: e.delta }
        } else if (
          (e.type === 'response.reasoning_summary_text.delta' ||
            e.type === 'response.reasoning_text.delta') &&
          typeof e.delta === 'string'
        ) {
          yield { type: 'reasoning_delta', text: e.delta }
        } else if (e.type === 'response.output_item.added' && e.item?.type === 'function_call') {
          const itemId = String(e.item_id ?? e.item.id ?? e.item.call_id ?? '')
          calls.set(itemId, {
            callId: String(e.item.call_id ?? itemId),
            name: String(e.item.name ?? ''),
            args: String(e.item.arguments ?? ''),
          })
        } else if (e.type === 'response.function_call_arguments.delta') {
          const itemId = String(e.item_id ?? '')
          const call = calls.get(itemId) ?? { callId: itemId, name: e.name ?? '', args: '' }
          call.args += e.delta ?? ''
          calls.set(itemId, call)
        } else if (e.type === 'response.function_call_arguments.done') {
          yield* emitCall(String(e.item_id ?? ''), undefined, e.name)
        } else if (e.type === 'response.output_item.done' && e.item?.type === 'function_call') {
          yield* emitCall(
            String(e.item_id ?? e.item.id ?? e.item.call_id ?? ''),
            String(e.item.arguments ?? ''),
            String(e.item.name ?? ''),
          )
        } else if (e.type === 'response.failed' || e.type === 'response.incomplete') {
          failed = true
          const message = e.response?.error?.message ?? `generation ${e.type}`
          yield { type: 'error', message }
        } else if (e.type === 'response.completed') {
          emittedDone = true
          yield { type: 'done', finishReason: 'stop' }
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
