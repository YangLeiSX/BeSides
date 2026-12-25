import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/core/providers/complete', () => ({
  complete: vi.fn(),
}))

import { complete } from '../src/core/providers/complete'
import {
  buildAnnotationInput,
  buildAnnotationPrompt,
  generateAnnotations,
  parseMessageAnnotations,
  type AnnotationInput,
  type AnnotationMemoryInput,
} from '../src/core/heartspeech-annotations'
import type { Message } from '../src/core/types'

const mockedComplete = vi.mocked(complete)

const memories: AnnotationMemoryInput[] = [
  {
    memoryId: 'mem-active',
    content: '用户偏好中文回答',
    version: 2,
    date: '2026-12-23',
    validFrom: '2026-12-23T00:00:00Z',
    validTo: null,
  },
  {
    memoryId: 'mem-expired',
    content: '用户使用旧工具',
    version: 1,
    date: '2026-12-01',
    validFrom: '2026-12-01T00:00:00Z',
    validTo: '2026-12-10T00:00:00Z',
  },
]

const input: AnnotationInput = {
  context: [{ id: 'c1', role: 'assistant', text: '上一轮提到机器是旧型号。' }],
  user: { id: 'u1', text: '帮我核对这个计算结果' },
  assistant: { text: '结论是 2.37 倍，另外我认为机器会明显变慢。' },
  tools: [
    {
      id: 'call-1',
      name: 'calculate',
      args: { expression: '(0.8/0.6)**3' },
      result: '{"result":2.370370370370371}',
    },
  ],
  memories,
}

