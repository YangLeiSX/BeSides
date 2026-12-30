/**
 * Dev-only end-to-end probes, gated by `VITE_BESIDES_SELFTEST=1`.
 *
 * The product UI deliberately has no `.env` import; the self-test still needs
 * a real endpoint. This module is only ever reached through a dynamic import
 * inside that flag, so it is excluded from every normal build by construction
 * (a separate async chunk that is never loaded), not by tree-shaking luck.
 * Logs land in `%APPDATA%/com.local.besides/selftest*.log`.
 */
import type { Dispatch, SetStateAction } from 'react'
import { chunkText, embedTexts } from '../core/kb'
import { runHistoryTool } from '../core/history-tools'
import { api } from '../core/ipc'
import { inferModelMeta } from '../core/model-meta'
import {
  EMBEDDING_OWNER,
  embeddingSecretKey,
  KEYCHAIN_SENTINEL,
  providerSecretKey,
  storeKey,
} from '../core/secrets'
import type { Settings } from '../core/settings'
import { textOf, type Message } from '../core/types'

/** Load `.env` and install the env provider + embedding config into settings. */
export async function bootstrapEnvSettings(
  setSettings: Dispatch<SetStateAction<Settings>>,
  setError: (text: string) => void,
): Promise<void> {
  try {
    const envPath = import.meta.env.VITE_BESIDES_ENV_PATH ?? '.env'
    const env = await api.loadEnv(envPath)
    const baseUrl = (env.LLM_BASE_URL ?? '').trim()
    const model = (env.LLM_MODEL_ID ?? '').trim()
    if (!baseUrl || !model) throw new Error('.env 缺少 LLM_BASE_URL 或 LLM_MODEL_ID')
    const meta = inferModelMeta(model, 'openai-chat')
    const llmKey = (env.LLM_API_KEY ?? '').trim()
    const embedKey = (env.EMBED_API_KEY ?? '').trim()
    // Store credentials in the OS keychain BEFORE touching settings: putting
    // plaintext keys into settings even briefly lets App's persistence effect
    // write them to localStorage before the async migration runs.
    if (llmKey) {
      const stored = await storeKey(providerSecretKey('env-llm'), 'env-llm', llmKey)
      if (!stored) throw new Error('系统凭据存储不可用，自测 Key 未保存')
    }
    if (embedKey) {
      const stored = await storeKey(embeddingSecretKey(), EMBEDDING_OWNER, embedKey)
      if (!stored) throw new Error('系统凭据存储不可用，自测嵌入 Key 未保存')
    }
    setSettings((s) => ({
      ...s,
      providers: [
        {
          id: 'env-llm',
          name: `Env · ${model}`,
          protocol: 'openai-chat',
          baseUrl,
          // Sentinel only: the real key is hydrated from the keychain cache.
          apiKey: llmKey ? KEYCHAIN_SENTINEL : '',
          models: [
            {
              id: 'env-model',
              model,
              contextWindow: meta.contextWindow,
              maxOutputTokens: meta.maxOutputTokens,
              supportsReasoning: meta.supportsReasoning,
              reasoningEffort: 'default',
            },
          ],
        },
        ...s.providers.filter((p) => p.id !== 'env-llm'),
      ],
      activeModelId: 'env-model',
      embedding: {
        baseUrl: env.EMBED_BASE_URL?.trim() || s.embedding.baseUrl,
        apiKey: embedKey ? KEYCHAIN_SENTINEL : s.embedding.apiKey,
        model: env.EMBED_MODEL_ID?.trim() || s.embedding.model,
      },
    }))
  } catch (e) {
    setError(`自测读取 .env 失败：${String(e)}`)
  }
}

/** Report what the real send() path produced after the self-test turn. */
export async function logSendResult(deps: {
  messages: Message[]
  activeId: string
  activeModelId: string
  error: string
}): Promise<void> {
  const { messages, activeId, activeModelId, error } = deps
  const last = messages[messages.length - 1]
  const conversationsNow = await api.listConversations().catch(() => [])
  const stored = conversationsNow.find((c) => c.id === activeId)
  const reasoningChars = last.parts.reduce(
    (n, p) => n + (p.type === 'reasoning' ? p.text.length : 0),
    0,
  )
  await api.writeDebugLog(
    'selftest.log',
    [
      `model=${activeModelId}`,
      `messages=${messages.length}`,
      `lastRole=${last.role}`,
      `lastText=${JSON.stringify(textOf(last).slice(0, 80))}`,
      `reasoningChars=${reasoningChars}`,
      `savedConversation=${stored ? 'yes' : 'no'}`,
      `error=${error || 'none'}`,
    ].join('\n'),
  )
  window.setTimeout(async () => {
    const latest = await api.listConversations().catch(() => [])
    const current = latest.find((c) => c.id === activeId)
    await api.writeDebugLog('selftest-title.log', `title=${current?.title ?? 'missing'}`)
  }, 8000)
}

