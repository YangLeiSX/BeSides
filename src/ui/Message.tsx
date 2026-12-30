import {
  Fragment,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  textOf,
  type ImagePart,
  type MemoryInterjection,
  type Message,
  type WhisperEvidence,
  type WhisperItem,
} from '../core/types'
import { Icon } from './Icon'
import { RichText } from './RichText'
import { formatTime } from './format'

export function MessageImage({ part }: { part: ImagePart }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onBack = (event: Event) => {
      event.preventDefault()
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('besides:back', onBack)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('besides:back', onBack)
    }
  }, [open])
  return (
    <>
      <button
        className="msg-image"
        onClick={() => setOpen(true)}
        title={part.name ?? '查看大图'}
        aria-label={part.name ?? '查看大图'}
      >
        <img
          src={part.dataUrl}
          alt={part.name ?? '图片'}
          onLoad={() => window.dispatchEvent(new Event('besides:image-loaded'))}
        />
      </button>
      {open && (
        <div
          className="image-lightbox"
          role="dialog"
          aria-label="图片预览"
          onClick={() => setOpen(false)}
        >
          <img src={part.dataUrl} alt={part.name ?? '图片'} />
        </div>
      )}
    </>
  )
}

function whisperEvidenceText(ref: WhisperEvidence): string {
  const kind =
    ref.kind === 'user'
      ? '用户原话'
      : ref.kind === 'tool'
        ? '工具'
        : ref.kind === 'context'
          ? '上下文'
          : '记忆'
  const id = ref.id ? ref.id.slice(0, 8) : ''
  return [kind, ref.label, id].filter(Boolean).join(' · ')
}

/** Collapsed evidence-backed whisper layer; independent from model reasoning. */
function WhisperGroup({ items }: { items: WhisperItem[] }) {
  if (items.length === 0) return null
  return (
    <section className="whisper-group" aria-label="低语">
      <details className="whisper">
        <summary>低语 · {items.length} 条</summary>
        <div className="whisper-body">
          {items.map((item, index) => (
            <div className="whisper-item" key={`${index}:${item.text.slice(0, 12)}`}>
              <p>{item.text}</p>
              {item.evidence && item.evidence.length > 0 && (
                <div className="whisper-evidence">
                  {item.evidence.map((ref, refIndex) => (
                    <span key={refIndex}>
                      {refIndex > 0 ? '　' : ''}
                      <b>证据</b> {whisperEvidenceText(ref)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </details>
    </section>
  )
}

function memoryExpired(item: MemoryInterjection): boolean {
  if (item.expired) return true
  if (!item.validTo) return false
  const time = Date.parse(item.validTo)
  return Number.isFinite(time) && time < Date.now()
}

/** Ledger rows are written in third person; the inner voice speaks as "我". */
function firstPersonMemory(content: string): string {
  return content.replace(/^用户/, '我')
}

function MemoryInterjectionBlock({ item }: { item: MemoryInterjection }) {
  const expired = memoryExpired(item)
  const date = item.date?.slice(0, 10) || item.validFrom?.slice(0, 10) || ''
  const from = item.validFrom?.slice(0, 10) || date || '未知'
  const to = expired ? item.validTo?.slice(0, 10) || date || '未知' : '至今'
  const badge = `[ledger · v${item.version}${date ? ` · ${date}` : ''}${expired ? ' · 已失效' : ''}]`
  return (
    <aside
      className={`memory-voice${expired ? ' is-expired' : ''}`}
      tabIndex={0}
      data-memory-id={item.memoryId}
      data-version={item.version}
      aria-label={`记忆插话，ledger v${item.version}，${expired ? '已失效' : '生效中'}`}
    >
      <span className="memory-text">{firstPersonMemory(item.content)}</span>
      <span className="memory-badge">{badge}</span>
      <div className="mem-tip" role="tooltip">
        <div>
          <b>id</b>
          {item.memoryId}
        </div>
        <div>
          <b>version</b>v{item.version}
        </div>
        <div>
          <b>生效区间</b>
          {from} → {to}
        </div>
        <div>
          <b>状态</b>
          {expired ? '已失效' : 'active'}
        </div>
      </div>
    </aside>
  )
}

/** Collapsed by default; render its Markdown only after the first expand. */
function SummaryBlock({ text }: { text: string }) {
  const [opened, setOpened] = useState(false)
  return (
    <details
      className="summary-block"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true)
      }}
    >
      <summary>
        <Icon name="spark" size={13} />
        <span>已压缩的历史摘要</span>
        <Icon name="chevron" size={13} />
      </summary>
      {opened && <RichText text={text} />}
    </details>
  )
}

/** Tool payloads can be very large; keep the folded `<pre>` out of the DOM. */
function ToolCallBlock({ name, args }: { name: string; args: unknown }) {
  const [opened, setOpened] = useState(false)
  return (
    <details
      className="tool-block"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true)
      }}
    >
      <summary>
        <Icon name="plug" size={13} />
        <span>
          调用 <b>{name}</b>
        </span>
        <Icon name="chevron" size={13} />
      </summary>
      {opened && <pre>{JSON.stringify(args ?? {}, null, 2)}</pre>}
    </details>
  )
}

function ToolResultBlock({
  name,
  content,
  isError,
}: {
  name: string
  content: string
  isError?: boolean
}) {
  const [opened, setOpened] = useState(false)
  return (
    <details
      className="tool-block"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true)
      }}
    >
      <summary>
        <Icon name="tool" size={13} />
        <span>
          工具结果 <b>{name}</b>
        </span>
        {isError && <span className="badge danger-badge">错误</span>}
        <Icon name="chevron" size={13} />
      </summary>
      {opened && <pre>{content}</pre>}
    </details>
  )
}

