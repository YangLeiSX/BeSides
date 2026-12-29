import { useEffect, useState, type ReactNode } from 'react'
import {
  api,
  type LedgerEventNode,
  type LedgerMemoryDetail,
  type LedgerMemorySummary,
  type LedgerScope,
} from '../core/ipc'
import {
  buildRecallTimeline,
  formatRecallTimeline,
  type RecallTimelineItem,
} from '../core/memory-narrative'
import { Section } from '../ui/Form'
import { Icon } from '../ui/Icon'
import { formatDate } from '../ui/format'

function localDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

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

function MemoryDetailView({ detail }: { detail: LedgerMemoryDetail }) {
  return (
    <div className="memory-detail">
      <div className="memory-detail-block">
        <b>观点时间线</b>
        {detail.versions.map((version) => (
          <div key={version.version} className="memory-detail-line">
            <span className="memory-badge">v{version.version}</span>
            <span>{version.content}</span>
            <span className="memory-source">{formatDate(Date.parse(version.created_at))}</span>
          </div>
        ))}
      </div>
      {(detail.event_nodes?.length ?? 0) > 0 && (
        <div className="memory-detail-block">
          <b>相关事件</b>
          {detail.event_nodes?.map((event) => (
            <div key={event.event_id} className="memory-detail-line">
              <span>· {event.content}</span>
              <span className="memory-source">引用 {event.evidence_ids.length} 条原文</span>
            </div>
          ))}
        </div>
      )}
      {detail.evidence.length > 0 && (
        <div className="memory-detail-block">
          <b>原文出处</b>
          {detail.evidence.map((ref) => (
            <blockquote key={ref.message_id} className="memory-quote">
              {ref.role === 'user' ? '你' : '助手'}：{ref.content.slice(0, 240)}
            </blockquote>
          ))}
        </div>
      )}
      {detail.relations.length > 0 && (
        <div className="memory-detail-block">
          <b>关系</b>
          {detail.relations.map((relation, index) => (
            <div key={index} className="memory-detail-line">
              <span>{relation.kind}</span>
              <span className="memory-source">
                {relation.from_memory_id.slice(0, 8)} → {relation.to_memory_id.slice(0, 8)}
              </span>
            </div>
          ))}
        </div>
      )}
      {detail.events.length > 0 && (
        <div className="memory-detail-block">
          <b>账本事件</b>
          {detail.events.map((event) => (
            <div key={String(event.seq)} className="memory-detail-line">
              <span>
                {String(event.action)} · {String(event.actor)}
                {typeof event.reason === 'string' && event.reason ? ` · ${event.reason}` : ''}
              </span>
              <span className="memory-source">{formatDate(Date.parse(String(event.created_at)))}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function MemoryRow({
  entry,
  actions,
  recalled,
}: {
  entry: LedgerMemorySummary
  actions?: ReactNode
  recalled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<LedgerMemoryDetail | null>(null)
  const toggleDetail = async () => {
    if (!open) {
      // Re-fetch on every expand: candidate confirmation or a background
      // pipeline can change the trace while the row stays mounted.
      try {
        setDetail(await api.memoryLedgerDetail(entry.memory_id))
      } catch {
        setDetail(null)
      }
    }
    setOpen((value) => !value)
  }
  const threadState =
    entry.thread_state === 'resolved'
      ? '已结束'
      : entry.thread_state === 'paused'
        ? '已暂停'
        : entry.kind === 'thread'
          ? '进行中'
          : ''
  return (
    <div className="memory-item">
      <span className="badge mem-identity">{scopeLabel(entry.scope)}</span>
      {entry.kind === 'thread' && <span className="badge">{`思路 · ${threadState}`}</span>}
      {entry.status === 'superseded' && (
        <span
          className="badge danger-badge"
          title="已被新说法取代，仍留在召回池中作为低置信历史"
        >
          {`旧说法 · 低置信${entry.valid_to ? ` · 截至 ${formatDate(Date.parse(entry.valid_to))}` : ''}`}
        </span>
      )}
      {recalled && (
        <span className="badge danger-badge" title="本次对话请求按当前问题召回">
          本次召回
        </span>
      )}
      <p>{entry.content}</p>
      {entry.kind === 'thread' && (
        <span className="memory-source">
          {entry.topic ? `主题：${entry.topic}` : ''}
          {entry.occurrence_count && entry.occurrence_count > 1
            ? ` · 出现 ${entry.occurrence_count} 次`
            : ''}
          {entry.last_active_at ? ` · 最近活跃 ${formatDate(Date.parse(entry.last_active_at))}` : ''}
        </span>
      )}
      {entry.kind === 'thread' && entry.open_question && (
        <span className="memory-source">未完成问题：{entry.open_question}</span>
      )}
      <span className="memory-source">
        {sourceLabel(entry)} · v{entry.version} · 置信度 {entry.confidence.toFixed(2)}
        {entry.evidence_ids.length > 0 ? ` · 证据 ${entry.evidence_ids.length}` : ''}
      </span>
      <button className="btn small" onClick={() => void toggleDetail()}>
        {open ? '收起' : '详情与时间线'}
      </button>
      {actions}
      {open && detail && <MemoryDetailView detail={detail} />}
    </div>
  )
}

export function MemoryPage({
  activeMemories,
  archivedMemories,
  candidateMemories,
  uncertainMemories,
  supersededMemories,
  refreshAll,
  setNotice,
  onOpenArchive,
  narrate,
  memoryRefreshRevision,
  recalledIds,
  recallQuery,
}: {
  activeMemories: LedgerMemorySummary[]
  archivedMemories: LedgerMemorySummary[]
  candidateMemories: LedgerMemorySummary[]
  uncertainMemories: LedgerMemorySummary[]
  supersededMemories: LedgerMemorySummary[]
  refreshAll: () => Promise<void>
  setNotice: (text: string) => void
  onOpenArchive: () => void
  narrate: (timeline: string) => Promise<string>
  memoryRefreshRevision: number
  recalledIds: string[]
  recallQuery: string
}) {
  const openThreads = activeMemories.filter(
    (entry) => entry.kind === 'thread' && entry.thread_state !== 'resolved',
  )
  const resolvedThreads = activeMemories.filter(
    (entry) => entry.kind === 'thread' && entry.thread_state === 'resolved',
  )
  const activeViewpoints = activeMemories.filter((entry) => entry.kind !== 'thread')
  const wasRecalled = (entry: LedgerMemorySummary) => recalledIds.includes(entry.memory_id)
  const [events, setEvents] = useState<LedgerEventNode[]>([])
  const [reviewAt, setReviewAt] = useState(() =>
    localDateTimeInput(new Date(Date.now() - 7 * 86_400_000)),
  )
  const [reviewItems, setReviewItems] = useState<RecallTimelineItem[] | null>(null)
  const [narrative, setNarrative] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [narrating, setNarrating] = useState(false)

  useEffect(() => {
    let cancelled = false
    void api
      .memoryLedgerEvents(100)
      .then((rows) => {
        if (!cancelled) setEvents(rows)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [memoryRefreshRevision])

  const review = async () => {
    setReviewing(true)
    setNarrative('')
    try {
      const parsed = new Date(reviewAt)
      const asOf = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined
      const view = await api.memoryLedgerRecall(
        { query: '', ...(asOf ? { as_of: asOf } : {}), limit: 30 },
        true,
        true,
        null,
        null,
        null,
      )
      setReviewItems(buildRecallTimeline(view))
    } catch (e) {
      setNotice(String(e))
      setReviewItems(null)
    } finally {
      setReviewing(false)
    }
  }

  const writeNarrative = async () => {
    if (!reviewItems || reviewItems.length === 0) return
    setNarrating(true)
    try {
      setNarrative(await narrate(formatRecallTimeline(reviewItems)))
    } catch (e) {
      setNotice(String(e))
    } finally {
      setNarrating(false)
    }
  }

  return (
    <div className="page-wrap">
      <div className="page">
        <div className="page-head">
          <h2>长期记忆</h2>
          <p>Memory Ledger · 事件 → 观点 → 回顾叙述</p>
        </div>

        <Section
          title="回顾与叙述"
          desc="选择过去的时间点，回看当时的观点、相关事件、原文出处以及观点变化的原因"
        >
          <div className="inline-form">
            <input
              type="datetime-local"
              value={reviewAt}
              onChange={(e) => setReviewAt(e.target.value)}
              aria-label="回顾时间点"
            />
            <button className="btn primary" onClick={() => void review()} disabled={reviewing}>
              <Icon name="search" size={15} /> {reviewing ? '回看中…' : '回看这一刻'}
            </button>
            {reviewItems !== null && reviewItems.length > 0 && (
              <button className="btn" onClick={() => void writeNarrative()} disabled={narrating}>
                <Icon name="spark" size={15} /> {narrating ? '生成中…' : '生成叙述'}
              </button>
            )}
          </div>
          {reviewItems !== null && reviewItems.length === 0 && (
            <div className="empty-inline">从这个时间点到现在的观点变化：暂无记录。</div>
          )}
          {reviewItems !== null && reviewItems.length > 0 && (
            <div className="memory-review">
              {reviewItems.map((item, index) => (
                <div key={`${item.memoryId}:${item.toVersion}:${index}`} className="memory-change">
                  <div className="memory-detail-line">
                    <b>
                      v{item.fromVersion} → v{item.toVersion}
                    </b>
                    <span className="memory-source">{formatDate(Date.parse(item.effectiveAt))}</span>
                  </div>
                  <div className="memory-change-diff">
                    <span>{item.fromContent}</span>
                    <span>→</span>
                    <span>{item.toContent}</span>
                  </div>
                  <span className="memory-source">原因：{item.reason}</span>
                  {item.events.map((event, eventIndex) => (
                    <div key={eventIndex} className="memory-source">
                      事件：{event}
                    </div>
                  ))}
                  {item.quotes.map((quote, quoteIndex) => (
                    <blockquote key={quoteIndex} className="memory-quote">
                      {quote.role === 'user' ? '你' : '助手'}：{quote.content.slice(0, 240)}
                    </blockquote>
                  ))}
                </div>
              ))}
              {narrative && <p className="memory-narrative">{narrative}</p>}
            </div>
          )}
        </Section>

        <Section
          title={`正在想 / 未完成线索 · ${openThreads.length}`}
          desc="延续中的思考线索、卡点与没聊完的问题；用户说“继续上次那个”时优先由此接上"
        >
          {openThreads.length === 0 && (
            <div className="empty-inline">还没有延续中的思考线索。</div>
          )}
          <div className="memory-list">
            {openThreads.map((memory) => (
              <MemoryRow
                key={memory.memory_id}
                entry={memory}
                recalled={wasRecalled(memory)}
                actions={
                  <>
                    <button
                      className="btn small"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerUpdateThread(
                            memory.memory_id,
                            {
                              thread_state:
                                memory.thread_state === 'paused' ? 'open' : 'paused',
                            },
                            'user',
                            memory.version,
                          )
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      {memory.thread_state === 'paused' ? '继续' : '暂停'}
                    </button>
                    <button
                      className="btn small"
                      onClick={async () => {
                        const next = window.prompt('修改思路/未完成线索', memory.content)
                        if (next === null || !next.trim()) return
                        try {
                          await api.memoryLedgerUpdateThread(
                            memory.memory_id,
                            { content: next.trim() },
                            'user',
                            memory.version,
                          )
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      编辑
                    </button>
                    <button
                      className="btn small"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerUpdateThread(
                            memory.memory_id,
                            { thread_state: 'resolved' },
                            'user',
                            memory.version,
                          )
                          setNotice('已把这条思考线索标为已解决（历史仍保留）')
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      标为已解决
                    </button>
                  </>
                }
              />
            ))}
          </div>
        </Section>

        {resolvedThreads.length > 0 && (
          <Section
            title={`已结束线索 · ${resolvedThreads.length}`}
            desc="已解决的思考线索不参与当前召回，但仍保留版本与原文"
          >
            <div className="memory-list">
              {resolvedThreads.map((memory) => (
                <MemoryRow
                  key={memory.memory_id}
                  entry={memory}
                  actions={
                    <button
                      className="btn small"
                      onClick={async () => {
                        try {
                          await api.memoryLedgerUpdateThread(
                            memory.memory_id,
                            { thread_state: 'open' },
                            'user',
                            memory.version,
                          )
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      重新打开
                    </button>
                  }
                />
              ))}
            </div>
          </Section>
        )}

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
          title={`事件层 · ${events.length}`}
          desc="从对话中抽取的事实性事件（不含判断）；观点由这些事件提炼而来"
        >
          {events.length === 0 && <div className="empty-inline">还没有记录到事件。</div>}
          <div className="memory-list">
            {events.slice(0, 20).map((event) => (
              <div className="memory-item" key={event.event_id}>
                <span className="badge mem-identity">{scopeLabel(event.scope)}</span>
                <p>{event.content}</p>
                <span className="memory-source">
                  引用原文 {event.evidence_ids.length} 条 · {formatDate(Date.parse(event.created_at))}
                </span>
              </div>
            ))}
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
          title={`生效观点与记忆 · ${activeViewpoints.length}`}
          desc={
            recallQuery
              ? `按当前问题选择性召回，最多注入 8 条（含少量核心画像）；当前问题：“${recallQuery.slice(0, 40)}${recallQuery.length > 40 ? '…' : ''}”`
              : '仅生效（active）记忆会按当前问题与会话范围召回注入；归档/遗忘的记忆不会注入'
          }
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
          {activeViewpoints.length === 0 && (
            <div className="empty-inline">还没有观点记忆。</div>
          )}
          <div className="memory-list">
            {activeViewpoints.map((memory) => (
              <MemoryRow
                key={memory.memory_id}
                entry={memory}
                recalled={wasRecalled(memory)}
                actions={
                  <>
                    <button
                      className="btn small"
                      onClick={async () => {
                        const next = window.prompt('修改观点内容（会保留旧版本）', memory.content)
                        if (next === null || !next.trim() || next.trim() === memory.content) {
                          return
                        }
                        try {
                          await api.memoryLedgerFeedback(
                            {
                              kind: 'correct',
                              target_memory_id: memory.memory_id,
                              content: next.trim(),
                            },
                            'user',
                            memory.version,
                          )
                          setNotice('已写入新版本，旧版本保留在时间线中')
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      编辑
                    </button>
                    <button
                      className="btn small"
                      title="标记这条记忆在现实中不再成立；保留内容和历史，不删除"
                      onClick={async () => {
                        if (!window.confirm(`将“${memory.content.slice(0, 40)}…”标记为不再成立？`)) {
                          return
                        }
                        try {
                          await api.memoryLedgerFeedback(
                            { kind: 'expire', target_memory_id: memory.memory_id },
                            'user',
                            memory.version,
                          )
                          setNotice('已标记为不再成立，历史仍可回看')
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      不再成立
                    </button>
                    <button
                      className="btn small"
                      title="软遗忘：默认不再召回，可在记忆归档恢复"
                      onClick={async () => {
                        if (!window.confirm(`忘掉这条记忆？可在「历史与归档 → 记忆归档」恢复。`)) {
                          return
                        }
                        try {
                          await api.memoryLedgerFeedback(
                            { kind: 'forget', target_memory_id: memory.memory_id },
                            'user',
                            memory.version,
                          )
                          setNotice('已软遗忘，可在「历史与归档 → 记忆归档」恢复')
                          await refreshAll()
                        } catch (e) {
                          setNotice(String(e))
                        }
                      }}
                    >
                      忘掉
                    </button>
                    <button
                      className="icon-btn danger"
                      aria-label="归档记忆"
                      title={`归档（可在历史与归档中恢复）· ${formatDate(Date.parse(memory.updated_at))}`}
                      onClick={async () => {
                        try {
                          await api.memoryLedgerArchive(
                            memory.memory_id,
                            'manual',
                            'user',
                            memory.version,
                          )
                          setNotice('已归档，可在「历史与归档」恢复')
                        } catch (e) {
                          setNotice(String(e))
                        }
                        await refreshAll()
                      }}
                    >
                      <Icon name="archive" size={15} />
                    </button>
                  </>
                }
              />
            ))}
          </div>
        </Section>

        {supersededMemories.length > 0 && (
          <Section
            title={`旧说法（低置信保留） · ${supersededMemories.length}`}
            desc="已被新说法取代；不删除原文与证据，置信度已衰减，仍留在召回池中并带 status=superseded 与失效日期"
          >
            <div className="memory-list">
              {supersededMemories.map((memory) => (
                <MemoryRow
                  key={memory.memory_id}
                  entry={memory}
                  recalled={wasRecalled(memory)}
                />
              ))}
            </div>
          </Section>
        )}
      </div>
    </div>
  )
}
