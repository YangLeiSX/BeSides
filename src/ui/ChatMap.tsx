import { useEffect, useRef, useState } from 'react'
import { buildChatMapItems, type ChatMapItem } from '../core/chat-map'
import type { Message } from '../core/types'
import { Icon } from './Icon'
import { formatTime } from './format'

type Mark = ChatMapItem & { top: number; height: number }

/** Geometry compare so a token delta does not re-render the rail. */
function sameMarks(a: Mark[], b: Mark[]): boolean {
  if (a.length !== b.length) return false
  return a.every((m, i) => {
    const n = b[i]
    return (
      m.id === n.id &&
      m.kind === n.kind &&
      m.summary === n.summary &&
      m.top === n.top &&
      m.height === n.height &&
      Boolean(m.error) === Boolean(n.error) &&
      Boolean(m.running) === Boolean(n.running)
    )
  })
}

export function ChatMap({
  messages,
  containerRef,
  open,
  onClose,
}: {
  messages: Message[]
  containerRef: { current: HTMLDivElement | null }
  open: boolean
  onClose: () => void
}) {
  const [active, setActive] = useState('')
  const [marks, setMarks] = useState<Mark[]>([])
  const items = buildChatMapItems(messages)
  // Deltas replace `messages` on every token while the item ids stay stable.
  // Effects read the latest items from this ref so they don't tear down and
  // recompute synchronously on each token.
  const itemsRef = useRef(items)
  useEffect(() => {
    itemsRef.current = items
  }, [items])
  const itemKey = items.map((item) => item.id).join('|')

  useEffect(() => {
    const el = containerRef.current
    if (!el || itemsRef.current.length === 0) return
    let frame = 0
    const update = () => {
      frame = 0
      const threshold = el.getBoundingClientRect().top + 90
      let current = itemsRef.current[0]?.id ?? ''
      for (const item of itemsRef.current) {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
        if (!node) continue
        if (node.getBoundingClientRect().top <= threshold) current = item.id
        else break
      }
      setActive(current)
    }
    const onScroll = () => {
      if (frame) return
      frame = window.requestAnimationFrame(update)
    }
    update()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [containerRef, itemKey])

  // Map each message onto the rail proportionally to its rendered position, so
  // the rail is a compressed picture of the whole transcript. One rAF at most
  // per burst of layout changes, and no state update when geometry is unchanged.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let frame = 0
    const compute = () => {
      frame = 0
      const rect = el.getBoundingClientRect()
      const total = el.scrollHeight || 1
      const track = Math.max(40, rect.height - 24)
      const round = (n: number) => Math.round(n * 10) / 10
      const next: Mark[] = itemsRef.current.flatMap((item) => {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
        if (!node) return []
        const nodeRect = node.getBoundingClientRect()
        const rawTop = nodeRect.top - rect.top + el.scrollTop
        return [
          {
            ...item,
            top: round(Math.max(0, (rawTop / total) * track)),
            height: round(
              Math.max(item.kind === 'tool' ? 2 : 3, (nodeRect.height / total) * track - 2),
            ),
          },
        ]
      })
      setMarks((prev) => (sameMarks(prev, next) ? prev : next))
    }
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(compute)
    }
    schedule()
    const observer = new ResizeObserver(schedule)
    observer.observe(el)
    for (const item of itemsRef.current) {
      const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
      if (node) observer.observe(node)
    }
    return () => {
      observer.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [containerRef, itemKey])

  if (items.length < 2) return null

  const jump = (id: string) => {
    const el = containerRef.current
    const node = el?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
    if (el && node) {
      const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top
      el.scrollTo({ top: el.scrollTop + delta - 24, behavior: 'smooth' })
      setActive(id)
    }
    onClose()
  }

  return (
    <>
      <div className="chat-map" aria-label="对话大纲">
        <div className="map-track">
          {marks.map((mark) => (
            <button
              key={mark.id}
              className={`map-block ${mark.kind}${mark.error ? ' error' : ''}${mark.running ? ' running' : ''}${mark.id === active ? ' active' : ''}`}
              style={{ top: `${mark.top}px`, height: `${mark.height}px` }}
              title={mark.summary}
              aria-label={mark.summary}
              onClick={() => jump(mark.id)}
            />
          ))}
        </div>
      </div>
      {open && (
        <div className="map-panel" role="dialog" aria-label="对话大纲">
          <div className="map-panel-head">
            <span>对话大纲</span>
            <button className="icon-btn" aria-label="关闭大纲" onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="map-panel-list">
            {items.map((item) => (
              <button
                key={item.id}
                className={`map-row ${item.kind}${item.error ? ' error' : ''}${item.running ? ' running' : ''}${item.id === active ? ' active' : ''}`}
                onClick={() => jump(item.id)}
              >
                <span className="map-role">
                  {item.kind === 'user'
                    ? '你'
                    : item.kind === 'assistant'
                      ? 'AI'
                      : item.kind === 'reasoning'
                        ? '思考'
                        : '工具'}
                </span>
                <span className="map-summary">{item.summary}</span>
                {item.error && <span className="map-flag">错误</span>}
                <time>{formatTime(item.at)}</time>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
