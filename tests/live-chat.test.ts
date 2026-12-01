import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

/**
 * Live smoke test against the real endpoint in the .env file.
 * Skipped unless BESIDES_LIVE=1 so the normal suite stays offline and secret-free.
 */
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

describe.skipIf(!live)('live chat against the configured endpoint', () => {
  it('streams a real assistant reply', async () => {
    const cfg: ProviderConfig = {
      id: 'env-llm',
      name: 'Env Provider',
      protocol: 'openai-chat',
      baseUrl: env.LLM_BASE_URL,
      apiKey: env.LLM_API_KEY,
    }
    const req: ChatRequest = {
      model: env.LLM_MODEL_ID,
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: '只回复两个字：你好' }],
          createdAt: Date.now(),
        },
      ],
    }

    let text = ''
    let reasoning = ''
    let done = false
    let error = ''
    for await (const ev of openAIChatAdapter.stream(req, cfg)) {
      if (ev.type === 'text_delta') text += ev.text
      if (ev.type === 'reasoning_delta') reasoning += ev.text
      if (ev.type === 'error') error = ev.message
      if (ev.type === 'done') done = true
    }

    expect(error).toBe('')
    expect(done).toBe(true)
    expect(text.trim().length).toBeGreaterThan(0)
    expect(reasoning.trim().length).toBeGreaterThan(0)
  }, 60_000)
})