describe('heartspeech annotation input', () => {
  it('extracts latest turn evidence plus prior conversation context', () => {
    const messages: Message[] = [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: '旧问题' }], createdAt: 1 },
      {
        id: 'a0',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '旧内部思考' },
          { type: 'text', text: '旧回答' },
        ],
        createdAt: 2,
      },
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: '新问题' }], createdAt: 3 },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '内部思考' },
          { type: 'tool_call', id: 'call-1', name: 'calculate', args: { expression: '1+1' } },
        ],
        createdAt: 4,
      },
      {
        id: 't1',
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            id: 'call-1',
            name: 'calculate',
            content: '{"result":2}',
            status: 'done',
          },
        ],
        createdAt: 5,
      },
      {
        id: 'a2',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '隐藏的思考不进入注释证据包' },
          { type: 'text', text: '新回答' },
        ],
        createdAt: 6,
      },
    ]
    const built = buildAnnotationInput(messages, 'a2', memories)
    expect(built).not.toBeNull()
    expect(built?.context).toEqual([
      { id: 'u0', role: 'user', text: '旧问题' },
      { id: 'a0', role: 'assistant', text: '旧回答' },
    ])
    expect(built?.user).toEqual({ id: 'u1', text: '新问题' })
    expect(built?.assistant.text).toBe('新回答')
    expect(built?.tools).toEqual([
      {
        id: 'call-1',
        name: 'calculate',
        args: { expression: '1+1' },
        result: '{"result":2}',
      },
    ])
    expect(built?.memories).toHaveLength(2)
    expect(JSON.stringify(built)).not.toContain('内部思考')
    expect(JSON.stringify(built)).not.toContain('旧内部思考')
    expect(buildAnnotationInput(messages, 'a0', memories)?.context).toEqual([])
    expect(buildAnnotationInput(messages, 'missing', memories)).toBeNull()
  })

  it('bounds prior context to the most recent messages', () => {
    const messages: Message[] = []
    for (let i = 0; i < 10; i += 1) {
      messages.push({
        id: `m${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        parts: [{ type: 'text', text: `第 ${i} 条` }],
        createdAt: i + 1,
      })
    }
    messages.push({
      id: 'u-latest',
      role: 'user',
      parts: [{ type: 'text', text: '现在的问题' }],
      createdAt: 20,
    })
    messages.push({
      id: 'a-latest',
      role: 'assistant',
      parts: [{ type: 'text', text: '现在的回答' }],
      createdAt: 21,
    })
    const built = buildAnnotationInput(messages, 'a-latest', memories)
    expect(built?.context.map((m) => m.id)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9'])
  })

  it('builds a prompt that lists every allowed evidence id and the reply', () => {
    const prompt = buildAnnotationPrompt(input)
    expect(prompt).toContain('[id=c1 role=assistant]')
    expect(prompt).toContain('[id=u1]')
    expect(prompt).toContain('[id=call-1 name=calculate]')
    expect(prompt).toContain('[id=mem-active v=2')
    expect(prompt).toContain('[id=mem-expired v=1')
    expect(prompt).toContain(input.assistant.text)
    expect(prompt).toContain('"whispers"')
  })
})

describe('heartspeech annotation validation', () => {
  const now = Date.parse('2026-12-23T12:00:00Z')

  it('keeps only traceable, non-filler whispers and resolves memory refs from the snapshot', () => {
    const raw = JSON.stringify({
      whispers: [
        {
          text: '他只要核对计算，别顺手扩成整机评估。',
          evidence: [
            { kind: 'user', id: 'u1' },
            { kind: 'tool', id: 'call-1', label: '伪造标签' },
          ],
        },
        { text: '嗯，让我想想。', evidence: [{ kind: 'user', id: 'u1' }] },
        { text: '这个来源不存在。', evidence: [{ kind: 'user', id: 'u-nope' }] },
        { text: '没有证据的推演。', evidence: [] },
        { text: '类型对不上。', evidence: [{ kind: 'tool', id: 'u1' }] },
        { text: '他只要核对计算，别顺手扩成整机评估。', evidence: [{ kind: 'user', id: 'u1' }] },
        {
          text: '前文已说明机器是旧型号，不能算未核实。',
          evidence: [{ kind: 'context', id: 'c1' }],
        },
      ],
      memoryRefs: ['mem-active', 'mem-active', 'mem-expired', 'mem-nope'],
      sources: ['verified', 'verified', { kind: 'inferred', note: '机器会变慢未核实' }, 'bogus'],
    })
    const result = parseMessageAnnotations(raw, input, now)
    expect(result.whispers).toEqual([
      {
        text: '他只要核对计算，别顺手扩成整机评估。',
        evidence: [
          { kind: 'user', id: 'u1' },
          { kind: 'tool', id: 'call-1', label: 'calculate' },
        ],
      },
      {
        text: '前文已说明机器是旧型号，不能算未核实。',
        evidence: [{ kind: 'context', id: 'c1', label: '助手' }],
      },
    ])
    expect(result.memoryRefs).toEqual([
      {
        memoryId: 'mem-active',
        content: '用户偏好中文回答',
        version: 2,
        date: '2026-12-23',
        validFrom: '2026-12-23T00:00:00Z',
        validTo: null,
      },
      {
        memoryId: 'mem-expired',
        content: '用户使用旧工具',
        version: 1,
        date: '2026-12-01',
        validFrom: '2026-12-01T00:00:00Z',
        validTo: '2026-12-10T00:00:00Z',
        expired: true,
      },
    ])
    expect(result.sources).toEqual([
      { kind: 'verified' },
      { kind: 'inferred', note: '机器会变慢未核实' },
    ])
  })

  it('caps whispers and tolerates fenced JSON', () => {
    const whispers = [1, 2, 3, 4, 5].map((n) => ({
      text: `第 ${n} 条有证据的提醒`,
      evidence: [{ kind: 'tool', id: 'call-1' }],
    }))
    const raw = '```json\n' + JSON.stringify({ whispers, memoryRefs: [], sources: [] }) + '\n```'
    expect(parseMessageAnnotations(raw, input).whispers).toHaveLength(3)
  })

  it('degrades silently on malformed output', () => {
    expect(parseMessageAnnotations('not json', input)).toEqual({
      whispers: [],
      memoryRefs: [],
      sources: [],
    })
    expect(parseMessageAnnotations('', input)).toEqual({
      whispers: [],
      memoryRefs: [],
      sources: [],
    })
  })
})

describe('generateAnnotations', () => {
  beforeEach(() => {
    mockedComplete.mockReset()
  })

  it('runs as a reasoning-off utility job labelled heartspeech', async () => {
    mockedComplete.mockResolvedValue(
      JSON.stringify({
        whispers: [{ text: '先核对数字，再谈机器变慢。', evidence: [{ kind: 'tool', id: 'call-1' }] }],
        memoryRefs: ['mem-active'],
        sources: ['verified', 'inferred'],
      }),
    )
    const config = {
      id: 'p',
      name: 'provider',
      protocol: 'openai-chat' as const,
      baseUrl: 'http://localhost',
      apiKey: 'k',
    }
    const result = await generateAnnotations(input, config, 'utility-model')
    expect(mockedComplete).toHaveBeenCalledWith(
      expect.stringContaining('[id=call-1 name=calculate]'),
      config,
      'utility-model',
      512,
      { reasoning: 'off', label: 'heartspeech' },
    )
    expect(result.whispers).toHaveLength(1)
    expect(result.memoryRefs.map((m) => m.memoryId)).toEqual(['mem-active'])
    expect(result.sources.map((s) => s.kind)).toEqual(['verified', 'inferred'])
  })
})
