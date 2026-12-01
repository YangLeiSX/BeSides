import type { Message } from './types'

export const MAX_IMAGES = 6
export const MAX_INPUT_BYTES = 20 * 1024 * 1024
export const MAX_TOTAL_BYTES = 6 * 1024 * 1024
const MAX_EDGE = 1568

/** How many recent user messages keep their images in a request (setting range). */
export const IMAGE_KEEP_MIN = 1
export const IMAGE_KEEP_MAX = 5
export const IMAGE_KEEP_DEFAULT = 2

/** Setting guard: 1–5; anything non-finite falls back to the default. */
export function clampImageTurns(value: number): number {
  const n = Math.trunc(value)
  return Number.isFinite(n)
    ? Math.min(IMAGE_KEEP_MAX, Math.max(IMAGE_KEEP_MIN, n))
    : IMAGE_KEEP_DEFAULT
}

export interface ImageAttachment {
  id: string
  dataUrl: string
  mimeType: string
  name?: string
  bytes: number
}

/** Split `data:image/png;base64,...` for providers that want raw base64. */
export function splitDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl.trim())
  return match ? { mimeType: match[1], base64: match[2] } : null
}

export function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return 0
  return Math.round(((dataUrl.length - comma - 1) * 3) / 4)
}

const newId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('无法读取这张图片'))
    image.src = url
  })
}

/**
 * Downscale and re-encode an image before it enters the transcript. Vision
 * requests are token-expensive and a 12MP phone photo would bloat both IPC and
 * the SQLite row, so cap the long edge at 1568px and prefer WebP.
 */
export async function fileToAttachment(file: File): Promise<ImageAttachment> {
  if (!file.type.startsWith('image/')) throw new Error(`不是图片文件：${file.name}`)
  if (file.size > MAX_INPUT_BYTES) throw new Error(`图片超过 20MB：${file.name}`)
  const url = URL.createObjectURL(file)
  try {
    const image = await loadImage(url)
    const scale = Math.min(1, MAX_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
    const width = Math.max(1, Math.round(image.naturalWidth * scale))
    const height = Math.max(1, Math.round(image.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前环境无法处理图片')
    context.drawImage(image, 0, 0, width, height)
    let dataUrl = canvas.toDataURL('image/webp', 0.9)
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.88)
    }
    const mimeType = dataUrl.slice(5, dataUrl.indexOf(';'))
    return {
      id: newId(),
      dataUrl,
      mimeType,
      name: file.name,
      bytes: estimateDataUrlBytes(dataUrl),
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Convert files and enforce the per-message count/size caps. */
export async function filesToImages(files: File[], existingBytes = 0): Promise<ImageAttachment[]> {
  const images: ImageAttachment[] = []
  let total = existingBytes
  for (const file of files) {
    const image = await fileToAttachment(file)
    if (total + image.bytes > MAX_TOTAL_BYTES) {
      throw new Error('图片总大小超过 6MB，请减少数量或压缩后再发')
    }
    total += image.bytes
    images.push(image)
  }
  return images
}

/**
 * Request view of a transcript where only the most recent `keepTurns`
 * image-bearing user messages still carry their image parts. Without this every
 * historical image is re-sent (and billed) on every turn. The transcript itself
 * is never modified: this only trims what goes into the ChatRequest, so
 * display, storage, FTS and memory — which read text only — are unaffected.
 */
export function trimHistoryImages(messages: Message[], keepTurns: number): Message[] {
  let budget = clampImageTurns(keepTurns)
  const out = messages.slice()
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const m = out[i]
    if (m.role !== 'user' || !m.parts.some((p) => p.type === 'image')) continue
    if (budget > 0) {
      budget -= 1
      continue
    }
    out[i] = { ...m, parts: m.parts.filter((p) => p.type !== 'image') }
  }
  return out
}