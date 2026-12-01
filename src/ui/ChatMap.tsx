import { useEffect, useState } from 'react'
import { buildChatMapItems, type ChatMapItem } from '../core/chat-map'
import type { Message } from '../core/types'
import { Icon } from './Icon'
import { formatTime } from './format'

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
  const [marks, setMarks] = useState<
    Array<ChatMapItem & { top: number; height: number }>
  >([])
  const items = buildChatMapItems(messages)
  const itemKey = items.map((item) => item.id).join('|')

  useEffect(() => {
    const el = containerRef.current
    if (!el || items.length === 0) return
    let frame = 0
    const update = () => {
      frame = 0
      const threshold = el.getBoundingClientRect().top + 90
      let current = items[0]?.id ?? ''
      for (const item of items) {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, itemKey])

  // Map each message onto the rail proportionally to its rendered position, so
  // the rail is a compressed picture of the whole transcript.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const compute = () => {
      const rect = el.getBoundingClientRect()
      const total = el.scrollHeight || 1
      const track = Math.max(40, rect.height - 24)
      const next = items.flatMap((item) => {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${item.id}"]`)
        if (!node) return []
        const nodeRect = node.getBoundingClientRect()
        const rawTop = nodeRect.top - rect.top + el.scrollTop
        return [
          {
            ...item,
            top: Math.max(0, (rawTop / total) * track),
            height: Math.max(item.kind === 'tool' ? 2 : 3, (nodeRect.height / total) * track - 2),
          },
        ]
      })
      setMarks(next)
    }
    compute()
    const observer = new ResizeObserver(compute)
    observer.observe(el)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, itemKey, messages])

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
                  {item.kind === 'user' ? '你' : item.kind === 'assistant' ? 'AI' : '工具'}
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
