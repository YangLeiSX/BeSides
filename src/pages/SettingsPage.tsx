import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { clampImageTurns, IMAGE_KEEP_MAX, IMAGE_KEEP_MIN } from '../core/images'
import { embeddingFingerprint, type EmbeddingHealth, type EmbeddingStatusText } from '../core/embedding-health'
import { inferModelMeta } from '../core/model-meta'
import type { ProviderConfig } from '../core/providers'
import { uid, type ModelSetting, type ProviderSetting, type Settings } from '../core/settings'
import {
  deleteStoredKey,
  EMBEDDING_OWNER,
  embeddingSecretKey,
  forgetOwner,
  KEYCHAIN_SENTINEL,
  providerSecretKey,
  storeKey,
} from '../core/secrets'
import type { ReasoningEffort } from '../core/types'
import { IN_TAURI } from '../core/env'
import { approximateCity, systemTimeZone } from '../core/time-context'
import { RELEASES_PAGE, type UpdateCheck } from '../core/update'
import { Field, Section } from '../ui/Form'
import { Icon } from '../ui/Icon'

function urlOrigin(raw: string): string {
  try {
    return new URL(raw.trim()).origin
  } catch {
    return ''
  }
}

/** Plain anchor in the browser preview, system browser via opener in Tauri. */
function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        if (!IN_TAURI) return
        event.preventDefault()
        void import('@tauri-apps/plugin-opener')
          .then((mod) => mod.openUrl(href))
          .catch(() => window.open(href, '_blank', 'noreferrer'))
      }}
    >
      {children}
    </a>
  )
}

