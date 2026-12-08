import { getFetch, joinUrl } from '../http'
import { SSE_DONE, sseEvents } from '../sse'
import type { ChatRequest, ImagePart, Message } from '../types'
import { qwenDisableThinkingFields } from './reasoning'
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
      out.push({
        role: 'assistant',
        content: texts.join('') || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
              })),
            }
          : {}),
      })
      continue
    }
    if (m.role === 'tool') {
      for (const p of m.parts) {
        if (p.type === 'tool_result') {
          out.push({ role: 'tool', tool_call_id: p.id, content: p.content })
        }
      }
      continue
    }
    if (images.length > 0) {
      out.push({
        role: m.role,
        content: [
          ...(texts.join('') ? [{ type: 'text', text: texts.join('') }] : []),
          ...images.map((image) => ({
            type: 'image_url',
            image_url: { url: image.dataUrl },
          })),
        ],
      })
      continue
    }
    out.push({ role: m.role, content: texts.join('') })
  }
  return out
}

const EFFORT_BUDGET: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 4096,
  high: 8192,
}

export const openAIChatAdapter: ProviderAdapter = {
  async *stream(req: ChatRequest, cfg: ProviderConfig, signal?: AbortSignal) {
    const effort =
      req.reasoningEffort && req.reasoningEffort !== 'default' ? req.reasoningEffort : undefined
    const isOpenAIReasoning = /gpt-5|(^|[/:])o[134](-|$)/i.test(req.model)
    const isQwen = /qwen/i.test(req.model)
    const effortFields =
      effort === 'off'
        ? isQwen
          ? qwenDisableThinkingFields()
          : {}
        : effort
          ? isQwen
            ? { enable_thinking: true, thinking_budget: EFFORT_BUDGET[effort] }
            : { reasoning_effort: effort }
          : {}
    const body = {
      model: req.model,
      messages: convertMessages(req.messages),
      stream: true,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxTokens !== undefined
        ? isOpenAIReasoning
          ? { max_completion_tokens: req.maxTokens }
          : { max_tokens: req.maxTokens }
        : {}),
      ...effortFields,
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) =>
              t.providerTool
                ? { type: t.providerTool.type }
                : {
                    type: 'function',
                    function: { name: t.name, description: t.description ?? '', parameters: t.parameters },
                  },
            ),
          }
        : {}),
    }
    const fetchFn = await getFetch()
    let res: Response
    try {
      res = await fetchFn(joinUrl(cfg.baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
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
      yield { type: 'error', message: `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 400)}` }
      return
    }

    const calls = new Map<number, { id: string; name: string; args: string }>()
    let finish: string | undefined
    let sawDone = false
    let failed = false
    try {
      for await (const ev of sseEvents(res.body)) {
        if (ev === SSE_DONE) {
          sawDone = true
          continue
        }
        const payload = ev as {
          choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string }>
          error?: { message?: string } | null
        }
        if (payload.error && typeof payload.error === 'object') {
          failed = true
          yield { type: 'error', message: payload.error.message ?? 'provider stream error' }
          continue
        }
        const choice = payload.choices?.[0]
        const delta = choice?.delta as
          | {
              content?: unknown
              reasoning_content?: unknown
              reasoning?: unknown
              tool_calls?: Array<{
                index?: number
                id?: string
                function?: { name?: string; arguments?: string }
              }>
            }
          | undefined
        const reasoning = delta?.reasoning_content ?? delta?.reasoning
        if (typeof reasoning === 'string' && reasoning) {
          yield { type: 'reasoning_delta', text: reasoning }
        }
        if (typeof delta?.content === 'string' && delta.content) {
          yield { type: 'text_delta', text: delta.content }
        }
        const tcs = delta?.tool_calls
        for (const [position, tc] of (tcs ?? []).entries()) {
          const index = tc.index ?? position
          const cur = calls.get(index) ?? { id: '', name: '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name && !cur.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          calls.set(index, cur)
        }
        if (choice?.finish_reason) finish = choice.finish_reason
      }
    } catch (e) {
      if (signal?.aborted) return
      yield { type: 'error', message: `stream error: ${String(e)}` }
      return
    }
    if (failed) return
    if (!sawDone && finish === undefined && calls.size === 0) {
      yield { type: 'error', message: 'stream ended before finish_reason' }
      return
    }
    for (const c of calls.values()) {
      const { args, error } = parseToolArgs(c.args)
      yield { type: 'tool_call', id: c.id, name: c.name, args, ...(error ? { argsError: error } : {}) }
    }
    yield { type: 'done', finishReason: finish }
  },
}
