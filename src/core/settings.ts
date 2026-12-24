/** Settings model shared by App, the pages and the provider editors. */
import { clampImageTurns } from './images'
import type { ProviderConfig } from './providers'
import type { ReasoningEffort } from './types'

export interface ModelSetting {
  id: string
  model: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsReasoning?: boolean
  reasoningEffort?: ReasoningEffort
}

export interface ProviderSetting extends ProviderConfig {
  models: ModelSetting[]
}

export interface Settings {
  providers: ProviderSetting[]
  /** Model entry id, unique across all providers. */
  activeModelId: string
  /** Empty means "follow the active chat model". */
  utilityModelId: string
  systemPrompt: string
  embedding: { baseUrl: string; apiKey: string; model: string }
  mineruBaseUrl: string
  providerTools: string[]
  enableMemory: boolean
  /** Let the model call the memory ledger tools (save/expire/forget/archive/restore). */
  enableMemoryTools: boolean
  /** Auto-confirm new non-contradicting extracted viewpoints (contradictions still wait for the user). */
  autoConfirmExtracted: boolean
  /** Let the model call search_conversations / read_conversation. */
  enableHistoryTool: boolean
  /** Replace the older part of a transcript with a model-written summary. */
  autoCompact: boolean
  /** Context-window ratio that triggers automatic compaction. */
  compactThreshold: number
  /** How many recent image-bearing user messages keep their images per request. */
  historyImageTurns: number
  /** Tell the model a rough city derived from the system time zone (off by default). */
  autoLocation: boolean
  /** Pre-generate new-chat starter suggestions from recent conversations while idle. */
  enableStarterSuggestions: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  providers: [],
  activeModelId: '',
  utilityModelId: '',
  systemPrompt: '',
  embedding: { baseUrl: '', apiKey: '', model: 'bge-m3' },
  mineruBaseUrl: '',
  providerTools: [],
  enableMemory: true,
  enableMemoryTools: true,
  autoConfirmExtracted: true,
  enableHistoryTool: true,
  autoCompact: true,
  compactThreshold: 0.7,
  historyImageTurns: 2,
  autoLocation: false,
  enableStarterSuggestions: true,
}

export const STORAGE_KEY = 'besides.settings.v1'

export const uid = () => (globalThis.crypto?.randomUUID?.() ?? String(Date.now() + Math.random()))

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return migrateSettings(JSON.parse(raw) as Record<string, unknown>)
  } catch {
    // ignore
  }
  return DEFAULT_SETTINGS
}

type LegacyProvider = Record<string, unknown> & {
  models?: unknown
  model?: unknown
  contextWindow?: unknown
  maxOutputTokens?: unknown
  supportsReasoning?: unknown
  reasoningEffort?: unknown
}

