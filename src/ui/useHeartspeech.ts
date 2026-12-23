import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import {
  applyHeartspeechFlags,
  isWhisperMuteShortcut,
  loadHeartspeechFlags,
  saveHeartspeechFlags,
  toggleHeartspeechFlag,
  type HeartspeechFlag,
  type HeartspeechFlags,
} from '../core/heartspeech'

/** Heartspeech flags for the chat page: persisted locally and mirrored to html[data-hs-*]. */
export function useHeartspeech() {
  const [flags, setFlags] = useState<HeartspeechFlags>(() => loadHeartspeechFlags())

  useLayoutEffect(() => {
    applyHeartspeechFlags(flags)
  }, [flags])

  const update = useCallback((flag: HeartspeechFlag) => {
    setFlags((prev) => {
      const next = toggleHeartspeechFlag(prev, flag)
      applyHeartspeechFlags(next)
      saveHeartspeechFlags(next)
      return next
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isWhisperMuteShortcut(event)) return
      event.preventDefault()
      update('whisper')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [update])

  return {
    flags,
    toggleLayer: () => update('layer'),
    toggleWhisper: () => update('whisper'),
    toggleMemory: () => update('memory'),
  }
}
