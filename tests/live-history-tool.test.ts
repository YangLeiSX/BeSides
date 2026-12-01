import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { HISTORY_TOOL_SCHEMAS } from '../src/core/history-tools'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import type { ChatRequest, Message, StreamEvent } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

/** Live check: the real model selects and uses the history tools. BESIDES_LIVE=1. */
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

describe.skipIf(!live)('live history tools', () => {
  it('selects search_conversations and answers from its result', async () => {
    const question = '我的历史对话里提到过一个项目代号，请调用 search_conversations 查一下。'
    const first = await collect({
      model: env.LLM_MODEL_ID,
      messages: [user(question)],
      tools: HISTORY_TOOL_SCHEMAS,
    })
    const call = first.find((e) => e.type === 'tool_call')
    expect(call).toBeTruthy()
    if (call?.type !== 'tool_call') return
    expect(call.name).toBe('search_conversations')
    const query = String((call.args as { query?: string })?.query ?? '').trim()
    expect(query.length).toBeGreaterThan(0)

    const result = JSON.stringify({
      count: 1,
      results: [
        {
          conversationId: 'conv-42',
          messageId: 'm-7',
          title: '项目代号记录',
          date: '2026-11-20 10:00',
          role: 'user',
          archived: false,
          snippet: '项目代号是 BlueFin，部署目录 /srv/bluefin。',
        },
      ],
      hint: '片段可能被截断；回答用户前如果缺上下文，调用 read_conversation。',
    })
    const followUp: Message[] = [
      user(question),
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
            content: result,
          },
        ],
        createdAt: Date.now(),
      },
      user('根据工具结果，项目代号是什么？只回答代号。'),
    ]
    const second = await collect({
      model: env.LLM_MODEL_ID,
      messages: followUp,
      tools: HISTORY_TOOL_SCHEMAS,
    })
    const text = second
      .filter((e): e is { type: 'text_delta'; text: string } => e.type === 'text_delta')
      .map((e) => e.text)
      .join('')
    expect(second.find((e) => e.type === 'error')).toBeUndefined()
    expect(text.toLowerCase()).toContain('bluefin')
  }, 120_000)
})