export function migrateSettings(raw: Record<string, unknown>): Settings {
  const rawProviders = Array.isArray(raw.providers) ? (raw.providers as LegacyProvider[]) : []
  const providers: ProviderSetting[] = rawProviders.map((p) => {
    const rawModels = Array.isArray(p.models) ? p.models : []
    const looksStructured =
      rawModels.length > 0 && typeof rawModels[0] === 'object' && rawModels[0] !== null
    const baseMeta = {
      contextWindow: typeof p.contextWindow === 'number' ? p.contextWindow : undefined,
      maxOutputTokens: typeof p.maxOutputTokens === 'number' ? p.maxOutputTokens : undefined,
      supportsReasoning:
        typeof p.supportsReasoning === 'boolean' ? p.supportsReasoning : undefined,
      reasoningEffort: p.reasoningEffort as ReasoningEffort | undefined,
    }
    const models: ModelSetting[] = looksStructured
      ? (rawModels as Array<Record<string, unknown>>).map((m) => ({
          id: String(m.id ?? uid()),
          model: String(m.model ?? m.name ?? ''),
          contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : baseMeta.contextWindow,
          maxOutputTokens:
            typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : baseMeta.maxOutputTokens,
          supportsReasoning:
            typeof m.supportsReasoning === 'boolean'
              ? m.supportsReasoning
              : baseMeta.supportsReasoning,
          reasoningEffort: (m.reasoningEffort as ReasoningEffort | undefined) ?? baseMeta.reasoningEffort,
        }))
      : [
          ...new Set([
            ...(typeof p.model === 'string' && p.model ? [p.model] : []),
            ...rawModels.map(String),
          ]),
        ]
          .filter((id) => id.trim())
          .map((model) => ({ id: uid(), model, ...baseMeta }))
    return {
      id: String(p.id ?? uid()),
      name: String(p.name ?? '供应商'),
      protocol: (p.protocol as ProviderConfig['protocol']) ?? 'openai-chat',
      baseUrl: String(p.baseUrl ?? ''),
      apiKey: String(p.apiKey ?? ''),
      models,
    }
  })

  const findModel = (id: string) =>
    providers.flatMap((p) => p.models.map((m) => ({ p, m }))).find(({ m }) => m.id === id)

  let activeModelId = typeof raw.activeModelId === 'string' ? raw.activeModelId : ''
  if (!findModel(activeModelId)) {
    const legacyProvider = providers.find((p) => p.id === raw.activeId)
    activeModelId = (legacyProvider ?? providers[0])?.models[0]?.id ?? ''
  }

  let utilityModelId = typeof raw.utilityModelId === 'string' ? raw.utilityModelId : ''
  if (!findModel(utilityModelId)) {
    utilityModelId = ''
    const legacyProvider = providers.find((p) => p.id === raw.utilityProviderId)
    const legacyModel = typeof raw.utilityModel === 'string' ? raw.utilityModel.trim() : ''
    if (legacyProvider) {
      if (legacyModel) {
        let match = legacyProvider.models.find((m) => m.model === legacyModel)
        if (!match) {
          match = { id: uid(), model: legacyModel }
          legacyProvider.models.push(match)
        }
        utilityModelId = match.id
      } else {
        // Old settings could point at a provider without a model; use its default
        // instead of silently falling back to the chat model.
        utilityModelId = legacyProvider.models[0]?.id ?? ''
      }
    }
  }

  return {
    providers,
    activeModelId,
    utilityModelId,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
    embedding:
      raw.embedding && typeof raw.embedding === 'object'
        ? { ...DEFAULT_SETTINGS.embedding, ...(raw.embedding as Settings['embedding']) }
        : DEFAULT_SETTINGS.embedding,
    mineruBaseUrl:
      typeof raw.mineruBaseUrl === 'string' ? raw.mineruBaseUrl : DEFAULT_SETTINGS.mineruBaseUrl,
    providerTools: Array.isArray(raw.providerTools) ? raw.providerTools.map(String) : [],
    enableMemory: typeof raw.enableMemory === 'boolean' ? raw.enableMemory : true,
    enableMemoryTools:
      typeof raw.enableMemoryTools === 'boolean' ? raw.enableMemoryTools : true,
    autoConfirmExtracted:
      typeof raw.autoConfirmExtracted === 'boolean' ? raw.autoConfirmExtracted : true,
    enableHistoryTool:
      typeof raw.enableHistoryTool === 'boolean' ? raw.enableHistoryTool : true,
    autoLocation: typeof raw.autoLocation === 'boolean' ? raw.autoLocation : false,
    enableStarterSuggestions:
      typeof raw.enableStarterSuggestions === 'boolean'
        ? raw.enableStarterSuggestions
        : DEFAULT_SETTINGS.enableStarterSuggestions,
    autoCompact:
      typeof raw.autoCompact === 'boolean' ? raw.autoCompact : DEFAULT_SETTINGS.autoCompact,
    compactThreshold:
      typeof raw.compactThreshold === 'number' && Number.isFinite(raw.compactThreshold)
        ? Math.min(0.9, Math.max(0.3, raw.compactThreshold))
        : DEFAULT_SETTINGS.compactThreshold,
    historyImageTurns: clampImageTurns(
      typeof raw.historyImageTurns === 'number' ? raw.historyImageTurns : 2,
    ),
  }
}

export function findModelSelection(
  settings: Settings,
  id: string,
): { provider: ProviderSetting; model: ModelSetting } | null {
  for (const provider of settings.providers) {
    const model = provider.models.find((m) => m.id === id)
    if (model) return { provider, model }
  }
  return null
}

/** Keep a valid current model, fall back to the first configured model, or report none. */
export function resolveActiveModelId(settings: Settings): string | null {
  if (findModelSelection(settings, settings.activeModelId)) return settings.activeModelId
  return settings.providers.flatMap((provider) => provider.models)[0]?.id ?? null
}

