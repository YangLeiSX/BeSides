/**
 * Last known state of the embedding endpoint. `embedTexts` writes here on every
 * real request, so a background indexing failure no longer disappears into a
 * catch block: the settings page can show the last success/failure and when it
 * happened. No keys are ever stored here.
 */
import type { Settings } from './settings'

export type EmbeddingHealthKind = 'unknown' | 'checking' | 'ok' | 'error'
export type EmbeddingHealthSource = 'probe' | 'runtime'

export interface EmbeddingHealth {
  kind: EmbeddingHealthKind
  /** baseUrl + model at the time of the result; a changed config invalidates it. */
  fingerprint?: string
  source?: EmbeddingHealthSource
  latencyMs?: number
  dimensions?: number
  error?: string
  httpStatus?: number
  at?: number
}

export interface EmbeddingStatusText {
  tone: 'muted' | 'ok' | 'warn' | 'danger'
  text: string
  impact: string
}

let current: EmbeddingHealth = { kind: 'unknown' }
const listeners = new Set<(health: EmbeddingHealth) => void>()

export function getEmbeddingHealth(): EmbeddingHealth {
  return current
}

export function subscribeEmbeddingHealth(listener: (health: EmbeddingHealth) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setEmbeddingHealth(next: EmbeddingHealth): void {
  current = next
  for (const listener of listeners) listener(next)
}

export function resetEmbeddingHealth(): void {
  setEmbeddingHealth({ kind: 'unknown' })
}

export function embeddingFingerprint(cfg: Pick<Settings['embedding'], 'baseUrl' | 'model'>): string {
  return `${cfg.baseUrl.trim()}|${cfg.model.trim()}`
}

function shortError(error: string): string {
  const clean = error.replace(/^(Error|TypeError|FetchError):\s*/i, '').trim()
  return clean.length > 110 ? `${clean.slice(0, 110)}…` : clean
}

function clock(at?: number): string {
  if (!at) return ''
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

export function reportEmbeddingSuccess(
  cfg: Pick<Settings['embedding'], 'baseUrl' | 'model'>,
  latencyMs: number,
  dimensions?: number,
): void {
  setEmbeddingHealth({
    kind: 'ok',
    fingerprint: embeddingFingerprint(cfg),
    source: 'runtime',
    latencyMs,
    dimensions,
    at: Date.now(),
  })
}

export function reportEmbeddingFailure(
  cfg: Pick<Settings['embedding'], 'baseUrl' | 'model'>,
  error: string,
  latencyMs?: number,
): void {
  const match = /HTTP (\d+)/.exec(error)
  setEmbeddingHealth({
    kind: 'error',
    fingerprint: embeddingFingerprint(cfg),
    source: 'runtime',
    error: shortError(error),
    httpStatus: match ? Number(match[1]) : undefined,
    latencyMs,
    at: Date.now(),
  })
}

/** Status line plus the concrete impact of the current state. */
export function describeEmbeddingHealth(
  health: EmbeddingHealth,
  configured: boolean,
): EmbeddingStatusText {
  if (!configured) {
    return {
      tone: 'warn',
      text: '未配置嵌入服务（Base URL 或模型为空）',
      impact:
        '知识库导入与检索不可用；历史语义搜索关闭；聊天、关键词搜索、记忆和标题不受影响。',
    }
  }
  if (health.kind === 'checking') {
    return { tone: 'muted', text: '正在检测嵌入服务…', impact: '' }
  }
  if (health.kind === 'ok') {
    const bits = [clock(health.at), health.latencyMs !== undefined ? `${health.latencyMs}ms` : '']
    if (health.dimensions) bits.push(`维度 ${health.dimensions}`)
    return {
      tone: 'ok',
      text: `嵌入服务正常 · ${bits.filter(Boolean).join(' · ')}`,
      impact: '',
    }
  }
  if (health.kind === 'error') {
    const bits = [clock(health.at)]
    if (health.latencyMs !== undefined) bits.push(`耗时 ${health.latencyMs}ms`)
    return {
      tone: 'danger',
      text: `嵌入服务不可用 · ${bits.filter(Boolean).join(' · ')} · ${health.error ?? '未知错误'}`,
      impact:
        '知识库导入会失败；知识库检索回退为文本检索；历史语义搜索退化为关键词；聊天不受影响。',
    }
  }
  return {
    tone: 'muted',
    text: '尚未检测；可点「检测连接」，或直接使用知识库/历史搜索。',
    impact: '',
  }
}
