import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { generateTitle } from '../src/core/title'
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

describe.skipIf(!live)('live conversation title', () => {
  it('produces a short usable title', async () => {
    const title = await generateTitle(
      '帮我总结今天的设计评审，并列出待办。',
      '结论：导航结构通过评审；待办是统一标题字号、补聚焦光晕、把知识库绑定放进对话头部。',
      cfg,
      env.LLM_MODEL_ID,
    )
    expect(title.length).toBeGreaterThan(0)
    expect(title.length).toBeLessThanOrEqual(30)
    expect(title).not.toMatch(/^["'「《]/)
  }, 60_000)
})