/** History probe: keyword + semantic search, archive, trash, restore, purge, memory ops. */
export async function runHistoryProbe(embedding: Settings['embedding']): Promise<void> {
  const lines: string[] = []
  const id = `selftest-history-${Date.now()}`
  try {
    // Remove leftovers from an interrupted self-test run.
    for (const view of ['active', 'archived', 'trash'] as const) {
      for (const conv of await api.listConversations(view)) {
        if (conv.title === '自测历史检索' || conv.id.startsWith('selftest-history-')) {
          await api.purgeConversations([conv.id]).catch(() => undefined)
        }
      }
    }
    const convo = [
      {
        id: 'hu1',
        role: 'user',
        parts: [{ type: 'text', text: '自测历史标记：导航栏宽度是 268px。' }],
        createdAt: Date.now(),
      },
      {
        id: 'ha1',
        role: 'assistant',
        parts: [{ type: 'text', text: '收到，这个标记只用于历史检索自测。' }],
        createdAt: Date.now(),
      },
    ]
    await api.saveConversation(id, '自测历史检索', JSON.stringify(convo), true)
    const activeRows = await api.listConversations('active')
    lines.push(`saved=${activeRows.find((c) => c.id === id)?.messageCount ?? 'missing'}`)

    const keyword = await api.searchHistoryFts('自测历史标记', 20)
    lines.push(`keyword=${keyword.filter((h) => h.convId === id).length}`)

    const model = embedding.model
    const pending = (await api.historyIndexPending(model, 50)).filter((p) => p.convId === id)
    lines.push(`pending=${pending.length}`)
    try {
      for (const msg of pending) {
        const chunks = chunkText(msg.text)
        const vectors = await embedTexts(chunks, embedding)
        await api.historyPutEmbeddings(id, msg.msgId, model, msg.hash, chunks, vectors)
      }
      const [queryVector] = await embedTexts(['侧边栏有多宽'], embedding)
      const semantic = await api.searchHistoryVectors(model, queryVector, 20)
      lines.push(`semantic=${semantic.filter((h) => h.convId === id).length}`)
      const stats = await api.historyIndexStats(model)
      lines.push(`stats=${stats.indexed}/${stats.messages}`)
    } catch (e) {
      lines.push(`semanticError=${String(e)}`)
    }

    // Same code path the chat tool uses.
    const toolSearch = JSON.parse(
      await runHistoryTool('search_conversations', { query: '自测历史标记' }, { embedding }),
    ) as { count?: number; results?: Array<{ conversationId?: string }> }
    lines.push(
      `toolSearch=${toolSearch.count ?? 0} hit=${toolSearch.results?.[0]?.conversationId === id}`,
    )
    const toolRead = JSON.parse(
      await runHistoryTool('read_conversation', { conversationId: id }, { embedding }),
    ) as { messages?: unknown[] }
    lines.push(`toolRead=${toolRead.messages?.length ?? 0}`)

    await api.setConversationState([id], 'archive')
    const inActive = (await api.listConversations('active')).some((c) => c.id === id)
    const inArchive = (await api.listConversations('archived')).some((c) => c.id === id)
    lines.push(`archive active=${inActive} archived=${inArchive}`)

    await api.setConversationState([id], 'trash')
    const inTrash = (await api.listConversations('trash')).some((c) => c.id === id)
    const trashHits = await api.searchHistoryFts('自测历史标记', 20)
    lines.push(
      `trash listed=${inTrash} searchable=${trashHits.some((h) => h.convId === id)}`,
    )

    await api.setConversationState([id], 'restore')
    const restored = (await api.listConversations('active')).some((c) => c.id === id)
    lines.push(`restored=${restored}`)

    await api.purgeConversations([id])
    const gone = !(await api.listConversations('active')).some((c) => c.id === id)
    lines.push(`purged=${gone}`)

    // Real memory ledger write path: remember -> duplicate -> archive -> purge.
    const content = `自测记忆 ${Date.now()}`
    const addedMemory = await api.memoryLedgerFeedback({
      kind: 'remember',
      content,
      evidence_ids: [],
    })
    lines.push(`memoryAdd=${addedMemory.status}`)
    try {
      await api.memoryLedgerFeedback({ kind: 'remember', content, evidence_ids: [] })
      lines.push('memoryDuplicate=missing')
    } catch (e) {
      lines.push(`memoryDuplicate=${String(e).includes('duplicate') ? 'duplicate' : String(e)}`)
    }
    const archived = await api.memoryLedgerArchive(addedMemory.memory_id, 'selftest')
    lines.push(`memoryArchive=${archived.status}`)
    await api.memoryLedgerPurge(addedMemory.memory_id, 'selftest')
  } catch (e) {
    lines.push(`exception=${String(e)}`)
  }
  await api.writeDebugLog('selftest-history.log', lines.join('\n'))
}
