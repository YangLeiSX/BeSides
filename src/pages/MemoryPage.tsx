import { api } from '../core/ipc'
import { MEMORY_LABEL, MEMORY_TYPES, type MemoryType } from '../core/memory'

import { Section } from '../ui/Form'
import { Icon } from '../ui/Icon'

export function MemoryPage({
  activeMemories,
  archivedMemories,
  refreshAll,
  setNotice,
  onOpenArchive,
}: {
  activeMemories: Array<Record<string, unknown>>
  archivedMemories: Array<Record<string, unknown>>
  refreshAll: () => Promise<void>
  setNotice: (text: string) => void
  onOpenArchive: () => void
}) {
  return (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>长期记忆</h2>
                <p>identity · workflow · voice · instruction</p>
              </div>

              <Section title="手动添加" desc="稳定的用户事实与偏好">
                <div className="inline-form">
                  <select id="mem-type" defaultValue="identity">
                    {MEMORY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {MEMORY_LABEL[t] ?? t}
                      </option>
                    ))}
                  </select>
                  <input id="mem-content" placeholder="记忆内容" />
                  <button
                    className="btn primary"
                    onClick={async () => {
                      const type = (document.getElementById('mem-type') as HTMLSelectElement | null)?.value as
                        | MemoryType
                        | undefined
                      const content = (document.getElementById('mem-content') as HTMLInputElement | null)?.value.trim()
                      if (!type || !content) return
                      const [result] = await api.applyMemories([
                        { action: 'add', type, content, source: 'manual', scope: 'global' },
                      ])
                      if (result?.status === 'duplicate') setNotice('这条记忆已经存在')
                      const el = document.getElementById('mem-content') as HTMLInputElement | null
                      if (el) el.value = ''
                      await refreshAll()
                    }}
                  >
                    <Icon name="plus" size={15} /> 添加
                  </button>
                </div>
              </Section>

              <Section
                title={`记忆 · ${activeMemories.length}`}
                desc="自动注入到每次对话的系统提示词；归档的记忆不会注入"
                actions={
                  <>
                    {archivedMemories.length > 0 && (
                      <button
                        className="btn"
                        onClick={onOpenArchive}
                      >
                        <Icon name="archive" size={14} /> 已归档 {archivedMemories.length}
                      </button>
                    )}
                    <button className="btn" onClick={() => void refreshAll()}>
                      <Icon name="refresh" size={15} /> 刷新
                    </button>
                  </>
                }
              >
                {activeMemories.length === 0 && <div className="empty-inline">还没有记忆。</div>}
                <div className="memory-list">
                  {activeMemories.map((m) => (
                    <div className="memory-item" key={String(m.id)}>
                      <span className={`badge mem-${String(m.type)}`}>
                        {MEMORY_LABEL[String(m.type)] ?? String(m.type)}
                      </span>
                      <p>{String(m.content)}</p>
                      <span className="memory-source">
                        {String(m.source) === 'manual'
                          ? '手动'
                          : String(m.source) === 'tool'
                            ? '助手'
                            : '自动'}
                      </span>
                      <button
                        className="icon-btn danger"
                        aria-label="归档记忆"
                        title="归档（可在历史与归档中恢复）"
                        onClick={async () => {
                          const [result] = await api.applyMemories([
                            {
                              action: 'archive',
                              id: String(m.id),
                              source: 'manual',
                              expectedUpdatedAt: Number(m.updatedAt ?? m.createdAt ?? 0),
                            },
                          ])
                          await refreshAll()
                          if (result?.status === 'applied') {
                            setNotice('已归档，可在「历史与归档」恢复')
                          }
                        }}
                      >
                        <Icon name="archive" size={15} />
                      </button>
                    </div>
                  ))}
                </div>
              </Section>
            </div>
          </div>
  )
}
