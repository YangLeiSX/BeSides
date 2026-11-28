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

export const openAIResponsesAdapter: ProviderAdapter = {
  async *stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal) {
    const body = {
      model: req.model,
      input: convertMessages(req.messages),
      stream: true,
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
      yield { type: 'error', message: `network error: ${String(e)}` }
      return
    }
    if (!res.ok || !res.body) {
      yield { type: 'error', message: `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 400)}` }
      return
    }

    const calls = new Map<string, { name: string; args: string }>()
    let emittedDone = false
    try {
      for await (const ev of sseEvents(res.body)) {
        const e = ev as { type?: string; delta?: string; item?: Record<string, unknown>; item_id?: string; name?: string }
        if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
          yield { type: 'text_delta', text: e.delta }
        } else if (e.type === 'response.output_item.added' && e.item?.type === 'function_call') {
          calls.set(String(e.item.call_id ?? e.item.id ?? ''), {
            name: String(e.item.name ?? ''),
            args: String(e.item.arguments ?? ''),
          })
        } else if (e.type === 'response.function_call_arguments.delta') {
          const key = String(e.item_id ?? '')
          const cur = calls.get(key) ?? { name: e.name ?? '', args: '' }
          cur.args += e.delta ?? ''
          calls.set(key, cur)
        } else if (e.type === 'response.function_call_arguments.done') {
          const key = String(e.item_id ?? '')
          const cur = calls.get(key) ?? { name: e.name ?? '', args: '' }
          let args: unknown = {}
          try {
            args = cur.args ? JSON.parse(cur.args) : {}
          } catch {
            args = {}
          }
          yield { type: 'tool_call', id: key, name: e.name ?? cur.name, args }
          calls.delete(key)
        } else if (e.type === 'response.completed') {
          emittedDone = true
          yield { type: 'done', finishReason: 'stop' }
        }
      }
    } catch (e) {
      yield { type: 'error', message: `stream error: ${String(e)}` }
      return
    }
    if (!emittedDone) yield { type: 'done', finishReason: 'stop' }
  },
}
