import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { groupHistoryHits, highlightParts, type MergedHistoryHit } from '../core/history'
import { api, type Conversation, type LedgerMemorySummary } from '../core/ipc'
import type { HistoryTab } from '../core/nav'
import { Section } from '../ui/Form'
import { Icon } from '../ui/Icon'
import { formatDate, trashDaysLeft } from '../ui/format'

export function HistoryPage({
  historyTab,
  setHistoryTab,
  archivedConversations,
  trashedConversations,
  archivedMemories,
  historyInputRef,
  historyQuery,
  setHistoryQuery,
  historySearching,
  historyHits,
  indexStats,
  indexing,
  embeddingIssue,
  runIndexing,
  jumpToHit,
  historyRows,
  allHistorySelected,
  historySelection,
  toggleHistoryRow,
  toggleAllHistory,
  historyConfirm,
  confirmThen,
  applyHistoryAction,
  reloadConversations,
  refreshAll,
  setNotice,
}: {
  historyTab: HistoryTab
  setHistoryTab: Dispatch<SetStateAction<HistoryTab>>
  archivedConversations: Conversation[]
  trashedConversations: Conversation[]
  archivedMemories: LedgerMemorySummary[]
  historyInputRef: RefObject<HTMLInputElement | null>
  historyQuery: string
  setHistoryQuery: Dispatch<SetStateAction<string>>
  historySearching: boolean
  historyHits: MergedHistoryHit[]
  indexStats: { messages: number; indexed: number } | null
  indexing: boolean
  embeddingIssue: string
  runIndexing: (silent?: boolean) => Promise<void>
  jumpToHit: (convId: string, msgId: string, fromTrash?: boolean) => Promise<void>
  historyRows: Conversation[]
  allHistorySelected: boolean
  historySelection: Set<string>
  toggleHistoryRow: (id: string) => void
  toggleAllHistory: () => void
  historyConfirm: string
  confirmThen: (kind: 'purge' | 'empty', ids: string[]) => void
  applyHistoryAction: (
    action: 'archive' | 'unarchive' | 'trash' | 'restore' | 'purge',
    ids: string[],
  ) => Promise<void>
  reloadConversations: () => Promise<void>
  refreshAll: () => Promise<void>
  setNotice: (text: string) => void
}) {
  const historyGroups = groupHistoryHits(historyHits)
  const [memoryPurgeConfirm, setMemoryPurgeConfirm] = useState<string | null>(null)
  const changeTab = (tab: HistoryTab) => {
    // Switching tabs cancels a half-armed "purge memory" confirmation.
    setMemoryPurgeConfirm(null)
    setHistoryTab(tab)
  }
  return (
          <div className="page-wrap">
            <div className="page">
              <div className="page-head">
                <h2>历史与归档</h2>
                <p>关键词与语义混合检索；归档和回收站也在这里批量管理</p>
              </div>

              <div className="tabs">
                <button
                  className={`tab${historyTab === 'search' ? ' active' : ''}`}
                  onClick={() => changeTab('search')}
                >
                  <Icon name="search" size={14} /> 搜索
                </button>
                <button
                  className={`tab${historyTab === 'archived' ? ' active' : ''}`}
                  onClick={() => changeTab('archived')}
                >
                  <Icon name="archive" size={14} /> 已归档
                  <em>{archivedConversations.length}</em>
                </button>
                <button
                  className={`tab${historyTab === 'trash' ? ' active' : ''}`}
                  onClick={() => changeTab('trash')}
                >
                  <Icon name="trash" size={14} /> 回收站
                  <em>{trashedConversations.length}</em>
                </button>
                <button
                  className={`tab${historyTab === 'memory' ? ' active' : ''}`}
                  onClick={() => changeTab('memory')}
                >
                  <Icon name="brain" size={14} /> 记忆归档
                  <em>{archivedMemories.length}</em>
                </button>
              </div>

              {historyTab === 'search' && (
                <Section title="搜索对话" desc="标题和消息正文都会匹配，Ctrl + K 可随时打开">
                  <div className="history-search">
                    <Icon name="search" size={16} />
                    <input
                      ref={historyInputRef}
                      value={historyQuery}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                      placeholder="搜索标题或消息内容，例如「部署脚本」"
                    />
                    {historyQuery && (
                      <button
                        className="icon-btn"
                        aria-label="清空搜索"
                        onClick={() => setHistoryQuery('')}
                      >
                        <Icon name="x" size={14} />
                      </button>
                    )}
                  </div>
                  <div className="history-meta">
                    <span>
                      {historySearching
                        ? '搜索中…'
                        : historyQuery.trim()
                          ? `${historyHits.length} 条结果`
                          : '输入关键词开始搜索'}
                    </span>
                    <span className="history-index">
                      {indexStats && indexStats.messages > 0
                        ? `语义索引 ${indexStats.indexed}/${indexStats.messages}`
                        : '语义索引尚未建立'}
                    </span>
                    <button
                      className="btn small"
                      disabled={indexing}
                      onClick={() => void runIndexing(false)}
                    >
                      <Icon name="refresh" size={13} /> {indexing ? '索引中…' : '补全索引'}
                    </button>
                  </div>
                  {embeddingIssue && <div className="field-hint warn">{embeddingIssue}</div>}

                  {historyGroups.map((group) => (
                    <div className="history-group" key={group.convId}>
                      <div className="history-group-head">
                        <button
                          className="history-conv"
                          onClick={() => void jumpToHit(group.convId, group.items[0].msgId)}
                        >
                          {group.title || '未命名'}
                        </button>
                        {group.archived && <span className="pill">已归档</span>}
                        <span className="history-when">{formatDate(group.updatedAt)}</span>
                      </div>
                      {group.items.map((hit) => (
                        <button
                          className="history-hit"
                          key={`${hit.msgId}-${hit.sources.join('')}`}
                          onClick={() => void jumpToHit(hit.convId, hit.msgId)}
                        >
                          <span className="hit-role">
                            {hit.role === 'title' ? '标题' : hit.role === 'user' ? '你' : 'AI'}
                          </span>
                          <span className="hit-text">
                            {highlightParts(hit.text, historyQuery).map((part, i) =>
                              part.hit ? (
                                <mark key={i}>{part.text}</mark>
                              ) : (
                                <span key={i}>{part.text}</span>
                              ),
                            )}
                          </span>
                          {hit.sources.includes('semantic') && (
                            <span className="hit-src">语义</span>
                          )}
                        </button>
                      ))}
                    </div>
                  ))}
                  {historyQuery.trim() && !historySearching && historyHits.length === 0 && (
                    <div className="history-empty">
                      没有匹配的对话。换个说法试试，或先点「补全索引」。
                    </div>
                  )}
                </Section>
              )}

              {(historyTab === 'archived' || historyTab === 'trash') && (
                <Section
                  title={historyTab === 'archived' ? '已归档' : '回收站'}
                  desc={
                    historyTab === 'archived'
                      ? '归档的对话不会出现在最近列表，搜索仍然能找到'
                      : '保留 30 天后自动清除；彻底删除后无法恢复'
                  }
                  actions={
                    <button className="btn" onClick={() => void reloadConversations()}>
                      <Icon name="refresh" size={14} /> 刷新
                    </button>
                  }
                >
                  <div className="history-toolbar">
                    <label className="history-check">
                      <input
                        type="checkbox"
                        checked={allHistorySelected}
                        onChange={toggleAllHistory}
                      />
                      全选
                    </label>
                    <span className="history-count">
                      {historySelection.size > 0
                        ? `已选 ${historySelection.size} 项`
                        : `${historyRows.length} 个对话`}
                    </span>
                    <span className="history-spacer" />
                    {historyTab === 'archived' ? (
                      <>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() =>
                            void applyHistoryAction('unarchive', [...historySelection])
                          }
                        >
                          <Icon name="archive" size={14} /> 放回最近
                        </button>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() => void applyHistoryAction('trash', [...historySelection])}
                        >
                          <Icon name="trash" size={14} /> 移入回收站
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="btn"
                          disabled={historySelection.size === 0}
                          onClick={() =>
                            void applyHistoryAction('restore', [...historySelection])
                          }
                        >
                          恢复
                        </button>
                        <button
                          className={`btn danger${historyConfirm === 'purge' ? ' confirm' : ''}`}
                          disabled={historySelection.size === 0}
                          onClick={() => confirmThen('purge', [...historySelection])}
                        >
                          {historyConfirm === 'purge'
                            ? `确认删除 ${historySelection.size} 项`
                            : '彻底删除'}
                        </button>
                        <button
                          className={`btn danger${historyConfirm === 'empty' ? ' confirm' : ''}`}
                          disabled={trashedConversations.length === 0}
                          onClick={() =>
                            confirmThen(
                              'empty',
                              trashedConversations.map((c) => c.id),
                            )
                          }
                        >
                          {historyConfirm === 'empty' ? '再点一次清空' : '清空回收站'}
                        </button>
                      </>
                    )}
                  </div>

                  <div className="manage-list">
                    {historyRows.map((conv) => (
                      <div
                        className={`manage-row${historySelection.has(conv.id) ? ' selected' : ''}`}
                        key={conv.id}
                      >
                        <input
                          type="checkbox"
                          checked={historySelection.has(conv.id)}
                          onChange={() => toggleHistoryRow(conv.id)}
                        />
                        <button
                          className="manage-title"
                          onClick={() => void jumpToHit(conv.id, '', historyTab === 'trash')}
                        >
                          {conv.title || '未命名'}
                        </button>
                        <span className="manage-meta">{conv.messageCount ?? 0} 条消息</span>
                        <span className="manage-meta">{formatDate(conv.updatedAt)}</span>
                        {historyTab === 'trash' && conv.deletedAt && (
                          <span className="manage-meta warn">
                            {trashDaysLeft(conv.deletedAt)} 天后清理
                          </span>
                        )}
                      </div>
                    ))}
                    {historyRows.length === 0 && (
                      <div className="history-empty">
                        {historyTab === 'archived' ? '还没有归档的对话。' : '回收站是空的。'}
                      </div>
                    )}
                  </div>
                </Section>
              )}

              {historyTab === 'memory' && (
                <Section
                  title="记忆归档"
                  desc="被归档、遗忘或已被新说法取代的旧观点；恢复后按进入前状态回到记忆账本，彻底清除需再次点击确认且不可恢复"
                  actions={
                    <button className="btn" onClick={() => void refreshAll()}>
                      <Icon name="refresh" size={14} /> 刷新
                    </button>
                  }
                >
                  <div className="manage-list">
                    {archivedMemories.map((entry) => (
                      <div className="manage-row" key={entry.memory_id}>
                        <span className="badge mem-identity">
                          {entry.status === 'forgotten'
                            ? '已遗忘'
                            : entry.status === 'superseded'
                              ? '旧说法'
                              : '已归档'}
                        </span>
                        <span className="memory-archived-text" title={entry.content}>
                          {entry.content}
                        </span>
                        <span className="manage-meta">
                          {entry.user_explicit ? '用户明确' : '自动抽取'}
                        </span>
                        <span className="manage-meta">
                          {formatDate(Date.parse(entry.updated_at))}
                        </span>
                        {entry.status !== 'superseded' && (
                          <button
                            className="btn small"
                            onClick={async () => {
                              try {
                                await api.memoryLedgerRestore(entry.memory_id)
                                setNotice('已恢复记忆')
                              } catch (e) {
                                setNotice(String(e))
                              }
                              await refreshAll()
                            }}
                          >
                            恢复
                          </button>
                        )}
                        <button
                          className={`btn small danger${memoryPurgeConfirm === entry.memory_id ? ' confirm' : ''}`}
                          onClick={async () => {
                            if (memoryPurgeConfirm !== entry.memory_id) {
                              setMemoryPurgeConfirm(entry.memory_id)
                              setNotice('再次点击「确认彻底删除」将永久清除该记忆，且不可恢复')
                              return
                            }
                            setMemoryPurgeConfirm(null)
                            try {
                              await api.memoryLedgerPurge(entry.memory_id, 'manual')
                              setNotice('已彻底清除记忆')
                            } catch (e) {
                              setNotice(String(e))
                            }
                            await refreshAll()
                          }}
                        >
                          {memoryPurgeConfirm === entry.memory_id ? '确认彻底删除' : '彻底删除'}
                        </button>
                      </div>
                    ))}
                    {archivedMemories.length === 0 && (
                      <div className="history-empty">没有归档的记忆。</div>
                    )}
                  </div>
                </Section>
              )}
            </div>
          </div>
  )
}
