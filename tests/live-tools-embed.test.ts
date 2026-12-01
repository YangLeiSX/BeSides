import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { embedTexts } from '../src/core/kb'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

/** Live checks against the endpoints from .env. Run with BESIDES_LIVE=1. */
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

const user = (text: string): Message => ({
  id: `u-${Date.now()}`,
  role: 'user',
  parts: [{ type: 'text', text }],
  createdAt: Date.now(),
})

async function collect(req: ChatRequest): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const ev of openAIChatAdapter.stream(req, cfg)) out.push(ev)
  return out
}

describe.skipIf(!live)('live embeddings', () => {
  it('embeds a batch and returns one vector per input', async () => {
    const vectors = await embedTexts(['你好', '世界', 'bge-m3 测试'], {
      baseUrl: env.EMBED_BASE_URL,
      apiKey: env.EMBED_API_KEY,
      model: env.EMBED_MODEL_ID,
    })
    expect(vectors).toHaveLength(3)
    expect(vectors[0].length).toBeGreaterThan(0)
    expect(vectors[0].length).toBe(vectors[1].length)
    expect(vectors[0].some((n) => n !== 0)).toBe(true)
  }, 60_000)
})

describe.skipIf(!live)('live tool calling', () => {
  const tools = [
    {
      name: 'get_weather',
      description: '查询某城市天气',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
    },
  ]

  it('parses a real function call and round-trips the result', async () => {
    const first = await collect({ model: env.LLM_MODEL_ID, messages: [user('用 get_weather 工具查询北京天气。')], tools })
    const call = first.find((e) => e.type === 'tool_call')
    expect(call).toBeTruthy()
    if (call?.type !== 'tool_call') return
    expect(call.name).toBe('get_weather')
    expect((call.args as { city?: string }).city).toBeTruthy()

    const followUp: Message[] = [
      user('用 get_weather 工具查询北京天气。'),
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: '' },
          { type: 'tool_call', id: call.id, name: call.name, args: call.args },
        ],
        createdAt: Date.now(),
      },
      {
        id: 't1',
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            id: call.id,
            name: call.name,
            content: '晴，27 摄氏度',
          },
        ],
        createdAt: Date.now(),
      },
    ]
    const second = await collect({ model: env.LLM_MODEL_ID, messages: followUp, tools })
    const text = second
      .filter((e): e is { type: 'text_delta'; text: string } => e.type === 'text_delta')
      .map((e) => e.text)
      .join('')
    const failure = second.find((e) => e.type === 'error')
    expect(failure).toBeUndefined()
    expect(text.trim().length).toBeGreaterThan(0)
  }, 90_000)
})