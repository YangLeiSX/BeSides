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
import { api, resultText } from '../core/ipc'
import { inferModelMeta } from '../core/model-meta'
import type { Settings } from '../core/settings'
import { textOf, type Message } from '../core/types'

/** Load `.env` and install the env provider + embedding config into settings. */
export async function bootstrapEnvSettings(
  setSettings: Dispatch<SetStateAction<Settings>>,
  setError: (text: string) => void,
): Promise<void> {
  try {
    const envPath = import.meta.env.VITE_BESIDES_ENV_PATH ?? 'D:\\Sides\\.env'
    const env = await api.loadEnv(envPath)
    const baseUrl = (env.LLM_BASE_URL ?? '').trim()
    const model = (env.LLM_MODEL_ID ?? '').trim()
    if (!baseUrl || !model) throw new Error('.env 缺少 LLM_BASE_URL 或 LLM_MODEL_ID')
    const meta = inferModelMeta(model, 'openai-chat')
    setSettings((s) => ({
      ...s,
      providers: [
        {
          id: 'env-llm',
          name: `Env · ${model}`,
          protocol: 'openai-chat',
          baseUrl,
          apiKey: (env.LLM_API_KEY ?? '').trim(),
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
        apiKey: env.EMBED_API_KEY?.trim() || s.embedding.apiKey,
        model: env.EMBED_MODEL_ID?.trim() || s.embedding.model,
      },
      mineruBaseUrl: env.MINERU_BASE_URL?.trim() || s.mineruBaseUrl,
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

/** KB probe: real embeddings -> SQLite add -> native MinerU -> cosine search -> cleanup. */
export async function runKbProbe(
  embedding: Settings['embedding'],
  mineruBaseUrl: string,
): Promise<void> {
  const lines: string[] = []
  let baseId = 0
  try {
    for (const old of await api.listBases()) {
      if (old.name === 'selftest-kb') await api.deleteBase(old.id).catch(() => undefined)
    }
    baseId = await api.createBase('selftest-kb', embedding.model)
    lines.push(`createBase=${baseId}`)
    const texts = [
      'BeSides 使用 Tauri v2 和 React 构建桌面应用。',
      '知识库使用 bge-m3 远程嵌入模型。',
      'MinerU 负责解析 PDF 与扫描件。',
    ]
    const vectors = await embedTexts(texts, embedding)
    lines.push(`vectors=${vectors.length}x${vectors[0]?.length ?? 0}`)
    const count = await api.addDocument(baseId, 'selftest.txt', texts, vectors, embedding.model)
    lines.push(`addDocument=${count}`)
    const listedFiles = await api.listFiles(baseId)
    lines.push(`files=${JSON.stringify(listedFiles)}`)
    const base = (await api.listBases()).find((b) => b.id === baseId)
    lines.push(`stats=${base?.fileCount ?? '?'}f/${base?.chunkCount ?? '?'}c`)

    const pdf =
      'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA1MyA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDMwIDEyMCBUZCAoSGVsbG8gQmVTaWRlcyBQREYgdGVzdCkgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzNDQgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MTQKJSVFT0YK'
    const pdfPath = await api.writeUploadFileBase64('selftest.pdf', pdf)
    const mineruText = await api.mineruConvert(pdfPath, mineruBaseUrl, 2, '', true)
    lines.push(`mineru=${JSON.stringify(mineruText.slice(0, 60))}`)
    const query = (await embedTexts(['嵌入模型是什么'], embedding))[0] ?? []
    const hits = await api.searchBase(baseId, query, 2, embedding.model)
    lines.push(
      `hits=${JSON.stringify(
        hits.map((h) => ({
          file: h.filename,
          score: Number(h.score.toFixed(3)),
          text: h.text.slice(0, 18),
        })),
      )}`,
    )
  } catch (e) {
    lines.push(`exception=${String(e)}`)
  } finally {
    if (baseId) {
      try {
        await api.deleteBase(baseId)
        lines.push('cleaned up')
      } catch (e) {
        lines.push(`cleanup failed=${String(e)}`)
      }
    }
  }
  await api.writeDebugLog('selftest-kb.log', lines.join('\n'))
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
    await api.saveConversation(id, '自测历史检索', JSON.stringify(convo))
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

    // Real memory write path: add -> duplicate -> versioned archive -> delete.
    const content = `自测记忆 ${Date.now()}`
    const [addedMemory] = await api.applyMemories([
      { action: 'add', type: 'workflow', content, source: 'tool', scope: 'global' },
    ])
    lines.push(`memoryAdd=${addedMemory?.status ?? 'missing'}`)
    if (addedMemory?.id) {
      const [duplicate] = await api.applyMemories([
        { action: 'add', type: 'workflow', content: `${content}。`, source: 'extracted' },
      ])
      lines.push(`memoryDuplicate=${duplicate?.status ?? 'missing'}`)
      const [archived] = await api.applyMemories([
        {
          action: 'archive',
          id: addedMemory.id,
          source: 'tool',
          expectedUpdatedAt: Number(addedMemory.entry?.updatedAt ?? 0),
        },
      ])
      lines.push(`memoryArchive=${archived?.status ?? 'missing'}`)
      await api.deleteMemory(addedMemory.id)
    }
  } catch (e) {
    lines.push(`exception=${String(e)}`)
  }
  await api.writeDebugLog('selftest-history.log', lines.join('\n'))
}

/** MCP probe: register both MinerU servers, list tools, upload one file. */
export async function runMcpProbe(mineruBaseUrl: string): Promise<void> {
  const lines: string[] = []
  const base = mineruBaseUrl.replace(/\/+$/, '')
  try {
    await api.saveServer({
      id: 'selftest-gradio',
      name: 'selftest gradio',
      enabled: true,
      transport: { type: 'http', url: `${base}/gradio_api/mcp/`, headers: {} },
    })
    const dir = await api.uploadDir()
    await api.saveServer({
      id: 'selftest-upload',
      name: 'selftest upload',
      enabled: true,
      transport: {
        type: 'stdio',
        command: 'uvx',
        args: ['--from', 'gradio[mcp]', 'gradio', 'upload-mcp', `${base}/`, dir],
        env: {},
      },
    })
    const listed = (await api.listTools()).tools
    lines.push(`tools=${JSON.stringify(listed.map((t) => t.name))}`)
    const uploadTool = listed.find((t) => t.remoteName === 'upload_file_to_gradio')
    if (uploadTool) {
      const path = await api.writeUploadFileBase64('selftest.txt', btoa('hello mineru'))
      const uploaded = await api.callTool(uploadTool.serverId, uploadTool.remoteName, { file: path })
      lines.push(`upload=${resultText(uploaded).slice(0, 120)}`)
    } else {
      lines.push('upload tool missing')
    }
  } catch (e) {
    lines.push(`exception=${String(e)}`)
  } finally {
    await api.removeServer('selftest-upload').catch(() => undefined)
    await api.removeServer('selftest-gradio').catch(() => undefined)
  }
  await api.writeDebugLog('selftest-mcp.log', lines.join('\n'))
}
