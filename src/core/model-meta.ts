import { getFetch, joinUrl } from './http'
import type { ProviderConfig } from './providers/types'

export type ReasoningEffort = 'default' | 'off' | 'low' | 'medium' | 'high'

export interface ModelMeta {
  contextWindow: number
  maxOutputTokens: number
  supportsReasoning: boolean
}

interface CatalogEntry extends ModelMeta {
  test: RegExp
}

/** Local fallback catalog. Remote `/models` metadata wins when it exists. */
const CATALOG: CatalogEntry[] = [
  { test: /claude-(3[-.]7|sonnet-4|opus-4|4[-.]|haiku-4)/i, contextWindow: 200000, maxOutputTokens: 32000, supportsReasoning: true },
  { test: /claude-3[-.]5/i, contextWindow: 200000, maxOutputTokens: 8192, supportsReasoning: false },
  { test: /claude/i, contextWindow: 200000, maxOutputTokens: 8192, supportsReasoning: false },
  { test: /gpt-5/i, contextWindow: 400000, maxOutputTokens: 128000, supportsReasoning: true },
  { test: /(^|[/:])o[134](-|$)/i, contextWindow: 200000, maxOutputTokens: 100000, supportsReasoning: true },
  { test: /gpt-4\.1/i, contextWindow: 1047576, maxOutputTokens: 32768, supportsReasoning: false },
  { test: /gpt-4o/i, contextWindow: 128000, maxOutputTokens: 16384, supportsReasoning: false },
  { test: /qwen3/i, contextWindow: 131072, maxOutputTokens: 32768, supportsReasoning: true },
  { test: /qwen/i, contextWindow: 131072, maxOutputTokens: 8192, supportsReasoning: false },
  { test: /deepseek-reasoner|deepseek-r1/i, contextWindow: 131072, maxOutputTokens: 65536, supportsReasoning: true },
  { test: /deepseek/i, contextWindow: 131072, maxOutputTokens: 8192, supportsReasoning: false },
  { test: /kimi|moonshot/i, contextWindow: 262144, maxOutputTokens: 32768, supportsReasoning: false },
  { test: /glm-4/i, contextWindow: 131072, maxOutputTokens: 16384, supportsReasoning: false },
  { test: /llama/i, contextWindow: 131072, maxOutputTokens: 8192, supportsReasoning: false },
]

function protocolFallback(protocol: ProviderConfig['protocol']): ModelMeta {
  if (protocol === 'anthropic') {
    return { contextWindow: 200000, maxOutputTokens: 8192, supportsReasoning: false }
  }
  if (protocol === 'openai-responses') {
    return { contextWindow: 400000, maxOutputTokens: 128000, supportsReasoning: false }
  }
  return { contextWindow: 131072, maxOutputTokens: 8192, supportsReasoning: false }
}

export function inferModelMeta(modelId: string, protocol: ProviderConfig['protocol']): ModelMeta {
  const id = modelId.trim()
  const match = CATALOG.find((entry) => entry.test.test(id))
  if (match) {
    return {
      contextWindow: match.contextWindow,
      maxOutputTokens: match.maxOutputTokens,
      supportsReasoning: match.supportsReasoning,
    }
  }
  return protocolFallback(protocol)
}

function asPositiveNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

/** Read context/output metadata from common OpenAI-compatible and Anthropic shapes. */
export function readRemoteMeta(item: Record<string, unknown>): Partial<ModelMeta> {
  const topProvider = (item.top_provider ?? item.topProvider ?? {}) as Record<string, unknown>
  const meta = (item.meta ?? {}) as Record<string, unknown>
  const context = asPositiveNumber(
    item.context_length ??
      item.contextLength ??
      item.max_context_length ??
      item.max_model_len ??
      item.context_window ??
      topProvider.context_length ??
      meta.n_ctx_train,
  )
  const output = asPositiveNumber(
    item.max_output_tokens ??
      item.maxOutputTokens ??
      item.max_completion_tokens ??
      item.max_output_length ??
      topProvider.max_completion_tokens,
  )
  return {
    ...(context ? { contextWindow: context } : {}),
    ...(output ? { maxOutputTokens: output } : {}),
  }
}

export type ProbeTone = 'ok' | 'warn' | 'danger'

export interface MetaDetection extends ModelMeta {
  source: 'remote' | 'catalog'
  /** Result of the /models request used for metadata detection. */
  reachability: 'ok' | 'http-error' | 'network-error' | 'skipped'
  httpStatus?: number
  latencyMs?: number
  /** Which limits actually came from the remote response. */
  remoteFields?: Array<'contextWindow' | 'maxOutputTokens'>
  fallbackReason?: 'no-model' | 'no-limits' | 'http-error' | 'network-error' | 'missing-config'
  error?: string
}

/**
 * GET the provider's model list. Anthropic-compatible gateways are inconsistent
 * about auth on this endpoint: `/v1/messages` takes `x-api-key`, but some
 * (Volcengine Ark Agent Plan) only read `Authorization: Bearer` for
 * `/v1/models`. Try `x-api-key` first, then retry once with both headers when
 * the first attempt is rejected.
 */
