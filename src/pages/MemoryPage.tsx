import type { ReactNode } from 'react'
import { api, type LedgerMemorySummary, type LedgerScope } from '../core/ipc'
import { Section } from '../ui/Form'
import { Icon } from '../ui/Icon'
import { formatDate } from '../ui/format'

function scopeLabel(scope: LedgerScope): string {
  if (scope.kind === 'global') return '全局'
  if (scope.kind === 'project') return `项目:${scope.id}`
  if (scope.kind === 'conversation') return `会话:${scope.id}`
  return `主题:${scope.id}`
}

function sourceLabel(entry: LedgerMemorySummary): string {
  if (entry.user_explicit) return '用户明确'
  if (entry.established_actor === 'extracted') return '自动抽取'
  if (entry.established_actor === 'agent_tool') return '助手'
  return '系统'
}

function MemoryRow({
  entry,
  actions,
}: {
  entry: LedgerMemorySummary
  actions?: ReactNode
}) {
  return (
    <div className="memory-item">
      <span className="badge mem-identity">{scopeLabel(entry.scope)}</span>
      <p>{entry.content}</p>
      <span className="memory-source">
        {sourceLabel(entry)} · v{entry.version} · 置信度 {entry.confidence.toFixed(2)}
        {entry.evidence_ids.length > 0 ? ` · 证据 ${entry.evidence_ids.length}` : ''}
      </span>
      {actions}
    </div>
  )
}

export function MemoryPage({
  activeMemories,
  archivedMemories,
  candidateMemories,
  uncertainMemories,
  refreshAll,
  setNotice,
  onOpenArchive,
}: {
  activeMemories: LedgerMemorySummary[]
  archivedMemories: LedgerMemorySummary[]
  candidateMemories: LedgerMemorySummary[]
  uncertainMemories: LedgerMemorySummary[]
  refreshAll: () => Promise<void>
  setNotice: (text: string) => void
  onOpenArchive: () => void
}) {
  return (
    <div className="page-wrap">
      <div className="page">
        <div className="page-head">
          <h2>长期记忆</h2>
          <p>Memory Ledger · 候选确认后才会注入对话</p>
        </div>

        <Section title="手动添加" desc="稳定的用户事实与偏好（用户明确表达，直接生效）">
          <div className="inline-form">
            <input id="mem-content" placeholder="记忆内容" />
            <button
              className="btn primary"
              onClick={async () => {
                const el = document.getElementById('mem-content') as HTMLInputElement | null
                const content = el?.value.trim()
                if (!content) return
                try {
                  await api.memoryLedgerFeedback({
                    kind: 'remember',
                    content,
                    evidence_ids: [],
                  })
                  setNotice('已写入长期记忆')
                  if (el) el.value = ''
                } catch (e) {
                  setNotice(String(e))
                }
                await refreshAll()
              }}
            >
              <Icon name="plus" size={15} /> 添加
            </button>
          </div>
        </Section>

        <Section
          title={`待确认候选 · ${candidateMemories.length}`}
          desc="自动抽取的候选记忆不会进入对话上下文；确认后生效，忽略会归档"
        >
          {candidateMemories.length === 0 && (
            <div className="empty-inline">暂无待确认候选。</div>
          )}
          <div className="memory-list">
            {candidateMemories.map((memory) => (
              <MemoryRow
                key={memory.memory_id}
                entry={memory}
                actions={
                  <>
                    <button
                      className="btn small primary"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerFeedback({
                            kind: 'remember',
                            candidate_id: memory.memory_id,
                          })
                          setNotice('已确认记忆')
                        } catch (e) {
                          setNotice(String(e))
                        }
                        await refreshAll()
                      }}
                    >
                      确认
                    </button>
                    <button
                      className="btn small"
                      onClick={async () => {
                        try {
                          const detail = await api.memoryLedgerDetail(memory.memory_id)
                          const relation = detail.relations.find((r) => r.kind === 'contradicts')
                          const target = relation
                            ? relation.from_memory_id === memory.memory_id
                              ? relation.to_memory_id
                              : relation.from_memory_id
                            : ''
                          if (!target) {
                            setNotice('未找到与此候选冲突的旧记忆')
                            return
                          }
                          await api.memoryLedgerFeedback({
                            kind: 'correct',
                            target_memory_id: target,
                            from_candidate_id: memory.memory_id,
                          })
                          setNotice('已用候选更正旧记忆')
                        } catch (e) {
                          setNotice(String(e))
                        }
                        await refreshAll()
                      }}
                    >
                      采用新说法
                    </button>
                    <button
                      className="btn small"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerFeedback({
                            kind: 'once',
                            target_memory_id: memory.memory_id,
                          })
                          setNotice('已忽略该候选')
                        } catch (e) {
                          setNotice(String(e))
                        }
                        await refreshAll()
                      }}
                    >
                      忽略
                    </button>
                  </>
                }
              />
            ))}
          </div>
        </Section>

        {uncertainMemories.length > 0 && (
          <Section
            title={`存在冲突 · ${uncertainMemories.length}`}
            desc="与其它来源矛盾的记忆，默认不参与召回"
          >
            <div className="memory-list">
              {uncertainMemories.map((memory) => (
                <MemoryRow
                  key={memory.memory_id}
                  entry={memory}
                  actions={
                    <button
                      className="icon-btn danger"
                      title="归档"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerArchive(memory.memory_id, 'manual')
                          setNotice('已归档')
                        } catch (e) {
                          setNotice(String(e))
                        }
                        await refreshAll()
                      }}
                    >
                      <Icon name="archive" size={15} />
                    </button>
                  }
                />
              ))}
            </div>
          </Section>
        )}

        <Section
          title={`记忆 · ${activeMemories.length}`}
          desc="仅生效（active）记忆会按当前问题与会话范围召回注入；归档/遗忘的记忆不会注入"
          actions={
            <>
              {archivedMemories.length > 0 && (
                <button className="btn" onClick={onOpenArchive}>
                  <Icon name="archive" size={14} /> 已归档 {archivedMemories.length}
                </button>
              )}
              <button className="btn" onClick={() => void refreshAll()}>
                <Icon name="refresh" size={15} /> 刷新
              </button>
            </>
          }
        >
          {activeMemories.length === 0 && (
            <div className="empty-inline">还没有记忆。</div>
          )}
          <div className="memory-list">
            {activeMemories.map((memory) => (
              <MemoryRow
                key={memory.memory_id}
                entry={memory}
                actions={
                  <button
                    className="icon-btn danger"
                    aria-label="归档记忆"
                    title={`归档（可在历史与归档中恢复）· ${formatDate(Date.parse(memory.updated_at))}`}
                    onClick={async () => {
                      try {
                        await api.memoryLedgerArchive(memory.memory_id, 'manual')
                        setNotice('已归档，可在「历史与归档」恢复')
                      } catch (e) {
                        setNotice(String(e))
                      }
                      await refreshAll()
                    }}
                  >
                    <Icon name="archive" size={15} />
                  </button>
                }
              />
            ))}
          </div>
        </Section>
      </div>
    </div>
  )
}
