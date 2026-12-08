import { beforeEach, describe, expect, it, vi } from 'vitest'

const { completeMock } = vi.hoisted(() => ({ completeMock: vi.fn() }))
vi.mock('../src/core/providers/complete', () => ({ complete: completeMock }))

import { cleanManualTitle, cleanTitle, generateTitle } from '../src/core/title'
import type { ProviderConfig } from '../src/core/providers/types'

const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'http://x/v1',
  apiKey: 'k',
}

describe('conversation titles', () => {
  beforeEach(() => {
    completeMock.mockReset()
  })

  it('cleans quotes, prefixes and trailing punctuation', () => {
    expect(cleanTitle('标题：「设计评审记录」。')).toBe('设计评审记录')
    expect(cleanTitle('"Navigation Review"\nignored')).toBe('Navigation Review')
    expect(cleanTitle('title: 侧边栏调整！')).toBe('侧边栏调整')
    expect(cleanTitle('')).toBe('')
  })

  it('normalises a manually edited title without splitting surrogate pairs', async () => {
    expect(cleanManualTitle('  设计  评审  ')).toBe('设计 评审')
    expect(cleanManualTitle('')).toBe('')
    const long = Array.from({ length: 35 }, () => '📝').join('')
    expect(Array.from(cleanManualTitle(long))).toHaveLength(30)
  })

  it('uses the utility config and model for the title call', async () => {
    completeMock.mockResolvedValue('「导航结构评审」')
    const title = await generateTitle('帮我总结评审', '结论是通过', cfg, 'small')
    expect(title).toBe('导航结构评审')
    expect(completeMock).toHaveBeenCalledTimes(1)
    const [prompt, config, model, maxTokens, options] = completeMock.mock.calls[0]
    expect(prompt).toContain('帮我总结评审')
    expect(prompt).toContain('结论是通过')
    expect(config).toBe(cfg)
    expect(model).toBe('small')
    expect(maxTokens).toBe(512)
    expect(options).toEqual({ reasoning: 'off', label: 'title' })
  })
})