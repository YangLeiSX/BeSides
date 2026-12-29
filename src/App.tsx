import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { chunkText, embedTexts, probeEmbedding } from './core/kb'
import {
  describeEmbeddingHealth,
  embeddingFingerprint,
  getEmbeddingHealth,
  subscribeEmbeddingHealth,
  type EmbeddingHealth,
} from './core/embedding-health'
import {
  filesToImages,
  MAX_IMAGES,
  trimHistoryImages,
  type ImageAttachment,
} from './core/images'
import {
  api,
  resultText,
  type Conversation,
  type KnowledgeBase,
  type LedgerMemorySummary,
  type McpServerConfig,
  type McpToolInfo,
} from './core/ipc'
import {
  filterSemanticHits,
  indexHistory,
  mergeHistoryHits,
  type MergedHistoryHit,
} from './core/history'
import { HISTORY_TOOL_SCHEMAS, isHistoryTool, runHistoryTool } from './core/history-tools'
import {
  adoptStoredKeys,
  deleteKey,
  EMBEDDING_OWNER,
  embeddingSecretKey,
  forgetOwner,
  hydrateEmbedding,
  hydrateProvider,
  KEYCHAIN_SENTINEL,
  keychainReady,
  loadKeychainCache,
  migrateKeysToKeychain,
  providerSecretKey,
  readStoredKey,
  storeKey,
} from './core/secrets'
import { LOCAL_TOOLS, findLocalTool, localToolSchemas } from './core/local-tools'
import { buildIdentityPrompt, composeSystemPrompt } from './core/identity'
import { buildRecallQuery } from './core/memory'
import { enqueueMemoryPipeline } from './core/memory-pipeline'
import { recallMemory, syncMemoryEmbeddings } from './core/memory-recall'
import { adapters } from './core/providers'
import { cleanManualTitle, generateTitle } from './core/title'
import {
  applyGeneratedStarters,
  consumeStarter,
  displayStarters,
  generateStarterCandidates,
  loadStarters,
  needsStarterGeneration,
  saveStarters,
  starterFingerprint,
  starterRetryDelay,
  STARTERS_IDLE_MS,
  STARTERS_RETRY_MS,
  type StarterState,
} from './core/starters'
import {
  describeMetaDetection,
  detectModelMeta,
  fetchModelList,
  inferModelMeta,
} from './core/model-meta'
import {
  cancelCompactionTask,
  compactMessages,
  createCompactionTask,
  type CompactionTask,
} from './core/compact'
import {
  estimateImageTokens,
  estimateTokens,
  formatTokenCount,
  formatTtft,
  messageTokens,
  type GenerationMetrics,
} from './core/metrics'
import type {
  ChatRequest,
  ImagePart,
  Message,
  MessagePart,
  StreamEvent,
  ToolSchema,
} from './core/types'
import {
  createToolCallGuard,
  formatAvailableTools,
  isKnownTool,
  MAX_TOOL_CALL_RETRIES,
  parsePseudoToolCalls,
  stripPseudoToolCalls,
} from './core/tool-validation'
import { Icon, type IconName } from './ui/Icon'
import { EditableTitle } from './ui/EditableTitle'
import { LogoMark } from './ui/LogoMark'

type ThemeMode = 'system' | 'light' | 'dark'

const THEME_KEY = 'besides.theme.v1'

// Conversation/daily destinations come first; configuration lives below a
// subtle divider. The dev-only memory cockpit is filtered out in production.
const NAV_MAIN: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: 'chat', label: '聊天', icon: 'chat' },
  { id: 'history', label: '历史与归档', icon: 'search' },
]
const NAV_CONFIG_BASE: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: 'settings', label: '设置', icon: 'settings' },
  { id: 'mcp', label: 'MCP 服务', icon: 'plug' },
  { id: 'kb', label: '知识库', icon: 'library' },
  { id: 'memory', label: '长期记忆（调试）', icon: 'brain' },
]
// Memory is internal to the ledger now; the transparent cockpit is a
// development-only inspector, not part of the shipped product surface.
const NAV_CONFIG = import.meta.env.DEV
  ? NAV_CONFIG_BASE
  : NAV_CONFIG_BASE.filter((item) => item.id !== 'memory')

import {
  findModelSelection,
  loadSettings,
  resolveActiveModelId,
  STORAGE_KEY,
  uid,
  type ModelSetting,
  type ProviderSetting,
  type Settings,
} from './core/settings'
import {
  createOutbox,
  dropOutbox,
  enqueue,
  enqueueFront,
  newOutboxItem,
  queuedItems,
  removeQueued,
  shouldFocusRun,
  shouldDrain,
  takeNext,
  type DrainReason,
  type Outbox,
  type OutboxItem,
} from './core/outbox'
import { normalizeUserTurns } from './core/messages'
import { generateRecallNarrative } from './core/memory-narrative'
import { isAnnotationOnlyUpdate } from './core/message-updates'
import {
  approximateCity,
  buildLocationPrompt,
  formatDay,
  labelUserMessages,
  systemTimeZone,
} from './core/time-context'
import {
  buildAnnotationInput,
  generateAnnotations,
  type AnnotationMemoryInput,
  type MessageAnnotations,
} from './core/heartspeech-annotations'
import {
  cancelRunLifecycle,
  createRunLifecycle,
  shouldPersistRun,
  type RunLifecycle,
} from './core/run-lifecycle'
import { SettingsPage } from './pages/SettingsPage'
import { HistoryPage } from './pages/HistoryPage'
import { ChatPage } from './pages/ChatPage'
import type { HistoryTab, Page } from './core/nav'
import { McpPage } from './pages/McpPage'
import { KbPage } from './pages/KbPage'
import { MemoryPage } from './pages/MemoryPage'
import { IN_TAURI } from './core/env'
import { checkForUpdate, type UpdateCheck } from './core/update'


/** A conversation that is currently generating; kept while the user browses elsewhere. */
interface ActiveRun {
  messages: Message[]
  lifecycle: RunLifecycle
}

/** A queued message goes back to the model in the same shape as a live send. */
function outboxToMessage(item: OutboxItem): Message {
  const parts: MessagePart[] = []
  if (item.text) parts.push({ type: 'text', text: item.text })
  for (const image of item.images) {
    parts.push({
      type: 'image',
      dataUrl: image.dataUrl,
      mimeType: image.mimeType,
      name: image.name,
    })
  }
  return { id: item.id, role: 'user', parts, createdAt: item.createdAt }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Resolve after the browser painted the previous state update. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve())
    } else {
      setTimeout(resolve, 0)
    }
  })
}

function messageText(m: Message): string {
  return m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
}

