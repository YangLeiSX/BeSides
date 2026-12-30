import { describe, expect, it } from 'vitest'
import type { ToolSchema } from '../src/core/types'
import {
  createToolCallGuard,
  formatAvailableTools,
  isKnownTool,
  MAX_TOOL_CALL_RETRIES,
  parsePseudoToolCalls,
  stripPseudoToolCalls,
} from '../src/core/tool-validation'

const schemas: ToolSchema[] = [
  {
    name: 'get_time_info',
    parameters: { type: 'object', properties: { timezone: { type: 'string' } } },
  },
  {
    name: 'web_search',
    parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
  },
]

describe('tool whitelist', () => {
  it('accepts only advertised names', () => {
    expect(isKnownTool('web_search', schemas)).toBe(true)
    expect(isKnownTool('get_time_info', schemas)).toBe(true)
    expect(isKnownTool('Bash', schemas)).toBe(false)
    expect(isKnownTool('web_search ', schemas)).toBe(false)
  })

  it('never whitelists a provider-native tool, which has no client dispatch', () => {
    const withProvider: ToolSchema[] = [
      ...schemas,
      {
        name: 'provider:deepseek_web_search',
        parameters: { type: 'object', properties: {} },
        providerTool: { type: 'deepseek_web_search' },
      },
    ]
    expect(isKnownTool('provider:deepseek_web_search', withProvider)).toBe(false)
    expect(isKnownTool('web_search', withProvider)).toBe(true)
  })

  it('lists available tools with parameter hints', () => {
    expect(formatAvailableTools(schemas)).toBe(
      'get_time_info(timezone), web_search(query, limit)',
    )
    expect(formatAvailableTools([])).toBe('（无）')
  })

  it('omits provider-native tools from the advertised list', () => {
    expect(
      formatAvailableTools([
        ...schemas,
        {
          name: 'provider:deepseek_web_search',
          parameters: { type: 'object', properties: {} },
          providerTool: { type: 'deepseek_web_search' },
        },
      ]),
    ).toBe('get_time_info(timezone), web_search(query, limit)')
    expect(
      formatAvailableTools([
        {
          name: 'provider:deepseek_web_search',
          parameters: { type: 'object', properties: {} },
          providerTool: { type: 'deepseek_web_search' },
        },
      ]),
    ).toBe('（无）')
  })

  it('caps a long tool list so the error stays small', () => {
    const many: ToolSchema[] = Array.from({ length: 40 }, (_, i) => ({
      name: `tool_${i}`,
      parameters: {},
    }))
    const text = formatAvailableTools(many)
    expect(text).toContain('tool_0()')
    expect(text).toContain('等 40 个工具')
    expect(text.length).toBeLessThanOrEqual(400)
  })
})

