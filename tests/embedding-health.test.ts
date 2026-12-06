import { beforeEach, describe, expect, it } from 'vitest'
import {
  describeEmbeddingHealth,
  embeddingFingerprint,
  getEmbeddingHealth,
  reportEmbeddingFailure,
  reportEmbeddingSuccess,
  resetEmbeddingHealth,
  setEmbeddingHealth,
  subscribeEmbeddingHealth,
} from '../src/core/embedding-health'

const cfg = { baseUrl: 'https://embed.test/v1', model: 'bge-m3' }

describe('embedding health status', () => {
  beforeEach(() => resetEmbeddingHealth())

  it('describes an unconfigured endpoint and its impact', () => {
    const status = describeEmbeddingHealth(getEmbeddingHealth(), false)
    expect(status.tone).toBe('warn')
    expect(status.text).toContain('未配置')
    expect(status.impact).toContain('关键词搜索')
    expect(embeddingFingerprint(cfg)).toBe('https://embed.test/v1|bge-m3')
  })

  it('describes success and failure reported by real calls', () => {
    reportEmbeddingSuccess(cfg, 120, 1024)
    expect(getEmbeddingHealth()).toMatchObject({ kind: 'ok', source: 'runtime', dimensions: 1024 })
    expect(describeEmbeddingHealth(getEmbeddingHealth(), true).tone).toBe('ok')
    expect(describeEmbeddingHealth(getEmbeddingHealth(), true).text).toContain('1024')

    reportEmbeddingFailure(cfg, 'embedding HTTP 401: bad key', 95)
    expect(getEmbeddingHealth()).toMatchObject({ kind: 'error', httpStatus: 401 })
    const status = describeEmbeddingHealth(getEmbeddingHealth(), true)
    expect(status.tone).toBe('danger')
    expect(status.text).toContain('401')
    expect(status.impact).toContain('文本检索')
  })

  it('keeps a checking state and notifies subscribers', () => {
    const seen: string[] = []
    const unsubscribe = subscribeEmbeddingHealth((health) => seen.push(health.kind))
    setEmbeddingHealth({ kind: 'checking', fingerprint: embeddingFingerprint(cfg) })
    expect(describeEmbeddingHealth(getEmbeddingHealth(), true).tone).toBe('muted')
    unsubscribe()
    expect(seen).toContain('checking')
  })
})