export default function App() {
  const [page, setPage] = useState<Page>('chat')
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [theme, setTheme] = useState<ThemeMode>(
    () => (localStorage.getItem(THEME_KEY) as ThemeMode | null) ?? 'system',
  )
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [archivedConversations, setArchivedConversations] = useState<Conversation[]>([])
  const [trashedConversations, setTrashedConversations] = useState<Conversation[]>([])
  const [historyTab, setHistoryTab] = useState<HistoryTab>('search')
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyHits, setHistoryHits] = useState<MergedHistoryHit[]>([])
  const [historySearching, setHistorySearching] = useState(false)
  const [historySelection, setHistorySelection] = useState<Set<string>>(new Set())
  const [historyConfirm, setHistoryConfirm] = useState<'' | 'purge' | 'empty'>('')
  const [indexStats, setIndexStats] = useState<{ messages: number; indexed: number } | null>(null)
  const [indexing, setIndexing] = useState(false)
  const [focusMessageId, setFocusMessageId] = useState('')
  const [mapOpen, setMapOpen] = useState(false)
  const [activeId, setActiveId] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [runningIds, setRunningIds] = useState<Set<string>>(new Set())
  const [compactingIds, setCompactingIds] = useState<Set<string>>(new Set())
  const [genMetrics, setGenMetrics] = useState<Record<string, GenerationMetrics>>({})
  const [appVersion, setAppVersion] = useState('')
  const [updateCheck, setUpdateCheck] = useState<UpdateCheck | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  // The composer is busy only for the conversation on screen; other runs
  // continue in the background and keep their own transcript.
  const busy = activeId ? runningIds.has(activeId) : false
  const compacting = activeId ? compactingIds.has(activeId) : false
  const [loadingConversation, setLoadingConversation] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tools, setTools] = useState<McpToolInfo[]>([])
  const [toolErrors, setToolErrors] = useState<Record<string, string>>({})
  const [memories, setMemories] = useState<LedgerMemorySummary[]>([])
  /** Bumped by refreshAll so pages can reload ledger-derived data even when list lengths do not change. */
  const [memoryRefreshRevision, setMemoryRefreshRevision] = useState(0)
  /** Prompt XML for the active conversation, refreshed like `runChat` fetches it. */
  const [recallXml, setRecallXml] = useState('')
  /** Memory comprehension rules rendered by the ledger alongside the recall view. */
  const [memoryRules, setMemoryRules] = useState('')
  const [recalledIds, setRecalledIds] = useState<string[]>([])
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [activeBase, setActiveBase] = useState(0)
  const [selectedBase, setSelectedBase] = useState(0)
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [kbSearch, setKbSearch] = useState('')
  const [pendingFile, setPendingFile] = useState<File | null>(null)
  const [pendingPath, setPendingPath] = useState('')
  const [newBaseName, setNewBaseName] = useState('')
  const [newBaseModel, setNewBaseModel] = useState('')
  const [importing, setImporting] = useState(false)
  const [importStage, setImportStage] = useState('')
  const [importName, setImportName] = useState('')
  const [importStarted, setImportStarted] = useState(0)
  const [importElapsed, setImportElapsed] = useState(0)
  const importCancelled = useRef(false)
  const [reembeddingBase, setReembeddingBase] = useState<number | null>(null)
  const [reembedStage, setReembedStage] = useState('')
  const reembedCancelled = useRef(false)
  const reembedCommitStarted = useRef(false)
  const [reembedCancellable, setReembedCancellable] = useState(false)
  const [starterState, setStarterState] = useState<StarterState>(() => loadStarters())
  const starterStateRef = useRef(starterState)
  const starterFailureRef = useRef<{ fingerprint: string; at: number } | null>(null)
  const starterJobRef = useRef<(signal: AbortSignal) => Promise<number | null>>(
    async () => null,
  )
  const titledRef = useRef<Set<string>>(new Set())
  /** Manually renamed titles win over a title job that was already in flight. */
  const manualTitlesRef = useRef<Set<string>>(new Set())
  /** Per-conversation write queue: rename + reload must land in request order. */
  const titleWritesRef = useRef<Map<string, Promise<void>>>(new Map())
  const [kbHits, setKbHits] = useState<
    Array<{ text: string; filename: string; score: number; source: 'semantic' | 'text' }>
  >([])
  const [kbSearchMode, setKbSearchMode] = useState('')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState('')
  const [metaStatus, setMetaStatus] = useState<
    Record<string, { tone: 'ok' | 'warn' | 'danger' | 'muted'; text: string }>
  >({})
  const [modelOptions, setModelOptions] = useState<Record<string, string[]>>({})
  const [modelFetchStatus, setModelFetchStatus] = useState<Record<string, string>>({})
  const [embeddingHealth, setEmbeddingHealth] = useState<EmbeddingHealth>(getEmbeddingHealth)
  const [embeddingModels, setEmbeddingModels] = useState<string[]>([])
  const [embeddingFetchStatus, setEmbeddingFetchStatus] = useState('')
  const [copiedId, setCopiedId] = useState('')
  const bootstrapped = useRef(false)
  const autoSent = useRef(false)
  const autoLogged = useRef(false)
  const kbRan = useRef(false)
  const mcpRan = useRef(false)
  const historyRan = useRef(false)
  /** Ignores results from conversation loads that were superseded by another click. */
  const loadTokenRef = useRef(0)
  /** The conversation currently rendered in the chat page (synchronous copy). */
  const activeIdRef = useRef('')
  /** Live runs keyed by conversation id; each keeps its own transcript. */
  const runsRef = useRef(new Map<string, ActiveRun>())
  const compactingRef = useRef(new Set<string>())
  /** Manual compactions are awaited before archive/trash/purge state changes. */
  const compactionTasksRef = useRef(new Map<string, CompactionTask>())
  /** Prevent sends from snapshotting the composer while an image is still decoding. */
  const imageProcessingRef = useRef(false)
  /** Messages typed while a run is generating; per conversation, memory only. */
  const [outbox] = useState<Outbox>(createOutbox)
  const [, setOutboxVersion] = useState(0)
  const bumpOutbox = useCallback(() => setOutboxVersion((value) => value + 1), [])
  /** Set by Ctrl+Enter; the run's finally drains the queue instead of holding it. */
  const interruptRef = useRef(new Set<string>())
  /** A run reserved before its controller is promoted to runsRef. */
  const startingRef = useRef(new Map<string, AbortController>())
  /** Runs the next queued message with the latest render's settings. */
  const drainRef = useRef<(id: string, base: Message[], reason: DrainReason, title: string) => void>(
    () => undefined,
  )
  /** Serializes writes that can change the last-active pointer. */
  const sessionWriteRef = useRef<Promise<void>>(Promise.resolve())
  /** A just-created KB id that must survive the stale `bases` state. */
  const pendingBaseRef = useRef<number | null>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  /** Previous transcript snapshot used to tell content growth from late annotations. */
  const scrollSnapshotRef = useRef<Message[]>([])
  /** Whether the transcript should keep following streaming output. */
  const stickToBottom = useRef(true)
  const [following, setFollowing] = useState(true)
  const scrollFrame = useRef(0)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const historyInputRef = useRef<HTMLInputElement>(null)
  const indexBooted = useRef(false)
  const bootEmbeddingProbe = useRef(false)
  /** Only the newest background tools refresh may publish tools/errors. */
  const toolsRefreshSeq = useRef(0)
  /** Pending idle memory-pipeline timers, keyed by conversation id. */
  const memoryPipelineTimers = useRef<Map<string, number>>(new Map())
  const activeSelection = findModelSelection(settings, settings.activeModelId)
  // API keys live in the OS credential store (core/secrets.ts); settings keep
  // only the sentinel. Requests use hydrated copies, storage stays raw.
  const activeProvider = activeSelection
    ? hydrateProvider(activeSelection.provider)
    : undefined
  const activeProviderName = activeProvider?.name ?? ''
  const activeProviderProtocol = activeProvider?.protocol
  const activeModel = activeSelection?.model
  const utilitySelection = settings.utilityModelId
    ? findModelSelection(settings, settings.utilityModelId)
    : null
  const utilityModel = utilitySelection?.model ?? activeModel
  const starterProvider =
    (utilitySelection ? hydrateProvider(utilitySelection.provider) : undefined) ?? activeProvider
  const starterModel = (utilityModel?.model ?? activeModel?.model ?? '').trim()

  const commitStarters = (next: StarterState) => {
    starterStateRef.current = next
    setStarterState(next)
    saveStarters(next)
  }

  /** Keep the ref and the rendered "回到底部" hint in sync. */
  const markFollowing = (next: boolean) => {
    stickToBottom.current = next
    setFollowing((prev) => (prev === next ? prev : next))
  }

  /** Only a real scroll can pause follow mode; token deltas never touch it. */
  const onMessagesScroll = () => {
    const el = messagesRef.current
    if (!el) return
    // Update the ref synchronously so a token arriving before the next frame
    // cannot snap the reader back down.
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    if (scrollFrame.current) return
    scrollFrame.current = window.requestAnimationFrame(() => {
      scrollFrame.current = 0
      setFollowing(stickToBottom.current)
    })
  }

  const scrollToBottom = () => {
    const el = messagesRef.current
    if (!el) return
    markFollowing(true)
    el.scrollTop = el.scrollHeight
  }

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings))
  }, [settings])

  // Every real embedding call reports here, so a failure in background indexing
  // or a search is visible in Settings instead of vanishing into a catch block.
  useEffect(() => subscribeEmbeddingHealth(setEmbeddingHealth), [])

  const embeddingConfigured = Boolean(
    settings.embedding.baseUrl.trim() && settings.embedding.model.trim(),
  )
  const visibleEmbeddingHealth: EmbeddingHealth =
    embeddingHealth.fingerprint === embeddingFingerprint(settings.embedding)
      ? embeddingHealth
      : { kind: 'unknown' }
  const embeddingStatus = describeEmbeddingHealth(visibleEmbeddingHealth, embeddingConfigured)
  const embeddingIssue = embeddingConfigured
    ? embeddingStatus.tone === 'danger' || embeddingStatus.tone === 'warn'
      ? `嵌入服务异常：${embeddingStatus.text}；仅关键词搜索可用。`
      : ''
    : '未配置嵌入服务：知识库检索与历史语义搜索不可用，仅关键词搜索可用。'

  // One-time-per-key migration: plaintext keys in settings move into the OS
  // credential store (Windows Credential Manager / macOS Keychain) and become
  // the sentinel, then the real values are loaded into the request-time cache.
  // Re-runs on every settings change so the dev self-test's env bootstrap is
  // covered too; it is a no-op once no plaintext keys remain. Without a
  // credential store (browser preview) plain keys keep working untouched.
  // `keysReady` gates the dev auto-send: with a persisted sentinel provider,
  // sending before the cache resolves would put an empty key on the wire.
  const [keysReady, setKeysReady] = useState(false)
  const starterReady = Boolean(
    keysReady && settings.enableStarterSuggestions && starterProvider && starterModel,
  )
  const starterBlocked = runningIds.size > 0 || compactingIds.size > 0 || importing
  useEffect(() => {
    const plain =
      settings.providers.some((p) => p.apiKey && p.apiKey !== KEYCHAIN_SENTINEL) ||
      (Boolean(settings.embedding.apiKey) && settings.embedding.apiKey !== KEYCHAIN_SENTINEL)
    void (async () => {
      let current = settings
      if (plain) {
        const migrated = await migrateKeysToKeychain(settings)
        if (migrated) {
          current = migrated
          setSettings(migrated)
        }
      }
      // Rows written by the old first-entry path kept an empty key in settings
      // even though the value reached the store; adopt it so the sentinel (and
      // hydration) comes back without asking the user to paste the key again.
      const adopted = await adoptStoredKeys(current)
      if (adopted) {
        current = adopted
        setSettings(adopted)
      }
      await loadKeychainCache(current)
      setKeysReady(true)
    })()
  }, [settings])

  // Warm the status once after keys hydrate so the KB/history warnings are not
  // blank on a fresh launch even when no background indexing work exists.
  useEffect(() => {
    if (!keysReady || !embeddingConfigured || bootEmbeddingProbe.current) return
    bootEmbeddingProbe.current = true
    void testEmbedding()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keysReady, embeddingConfigured])

  // Refresh the closure on every render so a timer armed earlier always runs
  // against the latest settings; the timer itself only depends on ready/idle.
  useEffect(() => {
    starterJobRef.current = async (signal) => {
      const provider = starterProvider
      const model = starterModel
      if (!provider || !model) return null
      let attemptedFingerprint = ''
      try {
        const [active, memories] = await Promise.all([
          api.listConversations('active'),
          api.memoryLedgerListAll({}).catch(() => [] as LedgerMemorySummary[]),
        ])
        if (signal.aborted) return null
        const activeMemories = settings.enableMemory
          ? memories
              .filter((entry) => entry.status === 'active')
              .map((entry) => ({
                id: entry.memory_id,
                type: 'identity',
                content: entry.content,
                status: entry.status,
                createdAt: Date.parse(entry.created_at),
                updatedAt: Date.parse(entry.updated_at),
              }))
          : []
        if (active.length === 0 && activeMemories.length === 0) return null
        const fingerprint = starterFingerprint(active, activeMemories)
        attemptedFingerprint = fingerprint
        const now = Date.now()
        const state = starterStateRef.current
        if (!needsStarterGeneration(state, fingerprint, now)) return null
        const retryDelay = starterRetryDelay(starterFailureRef.current, fingerprint, now)
        if (retryDelay !== null) return retryDelay
        const recent = [...active].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6)
        const detailed = await Promise.all(
          recent.map(async (conversation) => {
            try {
              const raw = await api.getConversation(conversation.id)
              const parsed = raw ? (JSON.parse(raw) as unknown) : []
              return {
                id: conversation.id,
                title: conversation.title,
                updatedAt: conversation.updatedAt,
                messages: Array.isArray(parsed) ? (parsed as Message[]) : [],
              }
            } catch {
              return {
                id: conversation.id,
                title: conversation.title,
                updatedAt: conversation.updatedAt,
                messages: [] as Message[],
              }
            }
          }),
        )
        if (signal.aborted) return null
        const avoid = [...state.queue.map((item) => item.text), ...state.consumed]
        const candidates = await generateStarterCandidates(
          { now: Date.now(), memories: activeMemories, conversations: detailed, avoid },
          provider,
          model,
          { signal },
        )
        if (signal.aborted) return null
        // Re-read after the network call: the user may have consumed a
        // candidate while it was in flight, and that must survive the batch.
        const next = applyGeneratedStarters(starterStateRef.current, candidates, {
          fingerprint,
          now: Date.now(),
          makeId: () => uid(),
        })
        if (!next) throw new Error('模型没有返回可用的开场白候选')
        commitStarters(next)
        starterFailureRef.current = null
        return null
      } catch (e) {
        if (signal.aborted) return null
        starterFailureRef.current = { fingerprint: attemptedFingerprint, at: Date.now() }
        console.warn(`[starters] 生成失败：${String(e).slice(0, 200)}`)
        return STARTERS_RETRY_MS
      }
    }
  })

  // Idle prefetch: 60s after launch or after the last turn/compaction/import
  // settles, generate a fresh batch if the recent context changed. Starting or
  // finishing any foreground work tears the timer (or in-flight call) down.
  useEffect(() => {
    if (!starterReady || starterBlocked) return
    const controller = new AbortController()
    let timer = 0
    const schedule = (delay: number) => {
      timer = window.setTimeout(() => {
        void starterJobRef.current(controller.signal).then(
          (nextDelay) => {
            if (!controller.signal.aborted && nextDelay !== null) schedule(nextDelay)
          },
          () => {
            if (!controller.signal.aborted) schedule(STARTERS_RETRY_MS)
          },
        )
      }, delay)
    }
    schedule(STARTERS_IDLE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [starterReady, starterBlocked, starterState])

  const pickStarter = (text: string) => {
    if (settings.enableStarterSuggestions) {
      const current = starterStateRef.current
      const next = consumeStarter(current, text)
      if (next !== current) commitStarters(next)
    }
    setInput(text)
    inputRef.current?.focus()
  }

  useEffect(() => {
    localStorage.setItem(THEME_KEY, theme)
    const apply = () => {
      const resolved =
        theme === 'system'
          ? window.matchMedia('(prefers-color-scheme: light)').matches
            ? 'light'
            : 'dark'
          : theme
      document.documentElement.dataset.theme = resolved
    }
    apply()
    if (theme !== 'system') return
    const media = window.matchMedia('(prefers-color-scheme: light)')
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  // The footer shows the running bundle version, which also makes it obvious
  // whether an update actually replaced the app.
  useEffect(() => {
    if (!IN_TAURI) return
    void import('@tauri-apps/api/app')
      .then((m) => m.getVersion())
      .then(setAppVersion)
      .catch(() => undefined)
  }, [])

  const checkUpdate = async () => {
    if (!appVersion || checkingUpdate) return
    setCheckingUpdate(true)
    try {
      setUpdateCheck(await checkForUpdate(appVersion))
    } finally {
      setCheckingUpdate(false)
    }
  }

  useEffect(() => {
    const previous = scrollSnapshotRef.current
    scrollSnapshotRef.current = messages
    const el = messagesRef.current
    // Streaming rewrites `messages` on every token; never drag a reader back
    // down once they scrolled away.
    if (!el || !stickToBottom.current) return
    // Background annotations land after the reply finishes. Appending them
    // below the reply must not re-pin the viewport and shift what is being read.
    if (isAnnotationOnlyUpdate(previous, messages)) return
    el.scrollTop = el.scrollHeight
    // Images decode after layout; re-pin once the height settles.
    const timers = [120, 500].map((ms) =>
      window.setTimeout(() => {
        if (stickToBottom.current) el.scrollTop = el.scrollHeight
      }, ms),
    )
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  }, [messages])

  useEffect(() => {
    const onImage = () => {
      const el = messagesRef.current
      if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
    }
    window.addEventListener('besides:image-loaded', onImage)
    return () => window.removeEventListener('besides:image-loaded', onImage)
  }, [])

  useEffect(
    () => () => {
      if (scrollFrame.current) window.cancelAnimationFrame(scrollFrame.current)
    },
    [],
  )

  useEffect(() => {
    const el = messagesRef.current
    if (!el) return
    markFollowing(true)
    el.scrollTop = el.scrollHeight
  }, [page])

  // The chat DOM unmounts when another page is shown; coming back must land at
  // the end of the transcript, not the top. Deliberately does not depend on
  // `focusMessageId`: clearing a history jump must not yank the view back down.
  useEffect(() => {
    if (page !== 'chat' || focusMessageId) return
    const el = messagesRef.current
    if (el) {
      markFollowing(true)
      el.scrollTop = el.scrollHeight
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, loadingConversation])

  useEffect(() => {
    if (!mapOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMapOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mapOpen])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  const reloadConversations = useCallback(async () => {
    const [activeRows, archivedRows, trashedRows] = await Promise.all([
      api.listConversations('active'),
      api.listConversations('archived'),
      api.listConversations('trash'),
    ])
    setConversations(activeRows)
    setArchivedConversations(archivedRows)
    setTrashedConversations(trashedRows)
  }, [])

  const refreshAll = useCallback(async () => {
    // Local reads publish their own slices as soon as each finishes. MCP tool
    // discovery is kept off the awaited path: a slow STDIO/HTTP handshake must
    // never hide the conversation history, KB or memory pages on startup.
    const toolsRequest = ++toolsRefreshSeq.current
    void api
      .listTools()
      .then((toolRes) => {
        if (toolsRequest !== toolsRefreshSeq.current) return
        setTools(toolRes.tools)
        setToolErrors(toolRes.errors)
      })
      .catch((e) => {
        if (toolsRequest === toolsRefreshSeq.current) setError(String(e))
      })
    const conversationsJob = Promise.all([
      api.listConversations('active'),
      api.listConversations('archived'),
      api.listConversations('trash'),
    ]).then(([activeRows, archivedRows, trashedRows]) => {
      setConversations(activeRows)
      setArchivedConversations(archivedRows)
      setTrashedConversations(trashedRows)
    })
    // A broken/unavailable memory ledger must not blank conversations, tools
    // or KB state on boot; the memory page stays empty until fixed.
    const memoryJob = api
      .memoryLedgerListAll({})
      .catch((e) => {
        console.warn(`[memory-ledger] list failed: ${String(e)}`)
        return [] as LedgerMemorySummary[]
      })
      .then((memRows) => {
        setMemories(memRows)
        setMemoryRefreshRevision((value) => value + 1)
      })
    const basesJob = api.listBases().then(setBases)
    const serversJob = api.listServers().then(setServers)
    const results = await Promise.allSettled([
      conversationsJob,
      memoryJob,
      basesJob,
      serversJob,
    ])
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    if (failed) setError(String(failed.reason))
  }, [])

  const runIndexing = useCallback(
    async (silent = true) => {
      const model = settings.embedding.model.trim()
      if (!model || !settings.embedding.baseUrl.trim()) return
      if (indexing) return
      setIndexing(true)
      try {
        // The boot backfill can run before the credential cache resolves.
        await keychainReady()
        const result = await indexHistory(hydrateEmbedding(settings.embedding), 40)
        setIndexStats(await api.historyIndexStats(model))
        if (!silent && result.processed > 0) {
          setNotice(`已建立 ${result.processed} 条历史消息的语义索引`)
        }
      } catch (e) {
        if (!silent) setNotice(`语义索引暂不可用：${String(e)}`)
      } finally {
        setIndexing(false)
      }
    },
    [settings.embedding, indexing],
  )

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(
    () => () => {
      for (const timer of memoryPipelineTimers.current.values()) {
        window.clearTimeout(timer)
      }
      memoryPipelineTimers.current.clear()
    },
    [],
  )

  // Backfill the semantic index once per launch; keyword search works without it.
  useEffect(() => {
    const model = settings.embedding.model.trim()
    if (!model || !settings.embedding.baseUrl.trim() || indexBooted.current) return
    indexBooted.current = true
    void (async () => {
      try {
        setIndexStats(await api.historyIndexStats(model))
      } catch {
        // stats are cosmetic
      }
      void runIndexing(true)
    })()
  }, [settings.embedding, runIndexing])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPage('history')
        setHistoryTab('search')
        window.setTimeout(() => historyInputRef.current?.focus(), 40)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Scroll to the message a history result points at.
  useEffect(() => {
    if (!focusMessageId) return
    const target = messagesRef.current?.querySelector(
      `[data-msg-id="${focusMessageId.replace(/"/g, '\\"')}"]`,
    )
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    const timer = window.setTimeout(() => setFocusMessageId(''), 2400)
    return () => window.clearTimeout(timer)
  }, [messages, focusMessageId, page])

  // Selections belong to one tab; switching tabs must not carry them over.
  useEffect(() => {
    setHistorySelection(new Set())
    setHistoryConfirm('')
    if (historyTab !== 'trash') return
    // Trash has a retention window; sweep expired rows when the user looks at it.
    void (async () => {
      try {
        const removed = await api.purgeExpiredConversations(30)
        if (removed > 0) await reloadConversations()
      } catch {
        // cleanup is best-effort
      }
    })()
  }, [historyTab, reloadConversations])

  // Hybrid search: keyword hits render immediately, vectors join when available.
  useEffect(() => {
    if (page !== 'history' || historyTab !== 'search') return
    const query = historyQuery.trim()
    if (!query) {
      setHistoryHits([])
      setHistorySearching(false)
      return
    }
    let cancelled = false
    setHistorySearching(true)
    const timer = window.setTimeout(async () => {
      try {
        await keychainReady()
        const keyword = await api.searchHistoryFts(query, 60)
        let semantic: typeof keyword = []
        const model = settings.embedding.model.trim()
        if (model && settings.embedding.baseUrl.trim()) {
          try {
            const [vector] = await embedTexts([query], hydrateEmbedding(settings.embedding))
            semantic = await api.searchHistoryVectors(model, vector, 60)
          } catch {
            // Keyword results still stand when the embedding endpoint is offline.
          }
        }
        if (!cancelled) setHistoryHits(mergeHistoryHits(keyword, filterSemanticHits(semantic), 60))
      } catch (e) {
        if (!cancelled) setError(String(e))
      } finally {
        if (!cancelled) setHistorySearching(false)
      }
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [historyQuery, historyTab, page, settings.embedding])

  useEffect(() => {
    if (pendingBaseRef.current !== null) {
      // Keep a freshly created base selected until refreshAll publishes it.
      if (bases.some((b) => b.id === pendingBaseRef.current)) pendingBaseRef.current = null
      return
    }
    if (bases.some((b) => b.id === selectedBase)) return
    setSelectedBase(bases[0]?.id ?? 0)
  }, [bases, selectedBase])

  useEffect(() => {
    if (!importing) return
    const timer = window.setInterval(() => {
      setImportElapsed(Math.floor((Date.now() - importStarted) / 1000))
    }, 500)
    return () => window.clearInterval(timer)
  }, [importing, importStarted])

  const markRunning = (id: string, running: boolean) => {
    setRunningIds((prev) => {
      const next = new Set(prev)
      if (running) next.add(id)
      else next.delete(id)
      return next
    })
  }

  /** Compaction is shown separately so a slow summary never looks like a dead button. */
  const markCompacting = (id: string, active: boolean) => {
    if (active) compactingRef.current.add(id)
    else compactingRef.current.delete(id)
    setCompactingIds((prev) => {
      if (prev.has(id) === active) return prev
      const next = new Set(prev)
      if (active) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const abortRun = async (id: string, discardOnFinish = false): Promise<void> => {
    const run = runsRef.current.get(id)
    if (run) {
      await cancelRunLifecycle(run.lifecycle, discardOnFinish)
      return
    }
    startingRef.current.get(id)?.abort()
  }

  /** Archive / trash / purge take the pending messages with the conversation. */
  const clearOutbox = (id: string) => {
    if (dropOutbox(outbox, id)) bumpOutbox()
  }

  /**
   * Persist the active conversation when it changes. Never defer this to an
   * exit hook: async IPC from a closing webview is not guaranteed to land.
   * Both this and focused saves share one queue so a slow save cannot land
   * after a later switch and pull the pointer back to the old conversation.
   */
  const rememberActive = (id: string | null) => {
    const job = sessionWriteRef.current.then(() => api.setLastActiveConversation(id))
    sessionWriteRef.current = job.then(
      () => undefined,
      () => undefined,
    )
  }

  /** A focused save remembers the conversation; a background save does not. */
  const persistConversation = (
    id: string,
    title: string,
    json: string,
    remember: boolean,
  ): Promise<void> => {
    if (!remember) return api.saveConversation(id, title, json, false)
    const job = sessionWriteRef.current.then(() => api.saveConversation(id, title, json, true))
    sessionWriteRef.current = job.then(
      () => undefined,
      () => undefined,
    )
    return job
  }

  const cancelManualCompaction = (id: string) =>
    cancelCompactionTask(compactionTasksRef.current.get(id))

  /** Abort the run for the conversation on screen (no-op when idle). */
  const stop = () => {
    if (activeIdRef.current) void abortRun(activeIdRef.current)
  }

  const compactConversation = async (
    msgs: Message[],
    contextWindow: number,
    force = false,
    signal?: AbortSignal,
  ): Promise<Message[] | null> => {
    await keychainReady()
    if (signal?.aborted) throw new Error('压缩已取消')
    const provider = utilitySelection ? hydrateProvider(utilitySelection.provider) : activeProvider
    const model = (utilityModel?.model ?? activeModel?.model ?? '').trim()
    if (!provider || !model) throw new Error('未配置可用的后台模型')
    const keepTokens = force ? 1200 : Math.max(400, Math.floor((contextWindow || 131072) * 0.3))
    return compactMessages(msgs, provider, model, {
      keepTokens,
      ...(force ? { keepMessages: 4 } : {}),
      signal,
    })
  }

  const openConversation = async (id: string, focusMsgId = '') => {
    // A live run has the newest transcript; show it instead of hitting SQLite.
    const token = ++loadTokenRef.current
    const live = runsRef.current.get(id)
    if (live) {
      activeIdRef.current = id
      rememberActive(id)
      setLoadingConversation(false)
      setActiveId(id)
      markFollowing(!focusMsgId)
      setMessages(live.messages)
      setFocusMessageId(focusMsgId)
      setError('')
      setNotice('')
      return
    }
    setLoadingConversation(true)
    setError('')
    setNotice('')
    try {
      const raw = await api.getConversation(id, true)
      if (token !== loadTokenRef.current) return
      const parsed = raw ? (JSON.parse(raw) as Message[]) : []
      if (!Array.isArray(parsed)) throw new Error('会话数据格式无效')
      activeIdRef.current = id
      if (raw !== null) rememberActive(id)
      // A history jump reads from the middle; following would fight the jump.
      markFollowing(!focusMsgId)
      setActiveId(id)
      setMessages(parsed)
      setFocusMessageId(focusMsgId)
    } catch (e) {
      if (token === loadTokenRef.current) setError(`会话读取失败: ${String(e)}`)
    } finally {
      if (token === loadTokenRef.current) setLoadingConversation(false)
    }
  }

  /** One-shot boot restore. A user action before the IPC lands always wins. */
  const bootRestoreRef = useRef(false)
  useEffect(() => {
    if (bootRestoreRef.current) return
    bootRestoreRef.current = true
    if (import.meta.env.VITE_BESIDES_SELFTEST === '1') return
    const token = loadTokenRef.current
    void (async () => {
      try {
        const id = await api.loadActiveConversation()
        if (token !== loadTokenRef.current || activeIdRef.current) return
        if (id) await openConversation(id)
      } catch {
        // Best-effort: a failed restore leaves the empty composer usable.
      }
    })()
    // The once-per-launch ref makes re-running on renders impossible.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const newConversation = () => {
    loadTokenRef.current += 1
    activeIdRef.current = ''
    rememberActive(null)
    setLoadingConversation(false)
    setActiveId('')
    markFollowing(true)
    setMessages([])
    setPage('chat')
    setError('')
    setNotice('')
    inputRef.current?.focus()
  }

  const clearMemoryTimer = (id: string) => {
    const timer = memoryPipelineTimers.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      memoryPipelineTimers.current.delete(id)
    }
  }

  const resetActiveConversation = () => {
    if (activeIdRef.current) {
      clearMemoryTimer(activeIdRef.current)
      void abortRun(activeIdRef.current)
    }
    loadTokenRef.current += 1
    activeIdRef.current = ''
    rememberActive(null)
    setLoadingConversation(false)
    setActiveId('')
    markFollowing(true)
    setMessages([])
  }

  /** Deletion is soft: the conversation waits in 回收站 for 30 days. */
  const trashConversation = async (id: string) => {
    clearMemoryTimer(id)
    await abortRun(id, true)
    await cancelManualCompaction(id)
    clearOutbox(id)
    await api.setConversationState([id], 'trash')
    if (id === activeId) resetActiveConversation()
    await reloadConversations()
  }

  const archiveConversation = async (id: string) => {
    clearMemoryTimer(id)
    await abortRun(id, true)
    await cancelManualCompaction(id)
    clearOutbox(id)
    await api.setConversationState([id], 'archive')
    if (id === activeIdRef.current) rememberActive(null)
    await reloadConversations()
    setNotice('已归档，可在「历史与归档」中找回')
  }

  const applyHistoryAction = async (
    action: 'archive' | 'unarchive' | 'trash' | 'restore' | 'purge',
    ids: string[],
  ) => {
    if (ids.length === 0) return
    if (action === 'archive' || action === 'trash' || action === 'purge') {
      for (const id of ids) {
        clearMemoryTimer(id)
        clearOutbox(id)
      }
      await Promise.all(ids.map((id) => abortRun(id, true)))
      await Promise.all(ids.map(cancelManualCompaction))
    }
    if (action === 'purge') await api.purgeConversations(ids)
    else await api.setConversationState(ids, action)
    setHistorySelection(new Set())
    setHistoryConfirm('')
    if (action === 'trash' && ids.includes(activeId)) resetActiveConversation()
    if (action === 'purge' && ids.includes(activeId)) resetActiveConversation()
    if (action === 'archive' && ids.includes(activeIdRef.current)) rememberActive(null)
    await reloadConversations()
    setNotice(
      action === 'purge'
        ? `已彻底删除 ${ids.length} 个对话`
        : action === 'trash'
          ? `已移入回收站 ${ids.length} 个对话`
          : action === 'restore'
            ? `已恢复 ${ids.length} 个对话到最近列表`
            : action === 'archive'
              ? `已归档 ${ids.length} 个对话`
              : `已放回最近对话 ${ids.length} 个`,
    )
  }

  const queueTitleWrite = (id: string, next: string): Promise<void> => {
    const previous = titleWritesRef.current.get(id) ?? Promise.resolve()
    const job = previous.then(async () => {
      await api.renameConversation(id, next)
      await reloadConversations()
    })
    const settled = job.then(
      () => undefined,
      () => undefined,
    )
    titleWritesRef.current.set(id, settled)
    void settled.then(() => {
      if (titleWritesRef.current.get(id) === settled) titleWritesRef.current.delete(id)
    })
    return job
  }

  const maybeGenerateTitle = async (
    convo: Message[],
    targetId: string,
    cfg: ProviderSetting,
    model: string,
  ) => {
    if (!model || titledRef.current.has(targetId) || manualTitlesRef.current.has(targetId)) return
    const users = convo.filter((m) => m.role === 'user')
    if (users.length !== 1) return
    const assistantText = convo
      .filter((m) => m.role === 'assistant')
      .map((m) => messageText(m))
      .join('\n')
      .trim()
    if (!assistantText) return
    titledRef.current.add(targetId)
    try {
      const title = await generateTitle(messageText(users[0]), assistantText, cfg, model)
      if (!title || manualTitlesRef.current.has(targetId)) return
      await queueTitleWrite(targetId, title.slice(0, 30))
    } catch {
      // A title is best-effort; never surface its failure.
    }
  }

  const renameTitle = async (id: string, raw: string) => {
    const next = cleanManualTitle(raw)
    if (!next) return
    // Reserve the name before the write: a job that passed its guard while this
    // rename was in flight must not overwrite it after the write settles.
    manualTitlesRef.current.add(id)
    titledRef.current.add(id)
    try {
      await queueTitleWrite(id, next)
    } catch (e) {
      setError(`标题修改失败：${String(e)}`)
    }
  }

  const buildToolSchemas = useCallback((): ToolSchema[] => {
    const schemas: ToolSchema[] = [
      ...localToolSchemas(),
      ...(settings.enableHistoryTool ? HISTORY_TOOL_SCHEMAS : []),
      ...tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema as Record<string, unknown>,
      })),
    ]
    for (const type of settings.providerTools) {
      schemas.push({
        name: `provider:${type}`,
        description: `供应商原生工具 ${type}`,
        parameters: { type: 'object', properties: {} },
        providerTool: { type },
      })
    }
    if (activeBase) {
      schemas.push({
        name: 'query_knowledge_base',
        description: '检索知识库中的相关片段',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      })
    }
    return schemas
  }, [
    activeBase,
    settings.enableHistoryTool,
    settings.enableMemory,
    settings.enableMemoryTools,
    settings.providerTools,
    tools,
  ])

  /** Persist display-only heartspeech annotations for a finished reply. */
  const applyMessageAnnotations = async (
    targetId: string,
    messageId: string,
    annotations: MessageAnnotations,
  ) => {
    if (
      annotations.whispers.length === 0 &&
      annotations.memoryRefs.length === 0 &&
      annotations.sources.length === 0
    ) {
      return
    }
    try {
      const saved = await api.annotateMessage(targetId, messageId, annotations)
      if (!saved) return
      if (activeIdRef.current === targetId) {
        setMessages((prev) =>
          prev.map((message) =>
            message.id === messageId
              ? {
                  ...message,
                  whispers: annotations.whispers,
                  memoryRefs: annotations.memoryRefs,
                  sources: annotations.sources,
                }
              : message,
          ),
        )
      }
    } catch {
      // Evidence annotations are optional and never surface as a chat error.
    }
  }

  const runChat = async (
    base: Message[],
    targetId: string,
    options: { focus?: boolean; queueItem?: OutboxItem; title?: string } = {},
  ) => {
    // A new turn cancels an idle memory job for this conversation so it works
    // on the settled transcript rather than an intermediate snapshot.
    clearMemoryTimer(targetId)
    // A queued run must not steal the view from the conversation on screen.
    const focus = options.focus ?? true
    // A rejected queued message returns to the front of its queue, where the
    // strip keeps showing it. The composer may hold the user's next draft, so
    // it is never touched here.
    const requeue = () => {
      const item = options.queueItem
      if (!item) return
      enqueueFront(outbox, targetId, item)
      bumpOutbox()
    }
    const reject = () => {
      startingRef.current.delete(targetId)
      requeue()
    }
    // Reserve synchronously: two fast sends must not both pass the guard while
    // the first is still waiting for the credential cache.
    if (runsRef.current.has(targetId) || startingRef.current.has(targetId)) {
      requeue()
      return
    }
    const controller = new AbortController()
    startingRef.current.set(targetId, controller)
    // A persisted sentinel provider can render before the credential cache has
    // loaded; wait, then re-hydrate from the raw settings row.
    try {
      await keychainReady()
    } catch (e) {
      if (controller.signal.aborted) {
        startingRef.current.delete(targetId)
        return
      }
      setError(String(e))
      reject()
      return
    }
    // Archive/trash/purge can abort the run while keychain hydration is
    // pending. Do not start the request or put its queue item back afterward.
    if (controller.signal.aborted) {
      startingRef.current.delete(targetId)
      return
    }
    const provider = activeSelection ? hydrateProvider(activeSelection.provider) : undefined
    const model = activeModel
    if (!provider || !model) {
      setError('请先在设置中添加供应商和模型')
      reject()
      return
    }
    if (!model.model.trim()) {
      setError('当前模型没有填写模型 ID，请在设置中补全')
      reject()
      return
    }
    // A sentinel provider with no cached key means the credential entry is
    // missing (or the store is unavailable) — say so instead of a bare 401.
    if (
      !provider.apiKey &&
      settings.providers.some((p) => p.id === provider.id && p.apiKey === KEYCHAIN_SENTINEL)
    ) {
      setError('未找到该供应商的 API Key，请在设置中重新填写')
      reject()
      return
    }
    // Bind the view to this conversation right away; a brand-new chat gets its
    // id before the first token, so switching away and back can find it.
    if (shouldFocusRun(targetId, activeIdRef.current, focus)) {
      activeIdRef.current = targetId
      // A brand-new chat has no `openConversation` call to remember it.
      rememberActive(targetId)
      setActiveId(targetId)
      // Sending is an explicit request to watch the new output.
      markFollowing(true)
    }
    let convo: Message[] = base
    let ok = true
    let aborted = false
    // Consecutive unusable tool calls (unknown name, or a call written as text)
    // are counted across tool rounds of this run; a successful call clears it.
    const toolCallGuard = createToolCallGuard()
    // Token deltas arrive faster than the display refreshes, so coalesce them
    // into one paint per frame instead of one setState per delta. The pending
    // array is captured at flush time, so a frame always paints the newest
    // tokens, and every deterministic exit path goes through `paintNow`.
    let pendingRender: Message[] | null = null
    let renderHandle = 0
    /** Keep the run's own transcript current; paint only the visible chat. */
    const publish = (next: Message[]) => {
      const run = runsRef.current.get(targetId)
      if (run) run.messages = next
      if (activeIdRef.current === targetId) setMessages(next)
    }
    const flushRender = () => {
      renderHandle = 0
      const next = pendingRender
      pendingRender = null
      if (next) publish(next)
    }
    const render = (next: Message[]) => {
      pendingRender = next
      if (!renderHandle) renderHandle = requestAnimationFrame(flushRender)
    }
    /** Deterministic states (tool rounds, final or aborted messages) paint now. */
    const paintNow = (next: Message[]) => {
      pendingRender = null
      if (renderHandle) {
        cancelAnimationFrame(renderHandle)
        renderHandle = 0
      }
      publish(next)
    }
    const commit = (next: Message[]) => {
      convo = next
      paintNow(next)
    }
    const lifecycle = createRunLifecycle(controller)
    const runState: ActiveRun = { messages: convo, lifecycle }
    runsRef.current.set(targetId, runState)
    // The run owns the reservation now.
    startingRef.current.delete(targetId)
    markRunning(targetId, true)
    setGenMetrics((prev) => {
      if (!(targetId in prev)) return prev
      const next = { ...prev }
      delete next[targetId]
      return next
    })
    setError('')
    setNotice('')
    // Paint the base transcript now: the user turn must be visible before the
    // first token, and a background drain must not repaint the visible chat.
    paintNow(convo)
    // Persist the user turn before streaming so a new conversation appears in
    // the sidebar and can be reopened (with its live transcript) mid-run.
    const existingTitle = conversations.find((c) => c.id === targetId)?.title?.trim()
    const firstUser = [...convo].reverse().find((m) => m.role === 'user')
    const initialTitle = (firstUser ? messageText(firstUser) : '').slice(0, 30) || '新对话'
    // Keep a generated title on later turns; only a new row takes the user text.
    // A queued turn continues the title the previous run settled on: the
    // `conversations` state may not have re-rendered yet when the drain is
    // immediate, and the first user text would otherwise overwrite a good title.
    const saveTitle = options.title || existingTitle || initialTitle
    // Query the ledger for the current conversation scope: the projection
    // returns active items only plus an explicit conflicts list that the model
    // must treat as unresolved.
    let memoryXml = ''
    let annotationMemories: AnnotationMemoryInput[] = []
    let memoryRulesText = ''
    if (settings.enableMemory) {
      try {
        const recallQuery = buildRecallQuery(convo)
        const view = await recallMemory(
          recallQuery,
          { conversation_id: targetId },
          hydrateEmbedding(settings.embedding),
          { expand: true, includeEvents: false, limit: 8 },
        )
        memoryXml = view.context_xml ?? ''
        memoryRulesText = view.rules ?? ''
        annotationMemories = view.items
          .filter((item) => (item.status ?? 'active') !== 'superseded')
          .slice(0, 8)
          .map((item) => ({
            memoryId: item.memory_id,
            content: item.content,
            version: item.version,
            date: formatDay(Date.parse(item.updated_at)),
            validFrom: item.valid_from,
            validTo: item.valid_to,
          }))
      } catch {
        memoryXml = ''
        memoryRulesText = ''
      }
    }
    const memoryRules = settings.enableMemory ? memoryRulesText : ''
    // The identity block is implicit: it names the app and the active
    // provider/model, and must stay ahead of what the user can edit.
    const systemText = composeSystemPrompt(
      buildIdentityPrompt(provider.name, model.model, provider.protocol),
      settings.systemPrompt,
      settings.autoLocation ? buildLocationPrompt(approximateCity(systemTimeZone())) : '',
      memoryRules,
      memoryXml,
    )
    const toolSchemas = buildToolSchemas()
    lifecycle.persisting = true
    try {
      await persistConversation(
        targetId,
        saveTitle,
        JSON.stringify(convo),
        activeIdRef.current === targetId,
      )
    } catch {
      // The final save reports failures; keep streaming meanwhile.
    } finally {
      lifecycle.persisting = false
    }
    try {
      await reloadConversations()
    } catch {
      // The final save reports failures; keep streaming meanwhile.
    }
    try {
      for (let step = 0; step < 8; step += 1) {
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        // Only the most recent image-bearing user turns keep their images:
        // re-sending every historical image each turn bloats the request and
        // the bill. The transcript itself stays untouched.
        // Fold adjacent user turns for the request only: an interrupted run can
        // leave two in a row, which strict providers reject.
        const requestConvo = normalizeUserTurns(
          labelUserMessages(trimHistoryImages(convo, settings.historyImageTurns)),
        )
        const requestMessages: Message[] = systemText
          ? [
              {
                id: 'system',
                role: 'system',
                parts: [{ type: 'text', text: systemText }],
                createdAt: 0,
              },
              ...requestConvo,
            ]
          : requestConvo
        const request: ChatRequest = {
          model: model.model,
          messages: requestMessages,
          maxTokens: model.maxOutputTokens,
          reasoningEffort: model.reasoningEffort,
          tools: toolSchemas.length ? toolSchemas : undefined,
        }
        const generator = adapters[provider.protocol].stream(request, provider, controller.signal)
        const stepStartedAt = performance.now()
        let firstDeltaAt = 0
        let lastDeltaAt = 0
        let generatedText = ''
        const noteDelta = (text: string) => {
          const now = performance.now()
          if (!firstDeltaAt) {
            firstDeltaAt = now
            const ttftMs = Math.round(now - stepStartedAt)
            setGenMetrics((prev) => ({ ...prev, [targetId]: { ...prev[targetId], ttftMs } }))
          }
          lastDeltaAt = now
          generatedText += text
        }
        const finishStepMetrics = () => {
          if (!firstDeltaAt) return
          const outputTokens = estimateTokens(generatedText)
          const streamingMs = lastDeltaAt - firstDeltaAt
          setGenMetrics((prev) => ({
            ...prev,
            [targetId]: {
              ttftMs: Math.round(firstDeltaAt - stepStartedAt),
              // Too short a window makes the rate meaningless (and huge).
              tps: streamingMs >= 100 ? outputTokens / (streamingMs / 1000) : undefined,
              outputTokens,
            },
          }))
        }
        let answer = ''
        let reasoning = ''
        let streamError = ''
        const calls: Array<{
          id: string
          name: string
          args: unknown
          argsError?: string
          /** Synthesised from prose; never executed, only answered with an error. */
          textForm?: boolean
        }> = []
        const streamingParts = () => {
          const parts: Message['parts'] = []
          if (reasoning) parts.push({ type: 'reasoning', text: reasoning })
          if (answer) parts.push({ type: 'text', text: answer })
          return parts
        }
        try {
          for await (const event of generator as AsyncGenerator<StreamEvent>) {
            if (event.type === 'reasoning_delta') {
              // Reasoning is display-only: do not count it toward TTFT/TPS.
              reasoning += event.text
              render([
                ...convo,
                {
                  id: 'streaming',
                  role: 'assistant',
                  parts: streamingParts(),
                  createdAt: Date.now(),
                },
              ])
            } else if (event.type === 'text_delta') {
              noteDelta(event.text)
              answer += event.text
              render([
                ...convo,
                {
                  id: 'streaming',
                  role: 'assistant',
                  parts: streamingParts(),
                  createdAt: Date.now(),
                },
              ])
            } else if (event.type === 'tool_call') {
              calls.push({
                id: event.id,
                name: event.name,
                args: event.args,
                ...(event.argsError ? { argsError: event.argsError } : {}),
              })
            } else if (event.type === 'error') {
              streamError = event.message
              if (activeIdRef.current === targetId) setError(event.message)
            }
          }
        } catch (e) {
          if (controller.signal.aborted) {
            aborted = true
            finishStepMetrics()
            const partial = streamingParts()
            if (partial.length > 0) {
              commit([
                ...convo,
                { id: uid(), role: 'assistant', parts: partial, createdAt: Date.now() },
              ])
            }
            break
          }
          throw e
        }
        finishStepMetrics()
        if (controller.signal.aborted) {
          aborted = true
          const partial = streamingParts()
          if (partial.length > 0) {
            commit([
              ...convo,
              { id: uid(), role: 'assistant', parts: partial, createdAt: Date.now() },
            ])
          }
          break
        }
        if (aborted) break
        if (streamError && !answer && calls.length === 0) {
          ok = false
          break
        }
        // A model can write a tool call into its prose instead of emitting a
        // protocol tool_call event. Turn every recognised one into a real call
        // so it is answered in this turn instead of ending it; a known name is
        // still not executed, it is told to use the protocol.
        const pseudoCalls = parsePseudoToolCalls(answer)
        if (pseudoCalls.length > 0) {
          answer = stripPseudoToolCalls(answer, pseudoCalls)
          calls.push(
            ...pseudoCalls.map((call) => ({
              id: `pseudo-${uid()}`,
              name: call.name,
              args: call.args,
              textForm: true,
            })),
          )
        }
        if (calls.length === 0) {
          commit([
            ...convo,
            {
              id: uid(),
              role: 'assistant',
              parts: streamingParts(),
              createdAt: Date.now(),
            },
          ])
          break
        }
        commit([
          ...convo,
          {
            id: uid(),
            role: 'assistant',
            parts: [
              ...streamingParts(),
              ...calls.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, args: c.args })),
            ],
            createdAt: Date.now(),
          },
        ])
        await nextPaint()

        let stopAfterTools = false

        for (const call of calls) {
          if (controller.signal.aborted) {
            aborted = true
            break
          }

          const toolMessageId = uid()
          commit([
            ...convo,
            {
              id: toolMessageId,
              role: 'tool',
              parts: [
                {
                  type: 'tool_result',
                  id: call.id,
                  name: call.name,
                  content: '',
                  status: 'running',
                },
              ],
              createdAt: Date.now(),
            },
          ])
          await nextPaint()

          let content: string
          let isError = false
          if (stopAfterTools) {
            // Every announced call still needs a result for strict providers.
            isError = true
            content = '已停止：连续收到无法执行的工具调用，本轮不再继续。'
          } else {
            try {
              const known = isKnownTool(call.name, toolSchemas)
              if (!known || call.textForm) {
                isError = true
                const decision = toolCallGuard.recordFailure()
                if (decision.shouldStop) {
                  stopAfterTools = true
                  content = `Error: 连续 ${MAX_TOOL_CALL_RETRIES} 次收到无法执行的工具调用（${call.name}），已停止。请通过工具调用协议调用已提供的工具。`
                } else if (!known) {
                  content = `Error: 工具 ${call.name} 不存在。可用工具：${formatAvailableTools(toolSchemas)}`
                } else {
                  content = `Error: 检测到文本形式的工具调用 ${call.name}，未执行。请通过工具调用协议发起，不要把调用写在正文里。`
                }
              } else if (call.argsError) {
                isError = true
                content = `工具参数无效，未执行：${call.argsError}`
              } else {
                const localTool = findLocalTool(call.name)
                if (localTool) {
                  content = await localTool.run(call.args as Record<string, unknown>)
                } else if (settings.enableHistoryTool && isHistoryTool(call.name)) {
                  content = await runHistoryTool(
                    call.name,
                    call.args as Record<string, unknown>,
                    { embedding: hydrateEmbedding(settings.embedding), excludeConvId: targetId },
                  )
                } else if (call.name === 'query_knowledge_base') {
                  const query = String((call.args as { query?: string })?.query ?? '')
                  const kb = bases.find((b) => b.id === activeBase)
                  const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
                  if (!embeddingModel) throw new Error('知识库没有可用的嵌入模型')
                  const vector =
                    (await embedTexts([query], { ...hydrateEmbedding(settings.embedding), model: embeddingModel }))[0] ?? []
                  const hits = await api.searchBase(activeBase, vector, 5, embeddingModel)
                  content = JSON.stringify(hits)
                } else {
                  const tool = tools.find((t) => t.name === call.name)
                  if (!tool) {
                    isError = true
                    content = `未知工具：${call.name}`
                  } else {
                    const result = await api.callTool(
                      tool.serverId,
                      tool.remoteName,
                      call.args as Record<string, unknown>,
                    )
                    content = resultText(result)
                    if (result && typeof result === 'object' && (result as { isError?: boolean }).isError) {
                      isError = true
                    }
                  }
                }
                if (!isError) toolCallGuard.recordSuccess()
              }
            } catch (e) {
              isError = true
              content = `tool error: ${String(e)}`
            }
          }

          if (controller.signal.aborted) {
            commit(
              convo.map((m) =>
                m.id === toolMessageId
                  ? {
                      ...m,
                      parts: [
                        {
                          type: 'tool_result' as const,
                          id: call.id,
                          name: call.name,
                          content: '已取消',
                          isError: true,
                          status: 'done' as const,
                        },
                      ],
                    }
                  : m,
              ),
            )
            aborted = true
            break
          }

          commit(
            convo.map((m) =>
              m.id === toolMessageId
                ? {
                    ...m,
                    parts: [
                      {
                        type: 'tool_result' as const,
                        id: call.id,
                        name: call.name,
                        content,
                        isError,
                        status: 'done' as const,
                      },
                    ],
                  }
                : m,
            ),
          )
          await nextPaint()
        }
        if (aborted) {
          // Every announced tool_call needs a result, or the provider rejects the
          // next request. An interrupt can stop the loop before later calls run.
          // Checked before the guard stop: an abort must not leave a call open.
          const answered = new Set(
            convo.flatMap((m) => m.parts.filter((p) => p.type === 'tool_result').map((p) => p.id)),
          )
          const unanswered = calls.filter((c) => !answered.has(c.id))
          if (unanswered.length > 0) {
            commit([
              ...convo,
              ...unanswered.map((call) => ({
                id: uid(),
                role: 'tool' as const,
                parts: [
                  {
                    type: 'tool_result' as const,
                    id: call.id,
                    name: call.name,
                    content: '已取消',
                    isError: true,
                    status: 'done' as const,
                  },
                ],
                createdAt: Date.now(),
              })),
            ])
          }
          break
        }
        if (stopAfterTools) {
          const message = `连续 ${MAX_TOOL_CALL_RETRIES} 次收到无法执行的工具调用，已停止本轮。请通过工具调用协议调用已提供的工具。`
          if (activeIdRef.current === targetId) setError(message)
          commit([
            ...convo,
            {
              id: uid(),
              role: 'assistant',
              parts: [{ type: 'text', text: message }],
              createdAt: Date.now(),
            },
          ])
          break
        }
      }
      if (!aborted) {
        const last = convo[convo.length - 1]
        if (last?.role === 'tool') {
          commit([
            ...convo,
            {
              id: uid(),
              role: 'assistant',
              parts: [{ type: 'text', text: '已达到工具调用步数上限，停止继续调用。' }],
              createdAt: Date.now(),
            },
          ])
        }
      }
    } catch (e) {
      if (controller.signal.aborted) {
        aborted = true
      } else {
        ok = false
        if (activeIdRef.current === targetId) setError(String(e))
      }
    } finally {
      const bgProvider =
        (utilitySelection ? hydrateProvider(utilitySelection.provider) : undefined) ?? provider
      const bgModel = (utilityModel?.model ?? model.model).trim()
      // Auto-compact a successful turn before persisting it, so the saved
      // transcript is the compacted one and the next request stays small.
      if (settings.autoCompact && !aborted && ok && bgModel) {
        const window =
          model.contextWindow ?? inferModelMeta(model.model, provider.protocol).contextWindow
        const requestConvo = labelUserMessages(trimHistoryImages(convo, settings.historyImageTurns))
        const used =
          estimateTokens(systemText) +
          requestConvo.reduce((total, message) => total + messageTokens(message), 0) +
          estimateImageTokens(requestConvo) +
          estimateTokens(JSON.stringify(toolSchemas))
        if (window > 0 && used / window >= settings.compactThreshold) {
          markCompacting(targetId, true)
          try {
            const compacted = await compactMessages(convo, bgProvider, bgModel, {
              keepTokens: Math.max(400, Math.floor(window * 0.3)),
              signal: controller.signal,
            })
            if (compacted) {
              convo = compacted
              commit(convo)
            }
          } catch (e) {
            // Best-effort: keep the full transcript if the summary fails. A
            // timeout is worth surfacing because the turn waited on it.
            if (
              e instanceof Error &&
              e.message.includes('压缩超时') &&
              activeIdRef.current === targetId
            ) {
              setNotice('自动压缩超时，可稍后手动压缩')
            }
          } finally {
            markCompacting(targetId, false)
          }
        }
      }
      if (shouldPersistRun(lifecycle)) {
        lifecycle.persisting = true
        try {
          await persistConversation(
            targetId,
            saveTitle,
            JSON.stringify(convo),
            activeIdRef.current === targetId,
          )
        } catch (e) {
          if (activeIdRef.current === targetId) setError(`会话保存失败: ${String(e)}`)
        } finally {
          lifecycle.persisting = false
        }
        try {
          await reloadConversations()
          void runIndexing(true)
        } catch (e) {
          if (activeIdRef.current === targetId) setError(`会话保存失败: ${String(e)}`)
        }
      }
      try {
        if (!aborted && ok && shouldPersistRun(lifecycle)) {
          if (settings.enableMemory && bgModel) {
            // The ledger engine decides whether this turn is worth processing
            // (trivial acknowledgements finish immediately). Wait for a quiet
            // interval so one conversation settles before spending utility calls.
            const existingTimer = memoryPipelineTimers.current.get(targetId)
            if (existingTimer !== undefined) window.clearTimeout(existingTimer)
            const timer = window.setTimeout(() => {
              memoryPipelineTimers.current.delete(targetId)
              const embeddingCfg = hydrateEmbedding(settings.embedding)
              void enqueueMemoryPipeline(
                targetId,
                bgProvider,
                bgModel,
                settings.autoConfirmExtracted,
              )
                .then(async () => {
                  refreshAll()
                  // Keep the semantic index warm after new events/memories land.
                  try {
                    await syncMemoryEmbeddings(embeddingCfg)
                  } catch {
                    // Semantic sync is best-effort; lexical recall still works.
                  }
                })
                .catch(() => undefined)
            }, 20_000)
            memoryPipelineTimers.current.set(targetId, timer)
          }
          if (bgModel) {
            void maybeGenerateTitle(convo, targetId, bgProvider, bgModel)
            const assistant = [...convo]
              .reverse()
              .find((m) => m.role === 'assistant' && messageText(m).trim().length > 0)
            const alreadyAnnotated = Boolean(
              assistant?.whispers?.length || assistant?.memoryRefs?.length || assistant?.sources?.length,
            )
            if (assistant && !alreadyAnnotated) {
              const annotationInput = buildAnnotationInput(
                convo,
                assistant.id,
                annotationMemories,
              )
              if (annotationInput) {
                void generateAnnotations(annotationInput, bgProvider, bgModel)
                  .then((annotations) =>
                    applyMessageAnnotations(targetId, assistant.id, annotations),
                  )
                  .catch(() => undefined)
              }
            }
          }
        }
      } finally {
        // Decide after compaction and save: a Stop pressed during those awaits
        // must hold the queue too. The interrupt marker is consumed here, in the
        // same tick that drops the run, so a stale marker cannot outlive it.
        const stopped = controller.signal.aborted || !shouldPersistRun(lifecycle)
        const interrupted = interruptRef.current.delete(targetId)
        const reason: DrainReason = stopped ? (interrupted ? 'interrupt' : 'stop') : 'complete'
        runsRef.current.delete(targetId)
        startingRef.current.delete(targetId)
        markRunning(targetId, false)
        try {
          drainRef.current(targetId, convo, reason, saveTitle)
        } finally {
          lifecycle.finish()
        }
      }
    }
  }

  // Runs the next queued message with the latest render's settings. No deps:
  // `runChat` closes over settings/providers and is recreated every render.
  useEffect(() => {
    drainRef.current = (id, base, reason, title) => {
      if (!shouldDrain(reason)) return
      if (runsRef.current.has(id) || startingRef.current.has(id)) return
      if (compactingRef.current.has(id)) return
      const item = takeNext(outbox, id)
      if (!item) return
      bumpOutbox()
      void runChat([...base, outboxToMessage(item)], id, {
        focus: activeIdRef.current === id,
        queueItem: item,
        title,
      })
    }
  })

  const addImages = async (files: File[]) => {
    const list = files.filter((file) => file.type.startsWith('image/'))
    if (list.length === 0) return
    if (imageProcessingRef.current) {
      setNotice('图片仍在处理中，请稍后再发送')
      return
    }
    const room = MAX_IMAGES - pendingImages.length
    if (room <= 0) {
      setNotice(`一条消息最多 ${MAX_IMAGES} 张图片`)
      return
    }
    imageProcessingRef.current = true
    try {
      const used = pendingImages.reduce((total, image) => total + image.bytes, 0)
      const next = await filesToImages(list.slice(0, room), used)
      setPendingImages((prev) => [...prev, ...next])
      setError('')
    } catch (e) {
      setError(String(e))
    } finally {
      imageProcessingRef.current = false
    }
  }

  const send = async () => {
    if (imageProcessingRef.current) {
      setNotice('图片仍在处理中，完成后再发送')
      return
    }
    const text = input.trim()
    if ((!text && pendingImages.length === 0) || loadingConversation) return
    const targetId = activeIdRef.current || uid()
    if (compactingRef.current.has(targetId)) {
      setNotice('正在压缩，稍后再试')
      return
    }
    if (!activeProvider || !activeModel) {
      setError('请先在设置中添加供应商和模型')
      return
    }
    // Enter always goes through the outbox: an idle chat drains immediately, a
    // generating chat keeps the message for when the run finishes.
    enqueue(outbox, targetId, newOutboxItem(text, pendingImages))
    bumpOutbox()
    activeIdRef.current = targetId
    setActiveId(targetId)
    setInput('')
    setPendingImages([])
    const title = conversations.find((c) => c.id === targetId)?.title?.trim() ?? ''
    drainRef.current(targetId, messages, 'complete', title)
  }

  /** Ctrl/Cmd+Enter: send this message now by ending the current run. */
  const interrupt = async () => {
    if (imageProcessingRef.current) {
      setNotice('图片仍在处理中，完成后再打断发送')
      return
    }
    const id = activeIdRef.current
    if (!id || !runsRef.current.has(id)) {
      await send()
      return
    }
    const text = input.trim()
    const hasDraft = text.length > 0 || pendingImages.length > 0
    // Nothing to send: an empty Ctrl+Enter must not stop the run.
    if (!hasDraft && queuedItems(outbox, id).length === 0) return
    if (hasDraft) {
      enqueueFront(outbox, id, newOutboxItem(text, pendingImages))
      bumpOutbox()
      setInput('')
      setPendingImages([])
    }
    interruptRef.current.add(id)
    await abortRun(id)
  }

  const removeQueuedItem = (itemId: string) => {
    const id = activeIdRef.current
    if (!id) return
    if (removeQueued(outbox, id, itemId)) bumpOutbox()
  }

  /** Take a queued message back into the composer for editing. */
  const editQueuedItem = (itemId: string) => {
    const id = activeIdRef.current
    if (!id) return
    const item = queuedItems(outbox, id).find((entry) => entry.id === itemId)
    if (!item) return
    removeQueued(outbox, id, itemId)
    bumpOutbox()
    setInput(item.text)
    setPendingImages(item.images)
  }

  const regenerate = async () => {
    if (loadingConversation) return
    const existingId = activeIdRef.current
    const targetId = existingId || uid()
    if (runsRef.current.has(targetId) || startingRef.current.has(targetId)) return
    if (compactingRef.current.has(targetId)) {
      setNotice('正在压缩，稍后再试')
      return
    }
    const idx = messages.map((m) => m.role).lastIndexOf('user')
    if (idx < 0) return
    // Reusing history in a brand-new conversation requires fresh message ids
    // so the ledger does not reject them as foreign evidence.
    const base = existingId
      ? messages.slice(0, idx + 1)
      : messages.slice(0, idx + 1).map((m) => ({ ...m, id: uid() }))
    activeIdRef.current = targetId
    setActiveId(targetId)
    setMessages(base)
    await runChat(base, targetId)
  }

  const editAndRerun = async (id: string, text: string) => {
    if (loadingConversation || !text.trim()) return
    const targetId = activeIdRef.current || uid()
    if (runsRef.current.has(targetId) || startingRef.current.has(targetId)) return
    if (compactingRef.current.has(targetId)) {
      setNotice('正在压缩，稍后再试')
      return
    }
    const idx = messages.findIndex((m) => m.id === id)
    if (idx < 0) return
    const original = messages[idx]
    const images = original.parts.filter((part): part is ImagePart => part.type === 'image')
    const edited = messages.slice(0, idx + 1).map((m, i) =>
      i === idx
        ? {
            ...m,
            // A new id keeps the immutable evidence layer from treating the
            // edited text as the old message (and reusing stale evidence).
            id: uid(),
            parts: [{ type: 'text' as const, text: text.trim() }, ...images],
          }
        : m,
    )
    activeIdRef.current = targetId
    setActiveId(targetId)
    setMessages(edited)
    await runChat(edited, targetId)
  }

  const branchFrom = async (id: string) => {
    if (loadingConversation) return
    if (
      activeIdRef.current &&
      (runsRef.current.has(activeIdRef.current) || startingRef.current.has(activeIdRef.current))
    )
      return
    const idx = messages.findIndex((m) => m.id === id)
    if (idx < 0) return
    // Copied messages need fresh ids: ledger message ids are global, so
    // reusing the originals would make ingesting the branch fail and leave
    // proposals citing the original conversation's evidence.
    const slice = messages.slice(0, idx + 1).map((m) => ({ ...m, id: uid() }))
    const newId = uid()
    const title = messageText(slice[idx]).slice(0, 30) || '分支对话'
    await persistConversation(newId, title, JSON.stringify(slice), true)
    loadTokenRef.current += 1
    activeIdRef.current = newId
    setLoadingConversation(false)
    setActiveId(newId)
    markFollowing(true)
    setMessages(slice)
    await reloadConversations()
    setPage('chat')
    setNotice('已创建分支对话')
  }

  const compactActive = async () => {
    const id = activeIdRef.current
    if (!id) {
      setNotice('当前对话还没有开始')
      return
    }
    if (runsRef.current.has(id) || startingRef.current.has(id) || busy) {
      setNotice('正在生成，稍后再试')
      return
    }
    if (compacting || loadingConversation) return
    if (messages.length < 2) {
      setNotice('对话太短（至少 2 条消息）')
      return
    }
    if (compactingRef.current.has(id)) return
    const window = activeModel
      ? activeModel.contextWindow ??
        inferModelMeta(activeModel.model, activeProvider?.protocol ?? 'openai-chat').contextWindow
      : 0
    const task = createCompactionTask()
    compactionTasksRef.current.set(id, task)
    setError('')
    setNotice('正在压缩较早的对话历史…')
    markCompacting(id, true)
    try {
      const next = await compactConversation(messages, window, true, task.controller.signal)
      if (task.controller.signal.aborted) return
      if (!next) {
        setNotice('对话太短或没有可压缩的内容')
        return
      }
      // Do not paint a transcript the user has already navigated away from.
      if (activeIdRef.current === id) setMessages(next)
      const existingTitle = conversations.find((c) => c.id === id)?.title?.trim()
      await persistConversation(
        id,
        existingTitle || '新对话',
        JSON.stringify(next),
        activeIdRef.current === id,
      )
      await reloadConversations()
      setNotice('已压缩较早的对话历史')
    } catch (e) {
      if (!task.controller.signal.aborted) {
        setNotice('')
        setError(`压缩失败：${e instanceof Error ? e.message : String(e)}`)
      }
    } finally {
      // Keep the guard until the compacted transcript is persisted, otherwise
      // a send between the summary and the save can be overwritten.
      if (compactionTasksRef.current.get(id) === task) compactionTasksRef.current.delete(id)
      markCompacting(id, false)
      task.finish()
    }
  }

  // Keep a valid active model when providers or models change.
  useEffect(() => {
    const modelId = resolveActiveModelId(settings)
    if (modelId === null) {
      setError((current) =>
        current === '请先在设置中添加供应商和模型'
          ? current
          : '请先在设置中添加供应商和模型',
      )
      return
    }
    if (modelId !== settings.activeModelId) {
      setSettings((current) => ({ ...current, activeModelId: modelId }))
    }
    setError((current) =>
      current === '请先在设置中添加供应商和模型' ? '' : current,
    )
  }, [settings])

  // Dev-only: the self-test still needs a real endpoint, while the product UI
  // intentionally has no .env import. The probes live behind a dynamic import,
  // so they are excluded from every normal build by construction — a separate
  // async chunk that is simply never loaded.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (bootstrapped.current) return
    bootstrapped.current = true
    void import('./dev/selftest').then((m) => m.bootstrapEnvSettings(setSettings, setError))
  }, [])

  // Dev-only end-to-end probe that drives the real send() path.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.activeModelId || busy || autoSent.current || !keysReady) return
    autoSent.current = true
    setInput('只回复两个字母：ok')
  }, [settings.activeModelId, busy, keysReady])

  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (input !== '只回复两个字母：ok' || busy) return
    void send()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, busy])

  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (busy || messages.length < 2 || autoLogged.current) return
    autoLogged.current = true
    void import('./dev/selftest').then((m) =>
      m.logSendResult({
        messages,
        activeId,
        activeModelId: settings.activeModelId,
        error,
      }),
    )
  }, [busy, messages, settings.activeModelId, activeId, error])

  const testConnection = async () => {
    await keychainReady()
    const provider = activeSelection ? hydrateProvider(activeSelection.provider) : undefined
    const model = activeModel
    if (!provider || !model) {
      setTestResult('')
      setError('请先选择一个模型')
      return
    }
    if (!provider.apiKey && activeSelection?.provider.apiKey === KEYCHAIN_SENTINEL) {
      setTestResult('未找到该供应商的 API Key，请在设置中重新填写')
      return
    }
    setTesting(true)
    setTestResult('测试中…')
    setError('')
    const started = Date.now()
    let firstTokenMs: number | undefined
    try {
      const request: ChatRequest = {
        model: model.model,
        messages: [
          {
            id: 'test',
            role: 'user',
            parts: [{ type: 'text', text: '只回复两个字母：ok' }],
            createdAt: Date.now(),
          },
        ],
        maxTokens: model.maxOutputTokens,
        reasoningEffort: model.reasoningEffort,
      }
      let text = ''
      let failure = ''
      for await (const event of adapters[provider.protocol].stream(request, provider)) {
        if (event.type === 'text_delta') {
          if (!text && firstTokenMs === undefined) firstTokenMs = Date.now() - started
          text += event.text
        }
        if (event.type === 'error') failure = event.message
      }
      const elapsed = Date.now() - started
      const timing = [
        firstTokenMs !== undefined ? `首字 ${firstTokenMs}ms` : '',
        `总 ${elapsed}ms`,
      ]
        .filter(Boolean)
        .join(' · ')
      if (failure) {
        setTestResult(`连接失败 · ${timing}：${failure}`)
        setError(failure)
      } else {
        setTestResult(`连接成功 · ${timing}：${(text.trim() || '(空回复)').slice(0, 60)}`)
      }
    } catch (e) {
      setTestResult(`连接失败 · 总 ${Date.now() - started}ms：${String(e)}`)
      setError(String(e))
    } finally {
      setTesting(false)
    }
  }

  const pendingName =
    pendingFile?.name ?? (pendingPath ? (pendingPath.split(/[\\/]/).pop() ?? '') : '')

  const pickFile = async () => {
    if (!IN_TAURI) {
      document.getElementById('kb-file')?.click()
      return
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const picked = await open({
        multiple: false,
        directory: false,
        filters: [
          { name: '文档', extensions: ['pdf', 'md', 'txt', 'docx', 'png', 'jpg', 'jpeg'] },
        ],
      })
      if (typeof picked === 'string') {
        setPendingPath(picked)
        setPendingFile(null)
      }
    } catch (e) {
      setError(String(e))
    }
  }

  const reembedBase = async (baseId: number, nextModelRaw: string) => {
    const kb = bases.find((b) => b.id === baseId)
    if (!kb) {
      setError('知识库不存在')
      return
    }
    const nextModel = nextModelRaw.trim()
    if (!nextModel) {
      setError('请填写嵌入模型，例如 bge-m3')
      return
    }
    if (nextModel === kb.embeddingModel) {
      setNotice(`嵌入模型已经是 ${nextModel}`)
      return
    }
    if (reembeddingBase !== null) return
    if (importing) {
      setError('正在导入文档，请稍后再更换嵌入模型')
      return
    }
    if (!embeddingConfigured) {
      setError('未配置嵌入服务，无法重新计算向量')
      return
    }
    reembedCancelled.current = false
    reembedCommitStarted.current = false
    setReembedCancellable(true)
    setReembeddingBase(baseId)
    setReembedStage('读取分块文本')
    setError('')
    setNotice('')
    const guard = () => {
      if (reembedCancelled.current) throw new Error('__cancelled__')
    }
    try {
      const texts = await api.listBaseChunkTexts(baseId)
      guard()
      await keychainReady()
      guard()
      const cfg = { ...hydrateEmbedding(settings.embedding), model: nextModel }
      const vectors: number[][] = []
      const batchSize = 50
      for (let start = 0; start < texts.length; start += batchSize) {
        guard()
        setReembedStage(
          `重新生成向量 ${Math.min(start + batchSize, texts.length)} / ${texts.length}`,
        )
        const part = await embedTexts(texts.slice(start, start + batchSize), cfg)
        guard()
        vectors.push(...part)
      }
      guard()
      reembedCommitStarted.current = true
      setReembedCancellable(false)
      setReembedStage('写入知识库（提交中，无法取消）')
      const count = await api.reembedBase(baseId, kb.embeddingModel, nextModel, vectors)
      await refreshAll()
      setNotice(`已将「${kb.name}」的嵌入模型改为 ${nextModel}，重新计算 ${count} 个分块`)
    } catch (e) {
      if (String(e).includes('__cancelled__')) setNotice('已取消重建，原索引保持不变')
      else setError(`重建索引失败，原索引保持不变：${String(e)}`)
    } finally {
      reembedCommitStarted.current = false
      setReembedCancellable(false)
      setReembeddingBase(null)
      setReembedStage('')
    }
  }

  const cancelReembed = () => {
    if (reembedCommitStarted.current) return
    reembedCancelled.current = true
    setReembedStage('正在取消…')
  }

  const addDocument = async (mineru: boolean) => {
    if (!selectedBase) {
      setError('请先在“全部知识库”里选择或创建一个知识库')
      return
    }
    if (reembeddingBase === selectedBase) {
      setError('该知识库正在重建索引，请稍候')
      return
    }
    if (mineru && !settings.mineruBaseUrl.trim()) {
      setError('请先在设置中填写 MinerU 服务地址（PDF 解析需要）')
      return
    }
    if (importing) return
    if (!pendingFile && !pendingPath) {
      setError('请先选择文件')
      return
    }
    importCancelled.current = false
    setImporting(true)
    setImportName(pendingName)
    setImportStage('准备文件')
    setImportStarted(Date.now())
    setImportElapsed(0)
    setError('')
    setNotice('')
    const guard = () => {
      if (importCancelled.current) throw new Error('__cancelled__')
    }
    try {
      let sourcePath = pendingPath
      if (!sourcePath && pendingFile) {
        setImportStage('写入本地临时文件')
        const bytes = new Uint8Array(await pendingFile.arrayBuffer())
        guard()
        sourcePath = await api.writeUploadFileBase64(pendingFile.name, bytesToBase64(bytes))
        guard()
      }
      if (!sourcePath) throw new Error('无法读取所选文件')

      let texts: string[]
      if (mineru) {
        setImportStage('MinerU 上传并解析中，大文件可能需要几分钟')
        const text = await api.mineruConvert(sourcePath, settings.mineruBaseUrl, 2, '', false)
        guard()
        texts = chunkText(text)
      } else {
        setImportStage('读取文本')
        const text = pendingPath ? await api.readTextFile(pendingPath) : await pendingFile!.text()
        guard()
        texts = chunkText(text)
      }

      guard()
      setImportStage(`生成向量（${texts.length} 个分块）`)
      const kb = bases.find((b) => b.id === selectedBase)
      const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
      if (!embeddingModel) throw new Error('该知识库没有可用的嵌入模型')
      await keychainReady()
      const embeddings = await embedTexts(texts, { ...hydrateEmbedding(settings.embedding), model: embeddingModel })
      guard()
      setImportStage('写入知识库')
      const count = await api.addDocument(
        selectedBase,
        pendingName,
        texts,
        embeddings,
        embeddingModel,
      )
      setPendingFile(null)
      setPendingPath('')
      setBases(await api.listBases())
      setNotice(`已写入 ${pendingName}：${count} 个分块`)
      setPage('kb')
    } catch (e) {
      if (String(e).includes('__cancelled__')) {
        setNotice('已取消导入')
      } else {
        setError(String(e))
      }
    } finally {
      setImporting(false)
      setImportStage('')
      setImportName('')
    }
  }

  const cancelImport = () => {
    importCancelled.current = true
    setImportStage('正在取消…')
  }

  const runKbSearch = async () => {
    if (!selectedBase || !kbSearch.trim()) return
    try {
      const kb = bases.find((b) => b.id === selectedBase)
      const embeddingModel = (kb?.embeddingModel || settings.embedding.model).trim()
      if (!embeddingModel) throw new Error('该知识库没有可用的嵌入模型')
      await keychainReady()
      let hits: Array<{ text: string; filename: string; score: number }>
      let source: 'semantic' | 'text'
      try {
        if (!embeddingConfigured) throw new Error('未配置嵌入服务')
        const vector =
          (await embedTexts([kbSearch], {
            ...hydrateEmbedding(settings.embedding),
            model: embeddingModel,
          }))[0] ?? []
        hits = await api.searchBase(selectedBase, vector, 5, embeddingModel)
        source = 'semantic'
        setKbSearchMode('语义检索')
      } catch (e) {
        // Embedding is optional at query time: fall back to plain text instead
        // of leaving the user with no results at all.
        hits = await api.searchBaseText(selectedBase, kbSearch, 5)
        source = 'text'
        setKbSearchMode(`文本检索（嵌入不可用：${String(e).slice(0, 90)}）`)
      }
      setKbHits(hits.map((h) => ({ ...h, source })))
    } catch (e) {
      setError(String(e))
    }
  }

  // Dev-only KB probe: real embeddings -> SQLite add -> cosine search -> cleanup.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!keysReady) return
    if (!settings.embedding.baseUrl || !settings.embedding.model || kbRan.current) return
    kbRan.current = true
    void import('./dev/selftest').then((m) =>
      m.runKbProbe(hydrateEmbedding(settings.embedding), settings.mineruBaseUrl),
    )
  }, [settings.embedding, settings.mineruBaseUrl, keysReady])

  // Dev-only history probe: keyword + semantic search, archive, trash, restore, purge.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!keysReady) return
    if (!settings.embedding.baseUrl || !settings.embedding.model || historyRan.current) return
    historyRan.current = true
    void import('./dev/selftest').then((m) => m.runHistoryProbe(hydrateEmbedding(settings.embedding)))
  }, [settings.embedding, keysReady])

  // Dev-only MCP probe: register both MinerU servers, list tools, upload one file.
  useEffect(() => {
    if (import.meta.env.VITE_BESIDES_SELFTEST !== '1') return
    if (!settings.mineruBaseUrl || mcpRan.current) return
    mcpRan.current = true
    void import('./dev/selftest').then((m) => m.runMcpProbe(settings.mineruBaseUrl))
  }, [settings.mineruBaseUrl])

  const title = [...conversations, ...archivedConversations, ...trashedConversations].find(
    (c) => c.id === activeId,
  )?.title || '新对话'
  const toolErrorCount = Object.keys(toolErrors).length
  const historyTools = settings.enableHistoryTool ? HISTORY_TOOL_SCHEMAS : []
  const toolCount = tools.length + LOCAL_TOOLS.length + historyTools.length
  const toolNames = [
    ...tools.map((t) => t.name),
    ...LOCAL_TOOLS.map((t) => t.name),
    ...historyTools.map((t) => t.name),
  ]
  const themeLabel = theme === 'system' ? '跟随系统' : theme === 'light' ? '浅色' : '深色'
  const themeIcon: IconName = theme === 'system' ? 'monitor' : theme === 'light' ? 'sun' : 'moon'
  const historyRows = historyTab === 'archived' ? archivedConversations : trashedConversations
  const activeMemories = memories.filter((m) => m.status === 'active')
  const archivedMemories = memories.filter(
    (m) => m.status === 'archived' || m.status === 'forgotten',
  )
  const candidateMemories = memories.filter((m) => m.status === 'candidate')
  const uncertainMemories = memories.filter((m) => m.status === 'uncertain')
  const supersededMemories = memories.filter((m) => m.status === 'superseded')
  const contextWindow = activeModel
    ? activeModel.contextWindow ??
      inferModelMeta(activeModel.model, activeProvider?.protocol ?? 'openai-chat').contextWindow
    : 0
  const headerRecallQuery = useMemo(() => buildRecallQuery(messages), [messages])
  // Mirror runChat's recall query for the header estimate and the "本次召回"
  // debug badges; the ledger returns rendered context XML and rules.
  useEffect(() => {
    if (!settings.enableMemory) {
      setRecallXml('')
      setMemoryRules('')
      setRecalledIds([])
      return
    }
    let cancelled = false
    recallMemory(
      headerRecallQuery,
      activeId ? { conversation_id: activeId } : {},
      hydrateEmbedding(settings.embedding),
      { expand: true, includeEvents: false, limit: 8 },
    )
      .then((view) => {
        if (cancelled) return
        setRecallXml(view.context_xml ?? '')
        setMemoryRules(view.rules ?? '')
        setRecalledIds(view.items.map((item) => item.memory_id))
      })
      .catch(() => {
        if (cancelled) return
        setRecallXml('')
        setMemoryRules('')
        setRecalledIds([])
      })
    return () => {
      cancelled = true
    }
  }, [activeId, headerRecallQuery, memories, settings.enableMemory, settings.embedding])
  // Backfill semantic vectors for memories/events once per embedding config.
  const embeddingSyncKey = useRef('')
  useEffect(() => {
    if (!settings.enableMemory) return
    const cfg = hydrateEmbedding(settings.embedding)
    if (!cfg.model.trim() || !cfg.baseUrl.trim()) return
    const key = `${cfg.baseUrl}|${cfg.model}`
    if (embeddingSyncKey.current === key) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      // Mark only when the timer actually fires: StrictMode's setup→cleanup→
      // setup pass cancels the first timer and must be able to schedule again.
      embeddingSyncKey.current = key
      void syncMemoryEmbeddings(cfg, { batches: 2 })
        .then(() => refreshAll())
        .catch(() => {
          // Let a later settings/pipeline trigger retry this config.
          embeddingSyncKey.current = ''
        })
    }, 3_000)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [settings.enableMemory, settings.embedding, refreshAll])
  const contextUsed = useMemo(() => {
    if (!activeModel) return 0
    // Same system prompt, images and tool schemas as runChat. Image and schema
    // costs are rough estimates, but excluding them made auto-compaction fire late.
    let total = estimateTokens(
      composeSystemPrompt(
        buildIdentityPrompt(activeProviderName, activeModel.model, activeProviderProtocol),
        settings.systemPrompt,
        settings.autoLocation ? buildLocationPrompt(approximateCity(systemTimeZone())) : '',
        settings.enableMemory ? memoryRules : '',
        recallXml,
      ),
    )
    // The `streaming` placeholder is this round's output, not the input that
    // is sent to the model — exclude it so the ratio matches the compacted
    // request context (and the auto-compaction check in runChat).
    const requestConvo = labelUserMessages(
      trimHistoryImages(
        messages.filter((message) => message.id !== 'streaming'),
        settings.historyImageTurns,
      ),
    )
    total += requestConvo.reduce((sum, message) => sum + messageTokens(message), 0)
    total += estimateImageTokens(requestConvo)
    total += estimateTokens(JSON.stringify(buildToolSchemas()))
    return total
  }, [
    activeModel,
    activeProviderName,
    activeProviderProtocol,
    buildToolSchemas,
    messages,
    settings.systemPrompt,
    settings.autoLocation,
    settings.historyImageTurns,
    settings.enableMemory,
    memoryRules,
    recallXml,
  ])
  const contextLabel =
    contextWindow > 0
      ? `上下文 ≈ ${formatTokenCount(contextUsed)} / ${formatTokenCount(contextWindow)}（${Math.min(
          100,
          Math.round((contextUsed / contextWindow) * 100),
        )}%）`
      : ''
  const activeMetrics = activeId ? genMetrics[activeId] : undefined
  const genLabel = [
    activeMetrics?.ttftMs !== undefined ? `TTFT ${formatTtft(activeMetrics.ttftMs)}` : '',
    activeMetrics?.tps !== undefined ? `${Math.round(activeMetrics.tps)} tok/s` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const allHistorySelected =
    historyRows.length > 0 && historyRows.every((c) => historySelection.has(c.id))

  const toggleHistoryRow = (id: string) => {
    setHistoryConfirm('')
    setHistorySelection((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllHistory = () => {
    setHistoryConfirm('')
    setHistorySelection(allHistorySelected ? new Set() : new Set(historyRows.map((c) => c.id)))
  }

  const jumpToHit = async (convId: string, msgId: string) => {
    await openConversation(convId, msgId)
    setPage('chat')
  }

  /** Destructive actions need a second click instead of a blocking dialog. */
  const confirmThen = (kind: 'purge' | 'empty', ids: string[]) => {
    if (historyConfirm !== kind) {
      setHistoryConfirm(kind)
      window.setTimeout(
        () => setHistoryConfirm((current) => (current === kind ? '' : current)),
        4000,
      )
      return
    }
    void applyHistoryAction('purge', ids)
  }

  const cycleTheme = () => {
    setTheme((t) => (t === 'system' ? 'light' : t === 'light' ? 'dark' : 'system'))
  }

  const copyMessage = async (m: Message) => {
    try {
      await navigator.clipboard.writeText(messageText(m))
      setCopiedId(m.id)
      setTimeout(() => setCopiedId(''), 1400)
    } catch {
      // clipboard unavailable
    }
  }

  const patchProvider = (id: string, patch: Partial<ProviderSetting>) => {
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    }))
  }

  /** Hydrate the embedding key before any network call from Settings. */
  const resolveEmbeddingConfig = async (
    raw: Settings['embedding'],
  ): Promise<Settings['embedding'] | null> => {
    await keychainReady()
    let cfg = hydrateEmbedding(raw)
    if (!cfg.apiKey) {
      try {
        const stored = await readStoredKey(EMBEDDING_OWNER, embeddingSecretKey())
        if (stored) cfg = { ...cfg, apiKey: stored }
      } catch (e) {
        setEmbeddingFetchStatus(`无法读取系统凭据：${String(e)}`)
        return null
      }
    }
    if (!cfg.apiKey && raw.apiKey === KEYCHAIN_SENTINEL) {
      setEmbeddingFetchStatus('未找到嵌入服务的 API Key，请在设置中重新填写')
      return null
    }
    return cfg
  }

  const fetchEmbeddingModels = async (raw?: Settings['embedding']) => {
    const input = raw ?? settings.embedding
    if (!input.baseUrl.trim()) {
      setEmbeddingFetchStatus('先填写 Base URL')
      return
    }
    const cfg = await resolveEmbeddingConfig(input)
    if (!cfg) return
    setEmbeddingFetchStatus('拉取中…')
    const started = Date.now()
    try {
      const res = await fetchModelList({ ...cfg, protocol: 'openai-chat' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { data?: Array<{ id?: string }> }
      const ids = [
        ...new Set((json.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean)),
      ]
      setEmbeddingModels(ids)
      setEmbeddingFetchStatus(
        `已拉取 ${ids.length} 个模型 · ${Date.now() - started}ms，点模型 ID 可选择`,
      )
    } catch (e) {
      setEmbeddingFetchStatus(`拉取失败：${String(e)}`)
    }
  }

  const testEmbedding = async (raw?: Settings['embedding']) => {
    const input = raw ?? settings.embedding
    if (!input.baseUrl.trim() || !input.model.trim()) {
      setEmbeddingFetchStatus('先填写 Base URL 和模型')
      return
    }
    const cfg = await resolveEmbeddingConfig(input)
    if (!cfg) return
    const result = await probeEmbedding(cfg)
    if (result.ok) {
      setEmbeddingFetchStatus(
        `连接正常 · ${result.latencyMs}ms · 维度 ${result.dimensions ?? '?'}`,
      )
    } else {
      setEmbeddingFetchStatus(
        `连接失败 · ${result.latencyMs}ms · ${
          result.httpStatus ? `HTTP ${result.httpStatus} · ` : ''
        }${result.error ?? ''}`,
      )
    }
  }

  /** Copy a provider's endpoint and key into the embedding config once. */
  const applyEmbeddingProvider = async (providerId: string) => {
    const provider = settings.providers.find((p) => p.id === providerId)
    if (!provider) return
    await keychainReady()
    let key = hydrateProvider(provider).apiKey
    if (!key) {
      try {
        key = (await readStoredKey(provider.id, providerSecretKey(provider.id))) ?? ''
      } catch {
        key = ''
      }
    }
    setSettings((s) => ({ ...s, embedding: { ...s.embedding, baseUrl: provider.baseUrl } }))
    if (!key) {
      setEmbeddingFetchStatus('已带入 Base URL；该供应商没有可用 Key，请手动填写')
      return
    }
    const stored = await storeKey(embeddingSecretKey(), EMBEDDING_OWNER, key)
    if (!stored) {
      setEmbeddingFetchStatus('无法访问系统凭据存储，Key 未复制；请手动填写')
      return
    }
    setSettings((s) => ({
      ...s,
      embedding: { ...s.embedding, baseUrl: provider.baseUrl, apiKey: KEYCHAIN_SENTINEL },
    }))
    setEmbeddingFetchStatus('已带入该供应商的 Base URL 与 Key')
  }

  const fetchModels = async (rawProvider: ProviderSetting) => {
    // The settings object holds the keychain sentinel (or an empty row whose
    // key was just stored); wait for the boot cache before building headers.
    await keychainReady()
    let p = hydrateProvider(rawProvider)
    if (!p.baseUrl.trim()) {
      setModelFetchStatus((s) => ({ ...s, [p.id]: '先填写 Base URL' }))
      return
    }
    // A row can be empty while its key already sits in the store (adoption not
    // finished, or a key just written). Read it on demand so the pull works.
    if (!p.apiKey) {
      try {
        const stored = await readStoredKey(p.id, providerSecretKey(p.id))
        if (stored) p = { ...p, apiKey: stored }
      } catch (e) {
        // A locked/denied keychain must not masquerade as a 401.
        setModelFetchStatus((s) => ({ ...s, [p.id]: `无法读取系统凭据：${String(e)}` }))
        return
      }
    }
    // A sentinel row with no cached value means the entry is missing (or the
    // store is unavailable): say so instead of sending an empty Bearer.
    if (!p.apiKey && rawProvider.apiKey === KEYCHAIN_SENTINEL) {
      setModelFetchStatus((s) => ({
        ...s,
        [p.id]: '未找到该供应商的 API Key，请在设置中重新填写',
      }))
      return
    }
    setModelFetchStatus((s) => ({ ...s, [p.id]: '拉取中…' }))
    try {
      const res = await fetchModelList(p)
      if (!res.ok) {
        // An empty key and a 401 usually mean the credential never made it
        // into the request; name that instead of a bare HTTP code. Anthropic-
        // compatible gateways often expose only /v1/messages, so a rejected
        // model list there is not an auth failure.
        let hint = ''
        if (res.status === 401 && !p.apiKey) {
          hint = '（本次请求没有携带 API Key）'
        } else if (
          p.protocol === 'anthropic' &&
          (res.status === 401 || res.status === 404 || res.status === 405)
        ) {
          hint = '（如果 Key 可正常对话，说明该接口不提供模型列表；请手动填写模型 ID）'
        }
        throw new Error(`HTTP ${res.status}${hint}`)
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> }
      const ids = [
        ...new Set((json.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean)),
      ]
      setModelOptions((s) => ({ ...s, [p.id]: ids }))
      setModelFetchStatus((s) => ({
        ...s,
        [p.id]: ids.length ? `已拉取 ${ids.length} 个模型，点模型 ID 可选择` : '接口没有返回模型列表',
      }))
    } catch (e) {
      setModelFetchStatus((s) => ({ ...s, [p.id]: `拉取失败：${String(e)}` }))
    }
  }

  const detectModel = async (rawProvider: ProviderSetting, m: ModelSetting) => {
    await keychainReady()
    const p = hydrateProvider(rawProvider)
    if (!m.model.trim()) {
      setMetaStatus((s) => ({ ...s, [m.id]: { tone: 'warn', text: '先填写模型 ID' } }))
      return
    }
    setMetaStatus((s) => ({ ...s, [m.id]: { tone: 'muted' as const, text: '检测中…' } }))
    const meta = await detectModelMeta(p, m.model)
    patchModel(p.id, m.id, {
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens,
      supportsReasoning: meta.supportsReasoning,
    })
    const status = describeMetaDetection(meta)
    setMetaStatus((s) => ({ ...s, [m.id]: status }))
  }

  const patchModel = (providerId: string, modelId: string, patch: Partial<ModelSetting>) => {
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, ...patch } : m)) }
          : p,
      ),
    }))
  }

  const addModel = (providerId: string) => {
    const modelId = uid()
    setSettings((s) => ({
      ...s,
      providers: s.providers.map((p) =>
        p.id === providerId
          ? { ...p, models: [...p.models, { id: modelId, model: '', reasoningEffort: 'default' }] }
          : p,
      ),
      activeModelId: s.activeModelId || modelId,
    }))
  }

  const removeProvider = (providerId: string) => {
    // The provider's keychain entry goes with the provider; plain (preview)
    // keys simply disappear with the settings row.
    void deleteKey(providerSecretKey(providerId))
    forgetOwner(providerId)
    setSettings((s) => {
      const providers = s.providers.filter((p) => p.id !== providerId)
      const remaining = providers.flatMap((p) => p.models)
      return {
        ...s,
        providers,
        activeModelId: remaining.some((m) => m.id === s.activeModelId)
          ? s.activeModelId
          : (remaining[0]?.id ?? ''),
        utilityModelId: remaining.some((m) => m.id === s.utilityModelId)
          ? s.utilityModelId
          : '',
      }
    })
  }

  const removeModel = (providerId: string, modelId: string) => {
    setSettings((s) => {
      const providers = s.providers.map((p) =>
        p.id === providerId ? { ...p, models: p.models.filter((m) => m.id !== modelId) } : p,
      )
      const remaining = providers.flatMap((p) => p.models)
      return {
        ...s,
        providers,
        activeModelId:
          s.activeModelId === modelId ? (remaining[0]?.id ?? '') : s.activeModelId,
        utilityModelId:
          s.utilityModelId === modelId || !remaining.some((m) => m.id === s.utilityModelId)
            ? ''
            : s.utilityModelId,
      }
    })
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <LogoMark size={36} />
          </div>
          <div className="brand-text">
            <div className="brand-name">BeSides</div>
            <div className="brand-sub">personal assistant</div>
          </div>
        </div>

        <button className="new-chat" onClick={newConversation}>
          <Icon name="plus" size={17} />
          <span>新对话</span>
        </button>

        <nav className="nav" aria-label="主导航">
          {NAV_MAIN.map((item) => (
            <button
              key={item.id}
              className={`nav-item${page === item.id ? ' active' : ''}`}
              title={item.label}
              aria-current={page === item.id ? 'page' : undefined}
              onClick={() => setPage(item.id)}
            >
              <Icon name={item.icon} size={17} />
              <span>{item.label}</span>
            </button>
          ))}
          <div className="nav-sep" role="presentation">
            <span className="nav-group-label">配置</span>
          </div>
          {NAV_CONFIG.map((item) => (
            <button
              key={item.id}
              className={`nav-item${page === item.id ? ' active' : ''}`}
              title={item.label}
              aria-current={page === item.id ? 'page' : undefined}
              onClick={() => setPage(item.id)}
            >
              <Icon name={item.icon} size={17} />
              <span>{item.label}</span>
              {item.id === 'mcp' && tools.length > 0 && <em className="nav-count">{tools.length}</em>}
            </button>
          ))}
        </nav>

        <div className="conv-section">
          <div className="conv-head">
            <span>最近对话</span>
            <span>{conversations.length}</span>
          </div>
          <div className="conv-list">
            {conversations.map((c) => (
              <div
                key={c.id}
                className={`conv-item${c.id === activeId ? ' active' : ''}`}
                onClick={() => {
                  setPage('chat')
                  if (c.id !== activeId || loadingConversation) void openConversation(c.id)
                }}
              >
                {runningIds.has(c.id) && (
                  <span className="conv-running" aria-label="正在生成" title="正在生成" />
                )}
                <EditableTitle
                  className="conv-title"
                  title={c.title || ''}
                  onSave={(next) => renameTitle(c.id, next)}
                  actions={
                    <>
                      <button
                        type="button"
                        className="icon-btn conv-del"
                        disabled={runningIds.has(c.id) || compactingIds.has(c.id)}
                        aria-label="归档对话"
                        title={
                          compactingIds.has(c.id)
                            ? '压缩期间不可归档'
                            : runningIds.has(c.id)
                              ? '生成期间不可归档'
                              : '归档'
                        }
                        onClick={(e) => {
                          e.stopPropagation()
                          void archiveConversation(c.id)
                        }}
                      >
                        <Icon name="archive" size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn conv-del"
                        disabled={runningIds.has(c.id)}
                        aria-label="移入回收站"
                        title="移入回收站"
                        onClick={(e) => {
                          e.stopPropagation()
                          void trashConversation(c.id)
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </>
                  }
                />
              </div>
            ))}
            {conversations.length === 0 && <div className="conv-empty">还没有对话</div>}
          </div>
          <div className="conv-links">
            <button
              onClick={() => {
                setPage('history')
                setHistoryTab('archived')
              }}
            >
              已归档 {archivedConversations.length}
            </button>
            <button
              onClick={() => {
                setPage('history')
                setHistoryTab('trash')
              }}
            >
              回收站 {trashedConversations.length}
            </button>
          </div>
        </div>

        <div className="sidebar-foot">
          <button className="theme-toggle" onClick={cycleTheme} title={`主题：${themeLabel}`}>
            <Icon name={themeIcon} size={16} />
            <span>{themeLabel}</span>
          </button>
          <span className="version">{appVersion ? `v${appVersion}` : 'dev'}</span>
        </div>
      </aside>

      <main className="main">
        {(error || notice) && (
          <div className={`banner ${error ? 'danger' : 'ok'}`}>
            <span>{error || notice}</span>
            <button
              className="icon-btn"
              aria-label="关闭"
              onClick={() => {
                setError('')
                setNotice('')
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        )}

        {page === 'chat' && (
          <ChatPage
            title={title}
            titleKey={activeId ?? ''}
            canRename={Boolean(activeId)}
            onRename={(next) => renameTitle(activeId ?? '', next)}
            messages={messages}
            settings={settings}
            setSettings={setSettings}
            activeBase={activeBase}
            setActiveBase={setActiveBase}
            bases={bases}
            refreshAll={refreshAll}
            mapOpen={mapOpen}
            setMapOpen={setMapOpen}
            toolErrorCount={toolErrorCount}
            toolCount={toolCount}
            toolNames={toolNames}
            onOpenMcp={() => setPage('mcp')}
            messagesRef={messagesRef}
            onMessagesScroll={onMessagesScroll}
            input={input}
            setInput={setInput}
            inputRef={inputRef}
            focusMessageId={focusMessageId}
            copiedId={copiedId}
            following={following}
            copyMessage={copyMessage}
            regenerate={regenerate}
            editAndRerun={editAndRerun}
            branchFrom={branchFrom}
            scrollToBottom={scrollToBottom}
            dragging={dragging}
            setDragging={setDragging}
            addImages={addImages}
            pendingImages={pendingImages}
            setPendingImages={setPendingImages}
            fileInputRef={fileInputRef}
            busy={busy}
            send={send}
            interrupt={interrupt}
            queued={activeId ? queuedItems(outbox, activeId) : []}
            onRemoveQueued={removeQueuedItem}
            onEditQueued={editQueuedItem}
            stop={stop}
            loadingConversation={loadingConversation}
            activeModel={activeModel}
            activeProvider={activeProvider}
            contextLabel={contextLabel}
            genLabel={genLabel}
            onCompact={() => void compactActive()}
            canCompact={messages.length > 0 && !busy && !compacting && !loadingConversation}
            compacting={compacting}
            suggestions={displayStarters(starterState, settings.enableStarterSuggestions)}
            onSuggestionClick={pickStarter}
          />
        )}

        {page === 'settings' && (
          <SettingsPage
            settings={settings}
            setSettings={setSettings}
            testing={testing}
            testResult={testResult}
            testConnection={testConnection}
            metaStatus={metaStatus}
            modelOptions={modelOptions}
            modelFetchStatus={modelFetchStatus}
            embeddingHealth={visibleEmbeddingHealth}
            embeddingConfigured={embeddingConfigured}
            embeddingStatus={embeddingStatus}
            embeddingModels={embeddingModels}
            embeddingFetchStatus={embeddingFetchStatus}
            fetchEmbeddingModels={fetchEmbeddingModels}
            testEmbedding={testEmbedding}
            applyEmbeddingProvider={applyEmbeddingProvider}
            patchProvider={patchProvider}
            patchModel={patchModel}
            addModel={addModel}
            removeModel={removeModel}
            removeProvider={removeProvider}
            fetchModels={fetchModels}
            detectModel={detectModel}
            appVersion={appVersion}
            updateCheck={updateCheck}
            checkingUpdate={checkingUpdate}
            onCheckUpdate={() => void checkUpdate()}
          />
        )}

        {page === 'history' && (
          <HistoryPage
            historyTab={historyTab}
            setHistoryTab={setHistoryTab}
            archivedConversations={archivedConversations}
            trashedConversations={trashedConversations}
            archivedMemories={archivedMemories}
            historyInputRef={historyInputRef}
            historyQuery={historyQuery}
            setHistoryQuery={setHistoryQuery}
            historySearching={historySearching}
            historyHits={historyHits}
            indexStats={indexStats}
            indexing={indexing}
            embeddingIssue={embeddingIssue}
            runIndexing={runIndexing}
            jumpToHit={jumpToHit}
            historyRows={historyRows}
            allHistorySelected={allHistorySelected}
            historySelection={historySelection}
            toggleHistoryRow={toggleHistoryRow}
            toggleAllHistory={toggleAllHistory}
            historyConfirm={historyConfirm}
            confirmThen={confirmThen}
            applyHistoryAction={applyHistoryAction}
            reloadConversations={reloadConversations}
            refreshAll={refreshAll}
            setNotice={setNotice}
          />
        )}

        {page === 'mcp' && (
          <McpPage
            tools={tools}
            toolErrors={toolErrors}
            servers={servers}
            settings={settings}
            refreshAll={refreshAll}
            setNotice={setNotice}
          />
        )}

        {page === 'kb' && (
          <KbPage
            bases={bases}
            setBases={setBases}
            activeBase={activeBase}
            setActiveBase={setActiveBase}
            selectedBase={selectedBase}
            setSelectedBase={setSelectedBase}
            newBaseName={newBaseName}
            setNewBaseName={setNewBaseName}
            newBaseModel={newBaseModel}
            setNewBaseModel={setNewBaseModel}
            kbSearch={kbSearch}
            setKbSearch={setKbSearch}
            kbHits={kbHits}
            kbSearchMode={kbSearchMode}
            embeddingIssue={embeddingIssue}
            importing={importing}
            importName={importName}
            importStage={importStage}
            importElapsed={importElapsed}
            reembeddingBase={reembeddingBase}
            reembedStage={reembedStage}
            reembedCancellable={reembedCancellable}
            reembedBase={reembedBase}
            cancelReembed={cancelReembed}
            pendingName={pendingName}
            setPendingFile={setPendingFile}
            pendingPath={pendingPath}
            setPendingPath={setPendingPath}
            pickFile={pickFile}
            addDocument={addDocument}
            cancelImport={cancelImport}
            runKbSearch={runKbSearch}
            onBaseCreated={(id) => {
              pendingBaseRef.current = id
            }}
            onBindToChat={(id, name) => {
              setActiveBase(id)
              setPage('chat')
              setNotice(`已将「${name}」绑定到当前对话`)
            }}
            refreshAll={refreshAll}
            setError={setError}
            setNotice={setNotice}
            settings={settings}
          />
        )}

        {page === 'memory' && (
          <MemoryPage
            activeMemories={activeMemories}
            archivedMemories={archivedMemories}
            candidateMemories={candidateMemories}
            uncertainMemories={uncertainMemories}
            supersededMemories={supersededMemories}
            refreshAll={refreshAll}
            memoryRefreshRevision={memoryRefreshRevision}
            setNotice={setNotice}
            recalledIds={recalledIds}
            recallQuery={headerRecallQuery}
            onOpenArchive={() => {
              setPage('history')
              setHistoryTab('memory')
            }}
            narrate={async (timeline) => {
              const selection = findModelSelection(
                settings,
                settings.utilityModelId || settings.activeModelId,
              )
              if (!selection?.provider || !selection.model.model) {
                throw new Error('请先在设置中配置模型')
              }
              return generateRecallNarrative(
                timeline,
                hydrateProvider(selection.provider),
                selection.model.model,
              )
            }}
          />
        )}
      </main>
    </div>
  )
}
