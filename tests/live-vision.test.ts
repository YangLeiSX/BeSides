import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

/** Live check: a real multimodal endpoint receives an inline image. BESIDES_LIVE=1. */
function readEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (const line of readFileSync((process.env.BESIDES_ENV_PATH ?? '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/)
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch {
    // no env file
  }
  return out
}

const env = readEnv()
const live = process.env.BESIDES_LIVE === '1' && Boolean(env.LLM_BASE_URL)

const cfg: ProviderConfig = {
  id: 'env-llm',
  name: 'Env Provider',
  protocol: 'openai-chat',
  baseUrl: env.LLM_BASE_URL,
  apiKey: env.LLM_API_KEY,
}

// 64x64 solid red PNG, so the expected answer is unambiguous.
const redPng =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAACQSURBVHhe7dAxAQAwDICwyal/PfPSGsABHHk4eX9mzRpA0aQBFE0aQNGkARRNGkDRpAEUTRpA0aQBFE0aQNGkARRNGkDRpAEUTRpA0aQBFE0aQNGkARRNGkDRpAEUTRpA0aQBFE0aQNGkARRNGkDRpAEUTRpA0aQBFE0aQNGkARRNGkDRpAEUTRpA0UQ+YPYARuyx/74AYy8AAAAASUVORK5CYII='

const message: Message = {
  id: 'u1',
  role: 'user',
  parts: [
    { type: 'text', text: '这张图片是什么颜色？只回答颜色。' },
    { type: 'image', dataUrl: `data:image/png;base64,${redPng}`, mimeType: 'image/png' },
  ],
  createdAt: 0,
}

describe.skipIf(!live)('live vision input', () => {
  it('describes an inline image', async () => {
    const req: ChatRequest = { model: env.LLM_MODEL_ID, messages: [message], maxTokens: 64 }
    const events: StreamEvent[] = []
    for await (const event of openAIChatAdapter.stream(req, cfg)) events.push(event)
    const text = events
      .filter((e): e is { type: 'text_delta'; text: string } => e.type === 'text_delta')
      .map((e) => e.text)
      .join('')
    expect(events.find((e) => e.type === 'error')).toBeUndefined()
    expect(text.toLowerCase()).toMatch(/red|红/)
  }, 90_000)
})