describe('pseudo tool calls written into prose', () => {
  const hallucinated =
    '<tool_call> <function=Bash> <parameter=query> 耳鬼出风 歌曲 </parameter> </function> </tool_call>'

  it('parses the XML-ish shape the model emitted', () => {
    const calls = parsePseudoToolCalls(hallucinated)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].args).toEqual({ query: '耳鬼出风 歌曲' })
    expect(calls[0].raw).toBe(hallucinated)
  })

  it('parses the Qwen/Hermes JSON body', () => {
    const text = '<tool_call>\n{"name": "Bash", "arguments": {"query": "耳鬼出风"}}\n</tool_call>'
    const calls = parsePseudoToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].args).toEqual({ query: '耳鬼出风' })
  })

  it('accepts JSON arguments serialized as a string', () => {
    const text = '<tool_call>{"name":"Bash","arguments":"{\\"query\\":\\"x\\"}"}</tool_call>'
    expect(parsePseudoToolCalls(text)[0].args).toEqual({ query: 'x' })
  })

  it('reads a JSON body that the model fenced inside the tags', () => {
    const text = '<tool_call>\n```json\n{"name": "Bash", "arguments": {"query": "x"}}\n```\n</tool_call>'
    const calls = parsePseudoToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].args).toEqual({ query: 'x' })
  })

  it('parses the Anthropic <invoke> shape', () => {
    const text =
      '<function_calls><invoke name="Bash"><parameter name="query">x</parameter></invoke></function_calls>'
    const calls = parsePseudoToolCalls(text)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('Bash')
    expect(calls[0].args).toEqual({ query: 'x' })
  })

  it('parses a self-closing tag without swallowing the next block', () => {
    const text =
      '<tool_call name="Bash" arguments=\'{"query":"a"}\'/>' +
      '<tool_call><function=web_search><parameter=query>b</parameter></function></tool_call>'
    const calls = parsePseudoToolCalls(text)
    expect(calls.map((c) => c.name)).toEqual(['Bash', 'web_search'])
    expect(calls[0].args).toEqual({ query: 'a' })
  })

  it('parses multiple parameters and several calls', () => {
    const text = [
      '<tool_call><function=Bash><parameter=query>a</parameter><parameter=limit>3</parameter></function></tool_call>',
      '<tool_call><function=web_search><parameter=query>b</parameter></function></tool_call>',
    ].join('\n')
    const calls = parsePseudoToolCalls(text)
    expect(calls.map((c) => c.name)).toEqual(['Bash', 'web_search'])
    expect(calls[0].args).toEqual({ query: 'a', limit: '3' })
  })

  it('ignores malformed blocks', () => {
    expect(parsePseudoToolCalls('<tool_call><function=></function></tool_call>')).toEqual([])
    expect(parsePseudoToolCalls('<tool_call><parameter=query>x</parameter></tool_call>')).toEqual([])
    expect(parsePseudoToolCalls('<function=Bash><parameter=query>x</parameter></function>')).toEqual([])
    expect(parsePseudoToolCalls('<tool_call>{"arguments":{}}</tool_call>')).toEqual([])
  })

  it('treats fenced and inline code as documentation', () => {
    const fenced = `有的模型会这样写：\n\n\`\`\`\n${hallucinated}\n\`\`\`\n\n但这不是真的调用。`
    expect(parsePseudoToolCalls(fenced)).toEqual([])
    expect(parsePseudoToolCalls(`例如 \`${hallucinated}\` 这种写法`)).toEqual([])
  })

  it('returns known names too, so the caller can ask for the protocol', () => {
    const text = [
      hallucinated,
      '<tool_call><function=web_search><parameter=query>y</parameter></function></tool_call>',
    ].join(' ')
    const calls = parsePseudoToolCalls(text)
    expect(calls.map((c) => c.name)).toEqual(['Bash', 'web_search'])
    expect(isKnownTool(calls[1].name, schemas)).toBe(true)
  })

  it('strips matched raw blocks from the displayed answer', () => {
    const calls = parsePseudoToolCalls(`请先查一下：${hallucinated}`)
    expect(stripPseudoToolCalls(`请先查一下：${hallucinated}`, calls)).toBe('请先查一下：')
  })

  it('strips repeated identical pseudo calls at their own positions', () => {
    const block = '<tool_call>{"name":"get_time_info","arguments":{}}</tool_call>'
    const text = `X${block}Y${block}Z`
    const calls = parsePseudoToolCalls(text)
    expect(calls).toHaveLength(2)
    expect(stripPseudoToolCalls(text, calls)).toBe('XYZ')
  })

  it('leaves documentation occurrences in code alone while stripping the real call', () => {
    const block = '<tool_call>{"name":"get_time_info","arguments":{}}</tool_call>'
    const text = `示例 \`${block}\` 然后 X${block}Y`
    const calls = parsePseudoToolCalls(text)
    expect(calls).toHaveLength(1)
    const stripped = stripPseudoToolCalls(text, calls)
    expect(stripped).toContain('示例')
    expect(stripped).toContain(block)
    expect(stripped.endsWith('XY')).toBe(true)
  })
})

describe('tool call retry guard', () => {
  it('allows two corrections then stops, and clears on success', () => {
    expect(MAX_TOOL_CALL_RETRIES).toBe(2)
    const guard = createToolCallGuard()
    expect(guard.recordFailure()).toEqual({ count: 1, shouldStop: false })
    expect(guard.recordFailure()).toEqual({ count: 2, shouldStop: false })
    expect(guard.recordFailure()).toEqual({ count: 3, shouldStop: true })
    guard.recordSuccess()
    expect(guard.count).toBe(0)
    expect(guard.recordFailure()).toEqual({ count: 1, shouldStop: false })
  })

  it('honours a custom limit', () => {
    const guard = createToolCallGuard(1)
    expect(guard.recordFailure().shouldStop).toBe(false)
    expect(guard.recordFailure().shouldStop).toBe(true)
  })
})
