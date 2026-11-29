import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }))

vi.mock('../src/core/http', () => ({
  getFetch: vi.fn(async () => fetchMock),
  joinUrl: (base: string, path: string) => base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, ''),
}))

import { anthropicAdapter } from '../src/core/providers/anthropic'
import { openAIChatAdapter } from '../src/core/providers/openai-chat'
import { openAIResponsesAdapter } from '../src/core/providers/openai-responses'
import { estimateDataUrlBytes, splitDataUrl } from '../src/core/images'
import type { ChatRequest, Message } from '../src/core/types'
import type { ProviderConfig } from '../src/core/providers/types'

const dataUrl = 'data:image/png;base64,AAAA'
const cfg: ProviderConfig = {
  id: 'p',
  name: 'p',
  protocol: 'openai-chat',
  baseUrl: 'https://example.test/v1',
  apiKey: 'k',
}

const user = (parts: Message['parts']): Message => ({
  id: 'u1',
  role: 'user',
  parts,
  createdAt: 0,
})

function request(messages: Message[]): ChatRequest {
  return { model: 'm', messages }
}

function doneResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

async function bodyOf(adapter: { stream: (req: ChatRequest, cfg: ProviderConfig) => AsyncGenerator<unknown> }, req: ChatRequest) {
  fetchMock.mockResolvedValue(doneResponse())
  for await (const _event of adapter.stream(req, cfg)) {
    // drain
  }
  const calls = fetchMock.mock.calls
  return JSON.parse(String((calls[calls.length - 1][1] as RequestInit).body))
}

describe('image parts in provider requests', () => {
  beforeEach(() => fetchMock.mockReset())

  it('openai-chat sends content parts with image_url', async () => {
    const body = await bodyOf(
      openAIChatAdapter,
      request([
        user([
          { type: 'text', text: '看看这张图' },
          { type: 'image', dataUrl, mimeType: 'image/png', name: 'a.png' },
        ]),
      ]),
    )
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: '看看这张图' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ])
  })

  it('anthropic sends base64 image blocks', async () => {
    const body = await bodyOf(
      anthropicAdapter,
      request([
        user([
          { type: 'text', text: '看看这张图' },
          { type: 'image', dataUrl, mimeType: 'image/png' },
        ]),
      ]),
    )
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: '看看这张图' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
  })

  it('responses sends input_image items', async () => {
    const body = await bodyOf(
      openAIResponsesAdapter,
      request([
        user([
          { type: 'text', text: '看看这张图' },
          { type: 'image', dataUrl, mimeType: 'image/png' },
        ]),
      ]),
    )
    expect(body.input[0].content).toEqual([
      { type: 'input_text', text: '看看这张图' },
      { type: 'input_image', image_url: dataUrl },
    ])
  })

  it('supports an image-only message without an empty text part', async () => {
    const chat = await bodyOf(
      openAIChatAdapter,
      request([user([{ type: 'image', dataUrl, mimeType: 'image/png' }])]),
    )
    expect(chat.messages[0].content).toEqual([{ type: 'image_url', image_url: { url: dataUrl } }])

    const responses = await bodyOf(
      openAIResponsesAdapter,
      request([user([{ type: 'image', dataUrl, mimeType: 'image/png' }])]),
    )
    expect(responses.input[0].content).toEqual([{ type: 'input_image', image_url: dataUrl }])
  })
})

describe('image helpers', () => {
  it('splits a data URL into media type and base64', () => {
    expect(splitDataUrl(dataUrl)).toEqual({ mimeType: 'image/png', base64: 'AAAA' })
    expect(splitDataUrl('https://example.test/a.png')).toBeNull()
  })

  it('estimates decoded bytes', () => {
    expect(estimateDataUrlBytes(dataUrl)).toBe(3)
    expect(estimateDataUrlBytes('not-a-data-url')).toBe(0)
  })
})