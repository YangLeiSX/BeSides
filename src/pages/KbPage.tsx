import type { Dispatch, SetStateAction } from 'react'
import { useImeGuard } from '../core/ime'
import { api, type KnowledgeBase } from '../core/ipc'
import { IN_TAURI } from '../core/env'
import type { Settings } from '../core/settings'
import { BaseRow } from '../ui/BaseRow'
import { Field, Section } from '../ui/Form'
import { Icon } from '../ui/Icon'

export function KbPage({
  bases,
  setBases,
  activeBase,
  setActiveBase,
  selectedBase,
  setSelectedBase,
  newBaseName,
  setNewBaseName,
  newBaseModel,
  setNewBaseModel,
  kbSearch,
  setKbSearch,
  kbHits,
  kbSearchMode,
  embeddingIssue,
  importing,
  importName,
  pendingName,
  importStage,
  importElapsed,
  reembeddingBase,
  reembedStage,
  reembedCancellable,
  reembedBase,
  cancelReembed,
  setPendingFile,
  pendingPath,
  setPendingPath,
  pickFile,
  addDocument,
  cancelImport,
  runKbSearch,
  onBaseCreated,
  onBindToChat,
  refreshAll,
  setError,
  setNotice,
  settings,
}: {
  bases: KnowledgeBase[]
  setBases: Dispatch<SetStateAction<KnowledgeBase[]>>
  activeBase: number
  setActiveBase: Dispatch<SetStateAction<number>>
  selectedBase: number
  setSelectedBase: Dispatch<SetStateAction<number>>
  newBaseName: string
  setNewBaseName: Dispatch<SetStateAction<string>>
  newBaseModel: string
  setNewBaseModel: Dispatch<SetStateAction<string>>
  kbSearch: string
  setKbSearch: Dispatch<SetStateAction<string>>
  kbHits: Array<{ text: string; filename: string; score: number; source: 'semantic' | 'text' }>
  kbSearchMode: string
  embeddingIssue: string
  importing: boolean
  importName: string
  importStage: string
  importElapsed: number
  reembeddingBase: number | null
  reembedStage: string
  reembedCancellable: boolean
  reembedBase: (baseId: number, model: string) => Promise<void>
  cancelReembed: () => void
  pendingName: string
  setPendingFile: Dispatch<SetStateAction<File | null>>
  pendingPath: string
  setPendingPath: Dispatch<SetStateAction<string>>
  pickFile: () => Promise<void>
  addDocument: (mineru: boolean) => Promise<void>
  cancelImport: () => void
  runKbSearch: () => Promise<void>
  onBaseCreated: (id: number) => void
  onBindToChat: (id: number, name: string) => void
  refreshAll: () => Promise<void>
  setError: (text: string) => void
  setNotice: (text: string) => void
  settings: Settings
}) {
  const ime = useImeGuard()
  const selectedBusy = selectedBase > 0 && reembeddingBase === selectedBase
  return (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>知识库</h2>
                <p>全局多库，会话可绑定其中一个</p>
              </div>

              <Section
                title="全部知识库"
                desc={`${bases.length} 个库`}
                actions={
                  <button
                    className="btn"
                    onClick={async () => setBases(await api.listBases())}
                  >
                    <Icon name="refresh" size={15} /> 刷新
                  </button>
                }
              >
                <div className="kb-create">
                  <Field label="名称">
                    <input
                      value={newBaseName}
                      onChange={(e) => setNewBaseName(e.target.value)}
                      placeholder="例如 产品文档"
                    />
                  </Field>
                  <Field label="嵌入模型" hint="创建后作为该库索引模型；可在知识库列表中重新计算向量后切换。">
                    <input
                      value={newBaseModel}
                      onChange={(e) => setNewBaseModel(e.target.value)}
                      placeholder={settings.embedding.model || 'bge-m3'}
                    />
                  </Field>
                  <button
                    className="btn primary"
                    onClick={async () => {
                      const name = newBaseName.trim()
                      const model = (newBaseModel.trim() || settings.embedding.model).trim()
                      if (!name) {
                        setError('请填写知识库名称')
                        return
                      }
                      if (!model) {
                        setError('请填写嵌入模型，例如 bge-m3')
                        return
                      }
                      const id = await api.createBase(name, model)
                      onBaseCreated(id)
                      setNewBaseName('')
                      setSelectedBase(id)
                      await refreshAll()
                      setError('')
                      setNotice(`已创建「${name}」，嵌入模型 ${model}`)
                    }}
                  >
                    <Icon name="plus" size={15} /> 创建
                  </button>
                </div>
                {bases.map((b) => (
                  <BaseRow
                    key={b.id}
                    base={b}
                    bound={activeBase === b.id}
                    selected={selectedBase === b.id}
                    currentModel={settings.embedding.model}
                    onSelect={() => setSelectedBase(b.id)}
                    onBind={() => onBindToChat(b.id, b.name)}
                    onDelete={async () => {
                      if (!confirm(`删除知识库「${b.name}」及其全部分块？`)) return
                      await api.deleteBase(b.id)
                      if (activeBase === b.id) setActiveBase(0)
                      await refreshAll()
                    }}
                    busy={reembeddingBase === b.id}
                    onReembed={reembedBase}
                  />
                ))}
                {reembeddingBase !== null && (
                  <div className="import-progress">
                    <span className="spinner" />
                    <div className="import-progress-text">
                      <strong>
                        {bases.find((b) => b.id === reembeddingBase)?.name ?? '知识库'} · 重建索引
                      </strong>
                      <span>{reembedStage}</span>
                    </div>
                    <button
                      className="btn small"
                      disabled={!reembedCancellable}
                      onClick={cancelReembed}
                    >
                      {reembedCancellable ? '取消' : '提交中'}
                    </button>
                  </div>
                )}
                {bases.length === 0 && <div className="empty-inline">还没有知识库，先创建一个。</div>}
              </Section>

              <Section title="导入文档" desc="文本直接切块；PDF 与扫描件交给 MinerU">
                <div className="field-hint">
                  {selectedBase
                    ? selectedBusy
                      ? '导入目标正在重建索引，完成后再导入文档。'
                      : `导入到：${bases.find((b) => b.id === selectedBase)?.name ?? selectedBase}。不需要绑定到对话。`
                    : '先在“全部知识库”里创建或选择导入目标。'}
                </div>
                {embeddingIssue && (
                  <div className="field-hint warn">
                    {embeddingIssue} 导入文档需要可用的嵌入服务。
                  </div>
                )}
                <div className="import-row">
                  <label
                    className="dropzone"
                    htmlFor="kb-file"
                    title={pendingPath || undefined}
                    onClick={(e) => {
                      if (IN_TAURI) {
                        e.preventDefault()
                        void pickFile()
                      }
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault()
                      const file = e.dataTransfer.files?.[0]
                      if (file && !importing) {
                        setPendingFile(file)
                        setPendingPath('')
                      }
                    }}
                  >
                    <span className="dropzone-icon">
                      <Icon name="upload" size={18} />
                    </span>
                    <span className="dropzone-text">
                      <strong>{pendingName || '选择或拖入文件'}</strong>
                      <em>{pendingName ? '已就绪，选择解析方式' : 'PDF / Markdown / 文本'}</em>
                    </span>
                    <input
                      type="file"
                      id="kb-file"
                      disabled={importing}
                      onChange={(e) => {
                        setPendingFile(e.target.files?.[0] ?? null)
                        setPendingPath('')
                      }}
                    />
                  </label>
                  <div className="import-actions">
                    <button
                      className="btn"
                      disabled={!pendingName || !selectedBase || importing || selectedBusy}
                      onClick={() => void addDocument(false)}
                    >
                      <Icon name="upload" size={15} /> 文本 / Markdown
                    </button>
                    <button
                      className="btn"
                      disabled={
                        !pendingName ||
                        !selectedBase ||
                        importing ||
                        selectedBusy ||
                        !settings.mineruBaseUrl.trim()
                      }
                      title={
                        settings.mineruBaseUrl.trim()
                          ? undefined
                          : '先在设置中填写 MinerU 服务地址'
                      }
                      onClick={() => void addDocument(true)}
                    >
                      <Icon name="spark" size={15} /> 用 MinerU 解析
                    </button>
                  </div>
                  {importing && (
                    <div className="import-progress">
                      <span className="spinner" />
                      <div className="import-progress-text">
                        <strong>{importName || '正在导入'}</strong>
                        <span>
                          {importStage} · 已用 {importElapsed}s
                        </span>
                      </div>
                      <button className="btn small" onClick={cancelImport}>
                        取消
                      </button>
                    </div>
                  )}
                </div>
              </Section>

              <Section
                title="检索"
                desc={
                  selectedBase
                    ? `在「${bases.find((b) => b.id === selectedBase)?.name ?? selectedBase}」中检索前 5 条`
                    : '先选择导入目标'
                }
              >
                <div className="inline-form">
                  <input
                    value={kbSearch}
                    onChange={(e) => setKbSearch(e.target.value)}
                    onCompositionStart={ime.onCompositionStart}
                    onCompositionEnd={ime.onCompositionEnd}
                    placeholder="输入查询"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !ime.isComposing(e)) void runKbSearch()
                    }}
                  />
                  <button className="btn" disabled={!selectedBase} onClick={() => void runKbSearch()}>
                    <Icon name="search" size={15} /> 搜索
                  </button>
                </div>
                {embeddingIssue && (
                  <div className="field-hint warn">
                    {embeddingIssue} 知识库检索已回退为文本检索。
                  </div>
                )}
                {kbSearchMode && <div className="field-hint">{kbSearchMode}</div>}
                {kbHits.map((h, i) => (
                  <div className="hit" key={i}>
                    <div className="hit-head">
                      <span>{h.filename}</span>
                      <span className="badge accent">{h.source === 'text' ? '文本' : '语义'}</span>
                      <span className="badge">{h.score.toFixed(3)}</span>
                    </div>
                    <p>{h.text.slice(0, 500)}</p>
                  </div>
                ))}
              </Section>
            </div>
          </div>
  )
}
