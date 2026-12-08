import { useEffect, useRef, useState } from 'react'
import { useImeGuard } from '../core/ime'
import { cleanManualTitle } from '../core/title'
import { Icon } from './Icon'

interface EditableTitleProps {
  title: string
  onSave: (next: string) => void | Promise<void>
  className?: string
}

/** Click the pencil to rename. Enter saves, Escape cancels, IME Enter is ignored. */
export function EditableTitle({ title, onSave, className = '' }: EditableTitleProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title)
  const inputRef = useRef<HTMLInputElement>(null)
  const cancelled = useRef(false)
  const saving = useRef(false)
  const ime = useImeGuard()
  const display = title || '未命名'

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  const start = () => {
    cancelled.current = false
    setDraft(title)
    setEditing(true)
  }

  const cancel = () => {
    cancelled.current = true
    setDraft(title)
    setEditing(false)
  }

  const commit = async () => {
    if (saving.current) return
    setEditing(false)
    if (cancelled.current) {
      cancelled.current = false
      return
    }
    const next = cleanManualTitle(draft)
    if (!next || next === title.trim()) return
    saving.current = true
    try {
      await onSave(next)
    } finally {
      saving.current = false
    }
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        className={`editable-input ${className}`.trim()}
        value={draft}
        maxLength={60}
        aria-label="编辑标题"
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => setDraft(e.target.value)}
        onCompositionStart={ime.onCompositionStart}
        onCompositionEnd={ime.onCompositionEnd}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            cancel()
          } else if (e.key === 'Enter' && !ime.isComposing(e)) {
            e.preventDefault()
            void commit()
          }
        }}
        onBlur={() => void commit()}
      />
    )
  }

  return (
    <span className={`editable-title ${className}`.trim()}>
      <span className="editable-title-text" title={display}>
        {display}
      </span>
      <button
        type="button"
        className="icon-btn editable-edit"
        aria-label="编辑标题"
        title="编辑标题"
        onClick={(e) => {
          e.stopPropagation()
          start()
        }}
      >
        <Icon name="edit" size={14} />
      </button>
    </span>
  )
}