export async function fetchModelList(
  cfg: Pick<ProviderConfig, 'baseUrl' | 'apiKey' | 'protocol'>,
): Promise<Response> {
  const fetchFn = await getFetch()
  const url = joinUrl(cfg.baseUrl, cfg.protocol === 'anthropic' ? 'v1/models' : 'models')
  const headers: Record<string, string> = {}
  if (cfg.protocol === 'anthropic') {
    headers['x-api-key'] = cfg.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }
  let res = await fetchFn(url, { method: 'GET', headers })
  if (
    cfg.apiKey &&
    cfg.protocol === 'anthropic' &&
    (res.status === 401 || res.status === 403)
  ) {
    res = await fetchFn(url, {
      method: 'GET',
      headers: { ...headers, Authorization: `Bearer ${cfg.apiKey}` },
    })
  }
  return res
}

/**
 * Try the provider's `/models` endpoint for real limits, then fall back to the
 * local catalog. Never throws; a model can always be configured offline.
 * The probe details are kept so the UI can tell "upstream is down" apart from
 * "upstream answered but exposes no limits".
 */
export async function detectModelMeta(
  cfg: Pick<ProviderConfig, 'baseUrl' | 'apiKey' | 'protocol'>,
  modelId: string,
): Promise<MetaDetection> {
  const local = inferModelMeta(modelId, cfg.protocol)
  if (!modelId.trim() || !cfg.baseUrl.trim()) {
    return {
      ...local,
      source: 'catalog',
      reachability: 'skipped',
      fallbackReason: 'missing-config',
    }
  }
  const started = Date.now()
  try {
    const res = await fetchModelList(cfg)
    const latencyMs = Date.now() - started
    if (!res.ok) {
      return {
        ...local,
        source: 'catalog',
        reachability: 'http-error',
        httpStatus: res.status,
        latencyMs,
        fallbackReason: 'http-error',
        error: `HTTP ${res.status}`,
      }
    }
    const json = (await res.json()) as { data?: Array<Record<string, unknown>> }
    const item = (json.data ?? []).find((m) => String(m.id ?? '') === modelId.trim())
    if (!item) {
      return {
        ...local,
        source: 'catalog',
        reachability: 'ok',
        latencyMs,
        fallbackReason: 'no-model',
      }
    }
    const remote = readRemoteMeta(item)
    if (!remote.contextWindow && !remote.maxOutputTokens) {
      return {
        ...local,
        source: 'catalog',
        reachability: 'ok',
        latencyMs,
        fallbackReason: 'no-limits',
      }
    }
    const remoteFields: Array<'contextWindow' | 'maxOutputTokens'> = []
    if (remote.contextWindow) remoteFields.push('contextWindow')
    if (remote.maxOutputTokens) remoteFields.push('maxOutputTokens')
    return {
      contextWindow: remote.contextWindow ?? local.contextWindow,
      maxOutputTokens: remote.maxOutputTokens ?? local.maxOutputTokens,
      supportsReasoning: local.supportsReasoning,
      source: 'remote',
      reachability: 'ok',
      latencyMs,
      remoteFields,
    }
  } catch (e) {
    return {
      ...local,
      source: 'catalog',
      reachability: 'network-error',
      latencyMs: Date.now() - started,
      fallbackReason: 'network-error',
      error: String(e),
    }
  }
}

function shortError(error: string): string {
  const clean = error.replace(/^(Error|TypeError|FetchError):\s*/i, '').trim()
  return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean
}

/** Turn probe details into the one-line status shown next to a model row. */
export function describeMetaDetection(meta: MetaDetection): { tone: ProbeTone; text: string } {
  const ms = meta.latencyMs !== undefined ? `${meta.latencyMs}ms` : '?'
  if (meta.source === 'remote') {
    const both = (meta.remoteFields?.length ?? 0) === 2
    const origin = both
      ? '限制来自接口元数据'
      : meta.remoteFields?.includes('contextWindow')
        ? '上下文来自接口，输出用本地模型表'
        : '输出来自接口，上下文用本地模型表'
    return { tone: 'ok', text: `接口正常 · ${ms} · ${origin}` }
  }
  if (meta.reachability === 'skipped') {
    return { tone: 'warn', text: '未填写 Base URL 或模型 ID，使用本地模型表' }
  }
  if (meta.reachability === 'http-error') {
    if (meta.httpStatus === 404 || meta.httpStatus === 405 || meta.httpStatus === 501) {
      return {
        tone: 'warn',
        text: `HTTP ${meta.httpStatus} · ${ms} · 该接口不提供模型列表，无法判断聊天通断；已用本地模型表`,
      }
    }
    const hint =
      meta.httpStatus === 401 || meta.httpStatus === 403
        ? '鉴权失败，请检查 API Key'
        : meta.httpStatus === 429
          ? '请求被限流'
          : '接口异常'
    return { tone: 'danger', text: `HTTP ${meta.httpStatus} · ${ms} · ${hint}；已用本地模型表` }
  }
  if (meta.reachability === 'network-error') {
    return {
      tone: 'danger',
      text: `接口不可达 · ${ms} · ${shortError(meta.error ?? '网络错误')}；已用本地模型表`,
    }
  }
  if (meta.fallbackReason === 'no-model') {
    return { tone: 'warn', text: `接口正常 · ${ms} · 列表中没有该模型；已用本地模型表` }
  }
  return { tone: 'warn', text: `接口正常 · ${ms} · 未返回上下文/输出限制；已用本地模型表` }
}
