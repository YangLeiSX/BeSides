import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runMemoryPipeline, type MemoryStore } from '../src/core/memory-pipeline'
import type { Message } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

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

describe.skipIf(!live)('live memory pipeline', () => {
  it('extracts and saves a stable personal fact', async () => {
    const ops: Array<Record<string, unknown>> = []
    const store: MemoryStore = {
      listMemories: async () => [],
      applyMemories: async (incoming) => {
        ops.push(...incoming)
        return incoming.map((op) => ({
          action: String(op.action),
          status: 'applied' as const,
          id: String(op.id ?? 'mock'),
          entry: { ...op, updatedAt: Date.now() },
        }))
      },
    }
    const conversation: Message[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: '我叫李遥，是一名前端工程师。请以后用中文、简短地回答我。' }],
        createdAt: Date.now(),
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: '好的，李遥。以后我用中文简短回答。' }],
        createdAt: Date.now(),
      },
    ]
    const count = await runMemoryPipeline(conversation, cfg, env.LLM_MODEL_ID, 'global', store)
    console.log(
      'memory ops:',
      JSON.stringify(ops.map((op) => ({ action: op.action, content: op.content }))),
    )
    expect(count).toBeGreaterThan(0)
    expect(ops.some((op) => /李遥|前端|中文/.test(String(op.content)))).toBe(true)
  }, 120_000)
})