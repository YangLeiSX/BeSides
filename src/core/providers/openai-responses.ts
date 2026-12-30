import { getFetch, joinUrl } from '../http'
import { SSE_DONE, sseEvents } from '../sse'
import type { ChatRequest, ImagePart, Message } from '../types'
import { isQwenModel, qwenDisableThinkingFields } from './reasoning'
import { parseToolArgs } from './tool-args'
import type { ProviderAdapter, ProviderConfig } from './types'

function convertMessages(messages: Message[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    const texts = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)
    const images = m.parts.filter((p): p is ImagePart => p.type === 'image')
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
    const content: unknown[] = []
    if (texts.join('')) content.push({ type: 'input_text', text: texts.join('') })
    for (const image of images) {
      content.push({ type: 'input_image', image_url: image.dataUrl })
    }
    // An empty user turn (e.g. images trimmed from an image-only message) is
    // dropped rather than sent as an empty input_text block.
    if (content.length === 0) continue
    out.push({ role: m.role, content })
  }
  return out
}

/**
 * Native provider tools only make sense on the protocol they belong to. Send
 * the known OpenAI Responses built-ins through as `{ type }`, and drop tools
 * meant for other vendors instead of emitting an invalid function name.
 */
function responsesNativeTool(type: string): { type: string } | null {
  return /^(web_search|file_search|computer_use|code_interpreter|image_generation|mcp)(?:$|[._])/.test(
    type,
  )
    ? { type }
    : null
}

interface PendingCall {
  callId: string
  name: string
  args: string
}

function parseArgs(raw: string): { args: unknown; error?: string } {
  return parseToolArgs(raw)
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
    // Qwen controls thinking through the chat template. A `reasoning` field can
    // be mapped back to `enable_thinking: true` by newer vLLM/new-api versions,
    // so it must be omitted when the user asks to turn thinking off.
    const qwenOff = effort === 'off' && isQwenModel(req.model)
    const body = {
      model: req.model,
      input: convertMessages(req.messages),
      stream: true,
      ...(req.maxTokens !== undefined ? { max_output_tokens: req.maxTokens } : {}),
      ...(qwenOff
        ? qwenDisableThinkingFields()
        : effort
          ? { reasoning: { effort: EFFORT_LABEL[effort] } }
          : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.flatMap((t) => {
              if (t.providerTool) {
                const native = responsesNativeTool(t.providerTool.type)
                return native ? [native] : []
              }
              return [
                {
                  type: 'function',
                  name: t.name,
                  description: t.description ?? '',
                  parameters: t.parameters,
                },
              ]
            }),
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
      if (signal?.aborted) return
      const body = await res.text().catch(() => '')
      if (signal?.aborted) return
      yield { type: 'error', message: `HTTP ${res.status}: ${body.slice(0, 400)}` }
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
      const { args, error } = parseArgs(raw)
      yield {
        type: 'tool_call' as const,
        id: call.callId,
        name: nameOverride || call.name,
        args,
        ...(error ? { argsError: error } : {}),
      }
      calls.delete(itemId)
    }

    try {
      for await (const ev of sseEvents(res.body)) {
        if (ev === SSE_DONE) continue
        const e = ev as {
          type?: string
          delta?: string
          item?: Record<string, unknown>
          item_id?: string
          name?: string
          arguments?: string
          error?: { message?: string } | null
          response?: { status?: string; error?: { message?: string } | null }
        }
        if (e.type === 'error') {
          failed = true
          yield { type: 'error', message: e.error?.message ?? 'responses stream error' }
          return
        } else if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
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
          yield* emitCall(String(e.item_id ?? ''), e.arguments, e.name)
        } else if (e.type === 'response.output_item.done' && e.item?.type === 'function_call') {
          yield* emitCall(
            String(e.item_id ?? e.item.id ?? e.item.call_id ?? ''),
            typeof e.item.arguments === 'string' ? e.item.arguments : undefined,
            String(e.item.name ?? ''),
          )
        } else if (e.type === 'response.failed' || e.type === 'response.incomplete') {
          failed = true
          const message = e.response?.error?.message ?? `generation ${e.type}`
          yield { type: 'error', message }
          return
        } else if (e.type === 'response.completed') {
          const status = e.response?.status
          if (status && status !== 'completed') {
            failed = true
            yield {
              type: 'error',
              message: e.response?.error?.message ?? `generation ${status}`,
            }
            return
          }
          // Some compatible gateways skip the per-item done events; flush any
          // remaining tool calls before declaring the stream finished.
          for (const itemId of [...calls.keys()]) {
            yield* emitCall(itemId)
          }
          emittedDone = true
          yield { type: 'done', finishReason: 'stop' }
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
      yield { type: 'error', message: 'stream ended before response.completed' }
    }
  },
}