function MessageRowImpl({
  message,
  streaming,
  focus,
  copied,
  isLast,
  follow,
  onCopy,
  onRegenerate,
  onEdit,
  onBranch,
}: {
  message: Message
  streaming: boolean
  focus: boolean
  copied: boolean
  isLast: boolean
  follow: boolean
  onCopy: () => void
  onRegenerate: () => void
  onEdit: (text: string) => void
  onBranch: () => void
}) {
  const isUser = message.role === 'user'
  const isTool = message.role === 'tool'
  const isSummary = message.kind === 'summary'
  const label = isSummary ? '摘要' : isUser ? '你' : isTool ? '工具' : 'BeSides'
  const hasAnswer = message.parts.some((p) => p.type === 'text' && p.text.trim().length > 0)
  const whisperItems =
    !isUser && !isTool && !isSummary ? (message.whispers ?? []) : []
  const memoryRefs =
    !isUser && !isTool && !isSummary ? (message.memoryRefs ?? []) : []
  const hasWhispers = whisperItems.length > 0
  const hasMemoryRefs = memoryRefs.length > 0
  const hasAnnotations = hasWhispers || hasMemoryRefs
  // Evidence annotations are generated after the reply finishes, so they render
  // after the reply/tool rows (before source badges). Inserting them between
  // reasoning and the reply would reorder the reading flow when they arrive.
  const annotations = (
    <>
      {hasWhispers && <WhisperGroup items={whisperItems} />}
      {memoryRefs.map((item) => (
        <MemoryInterjectionBlock key={item.memoryId} item={item} />
      ))}
    </>
  )
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  return (
    <article
      className={`msg ${message.role}${isSummary ? ' summary' : ''}${focus ? ' focus' : ''}`}
      data-msg-id={message.id}
    >
      <div className={`avatar${isUser ? ' user' : ''}${isSummary ? ' summary' : ''}`}>
        {isSummary ? <Icon name="spark" size={15} /> : isUser ? '你' : isTool ? <Icon name="tool" size={15} /> : 'B'}
      </div>
      <div className="msg-main">
        <div className="msg-meta">
          <span className="msg-label">{label}</span>
          {message.createdAt > 0 && <time>{formatTime(message.createdAt)}</time>}
          {!streaming && !isTool && !isSummary && (
            <>
              <button className="msg-copy" onClick={onCopy} aria-label="复制">
                <Icon name={copied ? 'check' : 'copy'} size={13} />
                {copied ? '已复制' : '复制'}
              </button>
              {isUser && (
                <button
                  className="msg-copy"
                  onClick={() => {
                    setDraft(textOf(message))
                    setEditing(true)
                  }}
                >
                  <Icon name="edit" size={13} />
                  编辑
                </button>
              )}
              {isUser && (
                <button className="msg-copy" onClick={onBranch}>
                  <Icon name="branch" size={13} />
                  分支
                </button>
              )}
              {!isUser && isLast && (
                <button className="msg-copy" onClick={onRegenerate}>
                  <Icon name="refresh" size={13} />
                  重新生成
                </button>
              )}
              {isUser && isLast && (
                <button className="msg-copy" onClick={onRegenerate}>
                  <Icon name="refresh" size={13} />
                  重新生成
                </button>
              )}
            </>
          )}
          {streaming && <span className="typing" />}
        </div>
        {isUser && editing ? (
          <div className="msg-edit">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={Math.min(10, Math.max(2, draft.split('\n').length))}
              autoFocus
            />
            <div className="msg-edit-actions">
              <button
                className="btn small primary"
                onClick={() => {
                  const next = draft.trim()
                  if (!next) return
                  setEditing(false)
                  onEdit(next)
                }}
              >
                保存并重新生成
              </button>
              <button className="btn small" onClick={() => setEditing(false)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="msg-body">
            {message.parts.map((p, i) => {
              let content: ReactNode = null
              if (isSummary && p.type === 'text') {
                if (p.text) {
                  content = <SummaryBlock text={p.text} />
                }
              } else if (p.type === 'text') {
                if (p.text) content = <RichText text={p.text} />
              } else if (p.type === 'image') {
                content = <MessageImage part={p} />
              } else if (p.type === 'reasoning') {
                content = (
                  <ReasoningBlock
                    text={p.text}
                    streaming={streaming}
                    hasAnswer={hasAnswer}
                    follow={follow}
                  />
                )
              } else if (p.type === 'tool_call') {
                content = <ToolCallBlock name={p.name} args={p.args} />
              } else if (p.type === 'tool_result') {
                content =
                  p.status === 'running' ? (
                    <div className="tool-running">
                      <span className="spinner" />
                      <span>
                        正在调用 <b>{p.name}</b>…
                      </span>
                    </div>
                  ) : (
                    <ToolResultBlock name={p.name} content={p.content} isError={p.isError} />
                  )
              }
              if (content === null) return null
              return <Fragment key={i}>{content}</Fragment>
            })}
            {hasAnnotations && annotations}
            {!isUser && !isTool && !isSummary && (message.sources?.length ?? 0) > 0 && (
              <div className="source-row">
                {message.sources?.map((source, index) => (
                  <span key={index} className={`source ${source.kind}`} title={source.note}>
                    {source.kind === 'verified' ? '有出处' : '未核实'}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

/**
 * Committed rows keep their object identity between streaming flushes, so memo
 * skips re-rendering (and re-parsing the markdown of) every older message while
 * the last row streams. The comparator ignores the handler props on purpose:
 * they are fresh closures each render, but they always dispatch on the same
 * message id, so skipping them cannot change behaviour.
 */
export const MessageRow = memo(
  MessageRowImpl,
  (a, b) =>
    a.message === b.message &&
    a.streaming === b.streaming &&
    a.focus === b.focus &&
    a.copied === b.copied &&
    a.isLast === b.isLast &&
    a.follow === b.follow,
)

export function ReasoningBlock({
  text,
  streaming,
  hasAnswer,
  follow,
}: {
  text: string
  streaming: boolean
  hasAnswer: boolean
  follow: boolean
}) {
  const [open, setOpen] = useState(streaming && !hasAnswer)
  // Mount the Markdown body only once the box is actually shown. Historical
  // reasoning stays folded by default, so parsing it eagerly on transcript
  // load would stall opening long conversations.
  const [mounted, setMounted] = useState(streaming && !hasAnswer)
  const collapsed = useRef(false)
  const body = useRef<HTMLDivElement | null>(null)
  // Whether the inner scrollbar sits at the bottom. State (not a ref) so the
  // deferred fold below re-runs when the reader returns; the setter bails out
  // on unchanged values, so the programmatic pinning never re-renders.
  const [pinned, setPinned] = useState(true)
  const bodyId = useId()
  const live = streaming && !hasAnswer
  // Streaming reasoning auto-expands and the fold is deferred while the reader
  // is scrolled away — the outer page (follow=false) or into the box (pinned
  // below) — both are deliberate state moves driven by the stream, not
  // cascading renders.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (live) {
      setOpen(true)
      setMounted(true)
      collapsed.current = false
      return
    }
    // The answer started. Collapse as usual, but hold off while the reader has
    // scrolled up; closing then would move the page under them. Once they
    // return to the bottom — outer page or inside the box — fold it.
    if (follow && pinned && !collapsed.current) {
      setOpen(false)
      collapsed.current = true
    }
  }, [live, follow, pinned])
  /* eslint-enable react-hooks/set-state-in-effect */
  // The box is height-capped, so pin its inner scrollbar to the newest thinking
  // until the reader deliberately scrolls up inside it.
  useLayoutEffect(() => {
    if (!live || !open || !pinned || !body.current) return
    body.current.scrollTop = body.current.scrollHeight
  }, [text, live, open, pinned])
  const onBodyScroll = () => {
    const el = body.current
    if (!el) return
    const next = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    setPinned((prev) => (prev === next ? prev : next))
  }
  return (
    <div className={`reasoning${live ? ' live' : ''}${open ? ' open' : ''}`}>
      <button
        type="button"
        className="reasoning-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          if (!open) setMounted(true)
          setOpen((prev) => !prev)
        }}
      >
        <Icon name="spark" size={13} />
        <span>{live ? '正在思考' : '思考过程'}</span>
        <em>{text.length} 字</em>
        <Icon name="chevron" size={13} />
      </button>
      <div className="reasoning-reveal" id={bodyId} inert={!open}>
        {mounted && (
          <div className="reasoning-body" ref={body} onScroll={onBodyScroll}>
            <RichText text={text} />
          </div>
        )}
      </div>
    </div>
  )
}
