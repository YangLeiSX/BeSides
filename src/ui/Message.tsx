import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { textOf, type ImagePart, type Message } from '../core/types'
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
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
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
              if (isSummary && p.type === 'text') {
                if (!p.text) return null
                return (
                  <details className="summary-block" key={i}>
                    <summary>
                      <Icon name="spark" size={13} />
                      <span>已压缩的历史摘要</span>
                      <Icon name="chevron" size={13} />
                    </summary>
                    <RichText text={p.text} />
                  </details>
                )
              }
              if (p.type === 'text') {
                if (!p.text) return null
                return <RichText key={i} text={p.text} />
              }
              if (p.type === 'image') {
                return <MessageImage key={i} part={p} />
              }
              if (p.type === 'reasoning') {
                return (
                  <ReasoningBlock
                    key={i}
                    text={p.text}
                    streaming={streaming}
                    hasAnswer={hasAnswer}
                    follow={follow}
                  />
                )
              }
              if (p.type === 'tool_call') {
                return (
                  <details className="tool-block" key={i}>
                    <summary>
                      <Icon name="plug" size={13} />
                      <span>
                        调用 <b>{p.name}</b>
                      </span>
                      <Icon name="chevron" size={13} />
                    </summary>
                    <pre>{JSON.stringify(p.args ?? {}, null, 2)}</pre>
                  </details>
                )
              }
              if (p.type === 'tool_result') {
                if (p.status === 'running') {
                  return (
                    <div className="tool-running" key={i}>
                      <span className="spinner" />
                      <span>
                        正在调用 <b>{p.name}</b>…
                      </span>
                    </div>
                  )
                }
                return (
                  <details className="tool-block" key={i}>
                    <summary>
                      <Icon name="tool" size={13} />
                      <span>
                        工具结果 <b>{p.name}</b>
                      </span>
                      {p.isError && <span className="badge danger-badge">错误</span>}
                      <Icon name="chevron" size={13} />
                    </summary>
                    <pre>{p.content}</pre>
                  </details>
                )
              }
            })}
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
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon name="spark" size={13} />
        <span>{live ? '正在思考' : '思考过程'}</span>
        <em>{text.length} 字</em>
        <Icon name="chevron" size={13} />
      </button>
      <div className="reasoning-reveal" id={bodyId} inert={!open}>
        <div className="reasoning-body" ref={body} onScroll={onBodyScroll}>
          <RichText text={text} />
        </div>
      </div>
    </div>
  )
}
