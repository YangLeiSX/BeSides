import { useEffect, useState } from 'react'
import { api, type KbFile, type KnowledgeBase } from '../core/ipc'
import { Icon } from './Icon'

export function BaseRow({
  base,
  bound,
  selected,
  currentModel,
  busy,
  onSelect,
  onBind,
  onDelete,
  onReembed,
}: {
  base: KnowledgeBase
  bound: boolean
  selected: boolean
  currentModel: string
  busy: boolean
  onSelect: () => void
  onBind: () => void
  onDelete: () => Promise<void> | void
  onReembed: (baseId: number, model: string) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [model, setModel] = useState(base.embeddingModel)
  const [saving, setSaving] = useState(false)
  const [files, setFiles] = useState<KbFile[] | null>(null)
  const mismatch = Boolean(
    base.embeddingModel && currentModel && base.embeddingModel !== currentModel,
  )

  // The file list is local cache keyed to the base's identity+counts; when the
  // row is recycled for another base (or re-imported) the cache must reset.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    setFiles(null)
  }, [base.id, base.chunkCount])
  useEffect(() => {
    setModel(base.embeddingModel)
  }, [base.id, base.embeddingModel])
  /* eslint-enable react-hooks/set-state-in-effect */

  const rebuild = async (next: string) => {
    const from = base.embeddingModel || '未设置'
    const count = base.chunkCount ?? 0
    const ok = confirm(
      `把「${base.name}」的嵌入模型从 ${from} 改为 ${next}？\n\n` +
        `将用模型 ${next} 重新计算 ${count} 个分块的向量，文档分块会保留。` +
        '重建期间检索仍使用旧索引；失败或取消都不会丢失现有索引。',
    )
    if (!ok) return
    setSaving(true)
    try {
      await onReembed(base.id, next)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  const saveModel = async () => {
    const next = model.trim()
    if (!next || busy || saving) return
    if (next === base.embeddingModel) {
      setEditing(false)
      return
    }
    await rebuild(next)
  }

  return (
    <div className={`kb-base${selected ? ' selected' : ''}`}>
      <div className="kb-icon">
        <Icon name="library" size={18} />
      </div>
      <div className="kb-meta">
        <div className="kb-name-row">
          <strong>{base.name}</strong>
          {bound && <span className="badge accent">当前对话</span>}
        </div>
        <span>
          {base.embeddingModel || '未设置嵌入模型'} · {base.fileCount ?? 0} 文件 ·{' '}
          {base.chunkCount ?? 0} 切片
        </span>
        {mismatch && (
          <div className="kb-mismatch">
            <em>与当前嵌入设置（{currentModel}）不一致，检索前需统一</em>
            <button
              className="btn small"
              disabled={busy || saving}
              onClick={() => void rebuild(currentModel.trim())}
            >
              <Icon name="refresh" size={13} /> 用 {currentModel} 重建
            </button>
          </div>
        )}
      </div>
      <div className="kb-actions">
        <button className={`btn small${selected ? ' primary' : ''}`} onClick={onSelect}>
          <Icon name="upload" size={14} /> {selected ? '导入目标' : '设为导入'}
        </button>
        <button className="btn small" disabled={bound} onClick={onBind}>
          <Icon name="link" size={14} /> {bound ? '已绑定' : '绑定到对话'}
        </button>
        <button
          className="btn small"
          onClick={async () => {
            if (files) {
              setFiles(null)
              return
            }
            setFiles(await api.listFiles(base.id))
          }}
        >
          <Icon name="library" size={14} /> {files ? '收起' : `${base.fileCount ?? 0} 文件`}
        </button>
        <button
          className="btn small"
          disabled={busy}
          onClick={() => {
            if (!editing) setModel(base.embeddingModel)
            setEditing((v) => !v)
          }}
        >
          <Icon name="settings" size={14} /> 嵌入模型
        </button>
        <button
          className="icon-btn danger"
          aria-label="删除知识库"
          disabled={busy}
          onClick={() => void onDelete()}
        >
          <Icon name="trash" size={15} />
        </button>
      </div>
      {files && (
        <div className="kb-files">
          {files.length === 0 && <span className="field-hint">还没有导入文件。</span>}
          {files.map((f) => (
            <div className="kb-file-row" key={f.filename}>
              <span>{f.filename}</span>
              <em>{f.chunks} 切片</em>
            </div>
          ))}
        </div>
      )}
      {editing && (
        <div className="kb-model-edit">
          <input
            value={model}
            disabled={busy || saving}
            onChange={(e) => setModel(e.target.value)}
            placeholder="bge-m3"
            aria-label="嵌入模型"
          />
          <button
            className="btn small primary"
            disabled={busy || saving}
            onClick={() => void saveModel()}
          >
            {busy || saving ? '重建中…' : '保存并重建索引'}
          </button>
        </div>
      )}
    </div>
  )
}