export function SettingsPage({
  settings,
  setSettings,
  testing,
  testResult,
  testConnection,
  metaStatus,
  modelOptions,
  modelFetchStatus,
  embeddingHealth,
  embeddingConfigured,
  embeddingStatus,
  embeddingModels,
  embeddingFetchStatus,
  fetchEmbeddingModels,
  testEmbedding,
  applyEmbeddingProvider,
  patchProvider,
  patchModel,
  addModel,
  removeModel,
  removeProvider,
  fetchModels,
  detectModel,
  appVersion,
  updateCheck,
  checkingUpdate,
  onCheckUpdate,
}: {
  settings: Settings
  setSettings: Dispatch<SetStateAction<Settings>>
  testing: boolean
  testResult: string
  testConnection: () => Promise<void>
  metaStatus: Record<string, { tone: 'ok' | 'warn' | 'danger' | 'muted'; text: string }>
  modelOptions: Record<string, string[]>
  modelFetchStatus: Record<string, string>
  embeddingHealth: EmbeddingHealth
  embeddingConfigured: boolean
  embeddingStatus: EmbeddingStatusText
  embeddingModels: string[]
  embeddingFetchStatus: string
  fetchEmbeddingModels: (raw?: Settings['embedding']) => Promise<void>
  testEmbedding: (raw?: Settings['embedding']) => Promise<void>
  applyEmbeddingProvider: (providerId: string) => Promise<void>
  patchProvider: (id: string, patch: Partial<ProviderSetting>) => void
  patchModel: (providerId: string, modelId: string, patch: Partial<ModelSetting>) => void
  addModel: (providerId: string) => void
  removeModel: (providerId: string, modelId: string) => void
  removeProvider: (providerId: string) => void
  fetchModels: (p: ProviderSetting) => Promise<void>
  detectModel: (p: ProviderSetting, m: ModelSetting) => Promise<void>
  appVersion: string
  updateCheck: UpdateCheck | null
  checkingUpdate: boolean
  onCheckUpdate: () => void
}) {
  // Keys are never written to localStorage: the input is a one-shot draft that
  // commits to the OS credential store on blur; settings keep only the sentinel.
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({})
  const keyDraftsRef = useRef<Record<string, string>>({})
  const setDraft = (owner: string, value: string) => {
    const next = { ...keyDraftsRef.current, [owner]: value }
    keyDraftsRef.current = next
    setKeyDrafts(next)
  }
  /** Remove a draft; with `onlyIfValue`, keep a newer draft typed meanwhile. */
  const deleteDraft = (owner: string, onlyIfValue?: string) => {
    const current = keyDraftsRef.current
    if (!(owner in current)) return
    const trimmed = (current[owner] ?? '').trim()
    if (onlyIfValue !== undefined && trimmed && trimmed !== onlyIfValue) return
    const next = { ...current }
    delete next[owner]
    keyDraftsRef.current = next
    setKeyDrafts(next)
  }
  const [keyStatus, setKeyStatus] = useState<Record<string, string>>({})
  type KeyCommit =
    | { kind: 'unchanged' }
    | { kind: 'stored'; value: string }
    | { kind: 'cleared' }
    | { kind: 'failed' }
  /** Per-owner serial key operations (write, clear, delete) in submission order. */
  const pendingCommits = useRef(new Map<string, Promise<KeyCommit>>())
  /** Origin of the Base URL field when it gained focus (before any edit). */
  const focusOrigins = useRef<Record<string, string>>({})
  const [embeddingProviderChoice, setEmbeddingProviderChoice] = useState('')

  // One fresh check per visit to this page: the status is also updated by real
  // embedding calls, but an unused install would otherwise show "unknown".
  const autoProbed = useRef(false)
  useEffect(() => {
    if (autoProbed.current) return
    autoProbed.current = true
    if (!embeddingConfigured) return
    const fingerprint = embeddingFingerprint(settings.embedding)
    const fresh =
      embeddingHealth.fingerprint === fingerprint &&
      (embeddingHealth.kind === 'ok' || embeddingHealth.kind === 'error') &&
      embeddingHealth.at !== undefined &&
      Date.now() - embeddingHealth.at < 60_000
    if (!fresh) void testEmbedding()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const enqueueKeyJob = (owner: string, work: () => Promise<KeyCommit>): Promise<KeyCommit> => {
    const previous =
      pendingCommits.current.get(owner) ?? Promise.resolve<KeyCommit>({ kind: 'unchanged' })
    const job = previous
      .catch((): KeyCommit => ({ kind: 'unchanged' }))
      .then(work)
    pendingCommits.current.set(owner, job)
    void job.finally(() => {
      if (pendingCommits.current.get(owner) === job) pendingCommits.current.delete(owner)
    })
    return job
  }

  const commitKeyDraft = (
    owner: string,
    secretKey: string,
    markSentinel: () => void,
    applyEmpty: () => void,
  ): Promise<KeyCommit> => {
    const draft = keyDraftsRef.current[owner]
    if (draft === undefined) {
      return (
        pendingCommits.current.get(owner) ?? Promise.resolve<KeyCommit>({ kind: 'unchanged' })
      )
    }
    const value = draft.trim()
    // Chain per owner instead of sharing one in-flight promise: if the user
    // pastes key B while key A is still being written, B must be written after
    // A and must not be wiped by A's completion handler.
    return enqueueKeyJob(owner, async () => {
      if (!value) {
        // Explicitly clearing the input removes the stored key. Leaving an
        // old key hidden behind an empty field caused it to be sent to a new
        // endpoint after changing Base URL.
        await deleteStoredKey(owner, secretKey)
        forgetOwner(owner)
        setKeyStatus((s) => ({ ...s, [owner]: '已清除该 Key' }))
        if ((keyDraftsRef.current[owner] ?? '').trim() === '') deleteDraft(owner)
        applyEmpty()
        return { kind: 'cleared' }
      }
      const stored = await storeKey(secretKey, owner, value)
      if (!stored) {
        setKeyStatus((s) => ({ ...s, [owner]: '无法访问系统凭据存储，Key 未保存' }))
        return { kind: 'failed' }
      }
      setKeyStatus((s) => ({ ...s, [owner]: '已存入系统凭据管理器' }))
      // Keep a newer draft that arrived while this write was in flight.
      deleteDraft(owner, value)
      // Hydration and the boot cache only follow rows marked with the sentinel,
      // so every successful store must mark the row. Doing it unconditionally
      // also covers a write queued behind a clear that emptied the row.
      markSentinel()
      return { kind: 'stored', value }
    })
  }

  /** Commit a freshly typed embedding key before a network action sees it. */
  const withEmbeddingDraft = async (): Promise<Settings['embedding']> => {
    const result = await commitKeyDraft(
      EMBEDDING_OWNER,
      embeddingSecretKey(),
      () =>
        setSettings((s) => ({
          ...s,
          embedding: { ...s.embedding, apiKey: KEYCHAIN_SENTINEL },
        })),
      () =>
        setSettings((s) => ({
          ...s,
          embedding: { ...s.embedding, apiKey: '' },
        })),
    )
    if (result.kind === 'stored') return { ...settings.embedding, apiKey: result.value }
    if (result.kind === 'cleared') return { ...settings.embedding, apiKey: '' }
    return settings.embedding
  }

  const handleBaseUrlBlur = (owner: string, value: string, clearKey: () => void) => {
    const origin = urlOrigin(value)
    if (!origin) return
    // Compare against the origin the field had when it gained focus, not a
    // mount-time snapshot: the Base URL can be replaced programmatically
    // (「从供应商带入…」), and a key copied for that new origin must survive.
    const previous = focusOrigins.current[owner] ?? ''
    delete focusOrigins.current[owner]
    if (previous && previous !== origin) {
      // A key belongs to the endpoint origin it was entered for. Never carry
      // it silently to a different host after the Base URL is edited.
      clearKey()
    }
  }

  const clearKeyForOwner = (
    owner: string,
    secretKey: string,
    resetSettings: () => void,
  ) => {
    deleteDraft(owner)
    // Serialize the deletion behind any in-flight store for this owner, so a
    // slow `secretPut` cannot resurrect the old key after the delete finishes.
    void enqueueKeyJob(owner, async () => {
      await deleteStoredKey(owner, secretKey)
      forgetOwner(owner)
      setKeyStatus((s) => ({
        ...s,
        [owner]: 'Base URL 已更换，原 Key 已清除，请重新填写',
      }))
      resetSettings()
      return { kind: 'cleared' }
    })
  }

  const clearEmbeddingKey = () => {
    clearKeyForOwner(EMBEDDING_OWNER, embeddingSecretKey(), () =>
      setSettings((s) => ({ ...s, embedding: { ...s.embedding, apiKey: '' } })),
    )
  }

  const clearProviderKey = (providerId: string) => {
    clearKeyForOwner(providerId, providerSecretKey(providerId), () =>
      patchProvider(providerId, { apiKey: '' }),
    )
  }
  return (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>设置</h2>
                <p>模型、后台任务与嵌入服务的默认配置</p>
              </div>

              <Section
                title="更新"
                desc="检测 GitHub Releases 上的新版本；下载安装仍需手动完成"
                actions={
                  <button
                    className="btn"
                    disabled={!appVersion || checkingUpdate}
                    onClick={onCheckUpdate}
                  >
                    {checkingUpdate ? '检查中…' : '检查更新'}
                  </button>
                }
              >
                <div className="field-hint">当前版本：{appVersion || '未知'}</div>
                {updateCheck?.status === 'available' && (
                  <div className="field-hint">
                    发现 v{updateCheck.version}
                    {updateCheck.notes ? `：${updateCheck.notes}` : ''} ·{' '}
                    <ExternalLink href={updateCheck.url}>前往下载</ExternalLink>
                  </div>
                )}
                {updateCheck?.status === 'current' && (
                  <div className="field-hint">已是最新版本</div>
                )}
                {updateCheck?.status === 'unknown' && (
                  <div className="field-hint">
                    暂时无法检查更新，可前往{' '}
                    <ExternalLink href={RELEASES_PAGE}>Releases 页面</ExternalLink>{' '}
                    查看
                  </div>
                )}
              </Section>

              <Section
                title="供应商"
                desc="一个供应商可配置多个模型，共用 Base URL 与 Key"
                actions={
                  <>
                    <button
                      className="btn"
                      disabled={testing || !settings.activeModelId}
                      onClick={() => void testConnection()}
                    >
                      {testing ? '测试中…' : '测试当前模型'}
                    </button>
                    <button
                      className="btn"
                      onClick={() => {
                        const providerId = uid()
                        const modelId = uid()
                        setSettings((s) => ({
                          ...s,
                          providers: [
                            ...s.providers,
                            {
                              id: providerId,
                              name: '新供应商',
                              protocol: 'openai-chat',
                              baseUrl: '',
                              apiKey: '',
                              models: [{ id: modelId, model: '', reasoningEffort: 'default' }],
                            },
                          ],
                          activeModelId: s.activeModelId || modelId,
                        }))
                      }}
                    >
                      <Icon name="plus" size={15} /> 添加
                    </button>
                  </>
                }
              >
                {testResult && (
                  <div className={`test-result${/成功/.test(testResult) ? ' ok' : testResult ? ' danger' : ''}`}>
                    {testResult}
                  </div>
                )}
                {settings.providers.length === 0 && (
                  <div className="empty-inline">还没有供应商，点右上角添加，手动填写 Base URL、模型和 Key。</div>
                )}
                {settings.providers.map((p) => (
                  <div className="provider-card" key={p.id}>
                    <div className="provider-head">
                      <span
                        className={`dot${p.models.some((m) => m.id === settings.activeModelId) ? ' on' : ''}`}
                      />
                      <input
                        className="provider-name"
                        aria-label="供应商名称"
                        placeholder="供应商名称"
                        value={p.name}
                        onChange={(e) => patchProvider(p.id, { name: e.target.value })}
                      />
                      <select
                        value={p.protocol}
                        onChange={(e) => patchProvider(p.id, { protocol: e.target.value as ProviderConfig['protocol'] })}
                      >
                        <option value="openai-chat">Chat Completions</option>
                        <option value="openai-responses">Responses</option>
                        <option value="anthropic">Anthropic</option>
                      </select>
                      <button
                        className="btn small"
                        onClick={() =>
                          void (async () => {
                            // Clicking the button blurs the key input first;
                            // await that same write (or the one started here)
                            // so the first fetch cannot send an empty key.
                            const result = await commitKeyDraft(
                              p.id,
                              providerSecretKey(p.id),
                              () => patchProvider(p.id, { apiKey: KEYCHAIN_SENTINEL }),
                              () => patchProvider(p.id, { apiKey: '' }),
                            )
                            const next =
                              result.kind === 'stored'
                                ? { ...p, apiKey: result.value }
                                : result.kind === 'cleared'
                                  ? { ...p, apiKey: '' }
                                  : p
                            await fetchModels(next)
                          })()
                        }
                      >
                        <Icon name="refresh" size={14} /> 拉取模型
                      </button>
                      <button
                        className="icon-btn danger"
                        aria-label="删除供应商"
                        onClick={() => removeProvider(p.id)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    </div>
                    <div className="provider-grid provider-endpoint">
                      <Field label="Base URL">
                        <input
                          value={p.baseUrl}
                          onChange={(e) => patchProvider(p.id, { baseUrl: e.target.value })}
                          onFocus={() => {
                            focusOrigins.current[p.id] = urlOrigin(p.baseUrl)
                          }}
                          onBlur={(e) => handleBaseUrlBlur(p.id, e.target.value, () => clearProviderKey(p.id))}
                        />
                      </Field>
                      <Field label="API Key">
                        <input
                          type="password"
                          value={keyDrafts[p.id] ?? ''}
                          placeholder={
                            p.apiKey === KEYCHAIN_SENTINEL
                              ? '已存入系统凭据管理器，输入新值以更换，清空后失焦可删除'
                              : p.apiKey
                                ? '已保存在设置中，输入新值以移入系统凭据管理器'
                                : 'sk-…'
                          }
                          onChange={(e) => setDraft(p.id, e.target.value)}
                          onBlur={() =>
                            void commitKeyDraft(
                              p.id,
                              providerSecretKey(p.id),
                              () => patchProvider(p.id, { apiKey: KEYCHAIN_SENTINEL }),
                              () => patchProvider(p.id, { apiKey: '' }),
                            )
                          }
                        />
                        {keyStatus[p.id] && <div className="field-hint">{keyStatus[p.id]}</div>}
                      </Field>
                    </div>
                    {modelFetchStatus[p.id] && (
                      <div className="field-hint">{modelFetchStatus[p.id]}</div>
                    )}
                    <div className="model-list">
                      {p.models.map((m) => (
                        <div className="model-row" key={m.id}>
                          <Field label="模型 ID">
                            <input
                              value={m.model}
                              placeholder="例如 Qwen3.8-Flash-Next"
                              list={`models-${p.id}`}
                              onChange={(e) => patchModel(p.id, m.id, { model: e.target.value })}
                              onBlur={() => {
                                if (m.contextWindow || m.maxOutputTokens) return
                                const meta = inferModelMeta(m.model, p.protocol)
                                patchModel(p.id, m.id, {
                                  contextWindow: meta.contextWindow,
                                  maxOutputTokens: meta.maxOutputTokens,
                                  supportsReasoning: meta.supportsReasoning,
                                })
                              }}
                            />
                          </Field>
                          <Field label="上下文">
                            <input
                              type="number"
                              min={0}
                              value={m.contextWindow ?? ''}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  contextWindow: Number(e.target.value) > 0 ? Number(e.target.value) : undefined,
                                })
                              }
                            />
                          </Field>
                          <Field label="最大输出">
                            <input
                              type="number"
                              min={0}
                              value={m.maxOutputTokens ?? ''}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  maxOutputTokens: Number(e.target.value) > 0 ? Number(e.target.value) : undefined,
                                })
                              }
                            />
                          </Field>
                          <Field label="思考强度">
                            <select
                              value={m.reasoningEffort ?? 'default'}
                              onChange={(e) =>
                                patchModel(p.id, m.id, {
                                  reasoningEffort: e.target.value as ReasoningEffort,
                                })
                              }
                            >
                              <option value="default">默认</option>
                              <option value="off">关闭</option>
                              <option value="low">低</option>
                              <option value="medium">中</option>
                              <option value="high">高</option>
                            </select>
                          </Field>
                          <button className="btn small model-detect" onClick={() => void detectModel(p, m)}>
                            <Icon name="spark" size={14} /> 检测
                          </button>
                          <button
                            className="icon-btn danger"
                            aria-label="删除模型"
                            onClick={() => removeModel(p.id, m.id)}
                          >
                            <Icon name="trash" size={15} />
                          </button>
                          {(metaStatus[m.id] || m.supportsReasoning === false) && (
                            <div className={`field-hint model-row-hint ${metaStatus[m.id]?.tone ?? 'warn'}`}>
                              {metaStatus[m.id]?.text ?? '本地模型表未标记该模型支持思考强度，非默认值可能被忽略。'}
                            </div>
                          )}
                        </div>
                      ))}
                      <div className="model-actions">
                        <button className="btn small" onClick={() => addModel(p.id)}>
                          <Icon name="plus" size={14} /> 添加模型
                        </button>
                        <span className="field-hint">同一供应商下的模型共用 Base URL 和 API Key。</span>
                      </div>
                    </div>
                    <datalist id={`models-${p.id}`}>
                      {(modelOptions[p.id] ?? []).map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  </div>
                ))}
              </Section>

              <Section title="后台模型" desc="记忆整理与对话标题使用，可以和聊天模型不同">
                <Field label="模型" hint="留空表示跟随当前聊天模型">
                  <select
                    value={settings.utilityModelId}
                    onChange={(e) => setSettings({ ...settings, utilityModelId: e.target.value })}
                  >
                    <option value="">跟随当前聊天模型</option>
                    {settings.providers.map((p) =>
                      p.models.length > 0 ? (
                        <optgroup key={p.id} label={p.name}>
                          {p.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.model || '未命名模型'}
                            </option>
                          ))}
                        </optgroup>
                      ) : null,
                    )}
                  </select>
                </Field>
                <div className="field-hint">
                  聊天可以用大模型，记忆与标题建议用更小更快的模型；失败不会影响聊天。
                </div>
              </Section>

              <Section title="对话" desc="系统提示词与记忆行为">
                <Field label="系统提示词">
                  <textarea
                    rows={4}
                    value={settings.systemPrompt}
                    onChange={(e) => setSettings({ ...settings, systemPrompt: e.target.value })}
                    placeholder="例如：回答简洁，先给结论。"
                  />
                </Field>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">对话后自动整理长期记忆</div>
                    <div className="field-hint">后台由记忆账本引擎自动完成事件抽取、观点整理与思考线索维护，不占用模型工具。</div>
                  </div>
                  <button
                    className={`switch${settings.enableMemory ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableMemory}
                    onClick={() => setSettings({ ...settings, enableMemory: !settings.enableMemory })}
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">自动确认新抽取的观点</div>
                    <div className="field-hint">
                      后台从事件中提炼的新观点默认直接生效（仍标记为自动抽取）。与已有观点矛盾时新说法优先：旧说法不删除，但置信度降低并带失效日期留在回忆池。关闭后新观点先成为候选。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.autoConfirmExtracted ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.autoConfirmExtracted}
                    disabled={!settings.enableMemory}
                    onClick={() =>
                      setSettings({
                        ...settings,
                        autoConfirmExtracted: !settings.autoConfirmExtracted,
                      })
                    }
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">允许模型检索历史对话</div>
                    <div className="field-hint">
                      提供 search_conversations 与 read_conversation 两个工具；回收站内容不会被读取。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.enableHistoryTool ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableHistoryTool}
                    onClick={() =>
                      setSettings({ ...settings, enableHistoryTool: !settings.enableHistoryTool })
                    }
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">根据最近对话预生成开场白</div>
                    <div className="field-hint">
                      空闲约 60 秒后由 utility
                      模型在后台结合近期对话与长期记忆生成候选，保存在本机；新对话页显示 3 条，点击后填入输入框。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.enableStarterSuggestions ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.enableStarterSuggestions}
                    onClick={() =>
                      setSettings({
                        ...settings,
                        enableStarterSuggestions: !settings.enableStarterSuggestions,
                      })
                    }
                  >
                    <span />
                  </button>
                </div>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">告知模型大致所在地</div>
                    <div className="field-hint">
                      {settings.autoLocation
                        ? `根据系统时区推断：${approximateCity(systemTimeZone()) || '无法识别城市'}。发送给所有供应商，可随时关闭。`
                        : '默认关闭。开启后根据系统时区推断城市（只到城市级别，可能不准），随系统提示发送。'}
                    </div>
                  </div>
                  <button
                    className={`switch${settings.autoLocation ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.autoLocation}
                    onClick={() => setSettings({ ...settings, autoLocation: !settings.autoLocation })}
                  >
                    <span />
                  </button>
                </div>
                <Field
                  label="历史图片携带轮数"
                  hint="仅最近几条带图的用户消息会随请求携带图片，更早的只在本地保留、不重发给模型。"
                >
                  <select
                    value={String(clampImageTurns(settings.historyImageTurns))}
                    onChange={(e) =>
                      setSettings({ ...settings, historyImageTurns: Number(e.target.value) })
                    }
                  >
                    {Array.from(
                      { length: IMAGE_KEEP_MAX - IMAGE_KEEP_MIN + 1 },
                      (_, i) => IMAGE_KEEP_MIN + i,
                    ).map((n) => (
                      <option key={n} value={String(n)}>
                        最近 {n} 条
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="switch-row">
                  <div>
                    <div className="switch-title">上下文自动压缩</div>
                    <div className="field-hint">
                      达到阈值后，用后台模型把较早的对话压成一段摘要，最近几轮保留原文。
                    </div>
                  </div>
                  <button
                    className={`switch${settings.autoCompact ? ' on' : ''}`}
                    role="switch"
                    aria-checked={settings.autoCompact}
                    onClick={() => setSettings({ ...settings, autoCompact: !settings.autoCompact })}
                  >
                    <span />
                  </button>
                </div>
                <Field label="自动压缩阈值" hint="回复结束后检查上下文占用，达到比例就压缩。">
                  <select
                    value={String(settings.compactThreshold)}
                    disabled={!settings.autoCompact}
                    onChange={(e) =>
                      setSettings({ ...settings, compactThreshold: Number(e.target.value) })
                    }
                  >
                    {[0.5, 0.6, 0.7, 0.8].map((n) => (
                      <option key={n} value={String(n)}>
                        {Math.round(n * 100)}%
                      </option>
                    ))}
                  </select>
                </Field>
              </Section>

              <Section
                title="嵌入"
                desc="OpenAI 兼容 /embeddings；历史语义索引与记忆语义召回依赖它"
                actions={
                  <button
                    className="btn"
                    disabled={!embeddingConfigured}
                    onClick={() => void withEmbeddingDraft().then(testEmbedding)}
                  >
                    检测连接
                  </button>
                }
              >
                <div className={`test-result ${embeddingStatus.tone === 'muted' ? '' : embeddingStatus.tone}`}>
                  <strong>{embeddingStatus.text}</strong>
                  {embeddingStatus.impact && <div className="field-hint">{embeddingStatus.impact}</div>}
                </div>
                <div className="provider-grid provider-endpoint">
                  <Field label="Base URL">
                    <input
                      value={settings.embedding.baseUrl}
                      onChange={(e) => {
                        setEmbeddingProviderChoice('')
                        setSettings((s) => ({
                          ...s,
                          embedding: { ...s.embedding, baseUrl: e.target.value },
                        }))
                      }}
                      onFocus={() => {
                        focusOrigins.current[EMBEDDING_OWNER] = urlOrigin(settings.embedding.baseUrl)
                      }}
                      onBlur={(e) => handleBaseUrlBlur(EMBEDDING_OWNER, e.target.value, clearEmbeddingKey)}
                    />
                  </Field>
                  <Field label="模型" hint="历史语义索引与记忆语义召回都使用此模型；更换后会在后台按新模型重建索引。可手填或从下拉里选。">
                    <input
                      value={settings.embedding.model}
                      list="embedding-models"
                      onChange={(e) =>
                        setSettings((s) => ({
                          ...s,
                          embedding: { ...s.embedding, model: e.target.value },
                        }))
                      }
                    />
                  </Field>
                  <Field label="API Key">
                    <input
                      type="password"
                      value={keyDrafts[EMBEDDING_OWNER] ?? ''}
                      placeholder={
                        settings.embedding.apiKey === KEYCHAIN_SENTINEL
                          ? '已存入系统凭据管理器，输入新值以更换，清空后失焦可删除'
                          : settings.embedding.apiKey
                            ? '已保存在设置中，输入新值以移入系统凭据管理器'
                            : '留空表示该嵌入服务不需要 Key'
                      }
                      onChange={(e) => setDraft(EMBEDDING_OWNER, e.target.value)}
                      onBlur={() =>
                        void commitKeyDraft(
                          EMBEDDING_OWNER,
                          embeddingSecretKey(),
                          () =>
                            setSettings((s) => ({
                              ...s,
                              embedding: { ...s.embedding, apiKey: KEYCHAIN_SENTINEL },
                            })),
                          () =>
                            setSettings((s) => ({
                              ...s,
                              embedding: { ...s.embedding, apiKey: '' },
                            })),
                        )
                      }
                    />
                    {keyStatus[EMBEDDING_OWNER] && (
                      <div className="field-hint">{keyStatus[EMBEDDING_OWNER]}</div>
                    )}
                  </Field>
                </div>
                <div className="model-actions">
                  <select
                    value={embeddingProviderChoice}
                    onChange={(e) => {
                      const id = e.target.value
                      setEmbeddingProviderChoice(id)
                      if (id) void applyEmbeddingProvider(id)
                    }}
                  >
                    <option value="">从供应商带入…</option>
                    {settings.providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || '未命名供应商'}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn small"
                    onClick={() => void withEmbeddingDraft().then(fetchEmbeddingModels)}
                  >
                    <Icon name="refresh" size={14} /> 拉取模型
                  </button>
                  <span className="field-hint">选中供应商会复制一次地址与 Key；之后可继续手改。</span>
                </div>
                <datalist id="embedding-models">
                  {embeddingModels.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
                {embeddingFetchStatus && <div className="field-hint">{embeddingFetchStatus}</div>}
              </Section>

              <Section title="供应商原生工具" desc="必须直连官方 API endpoint">
                <Field label="工具类型" hint="逗号分隔，例如 deepseek_web_search, deepseek_read_url">
                  <input
                    value={settings.providerTools.join(', ')}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        providerTools: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </Field>
              </Section>
            </div>
          </div>
  )
}
