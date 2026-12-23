import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HEARTSPEECH_FLAGS,
  HEARTSPEECH_KEY,
  applyHeartspeechFlags,
  isWhisperMuteShortcut,
  loadHeartspeechFlags,
  normalizeHeartspeechFlags,
  saveHeartspeechFlags,
  toggleHeartspeechFlag,
  type FlagStorage,
} from '../src/core/heartspeech'

function memoryStorage(initial: Record<string, string> = {}): FlagStorage {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

describe('heartspeech flags', () => {
  it('defaults to the migrated layout with whisper and memory layers on', () => {
    expect(DEFAULT_HEARTSPEECH_FLAGS).toEqual({ layer: true, whisper: true, memory: true })
    expect(loadHeartspeechFlags(memoryStorage())).toEqual(DEFAULT_HEARTSPEECH_FLAGS)
  })

  it('round-trips through localStorage and tolerates partial/corrupt values', () => {
    const storage = memoryStorage()
    saveHeartspeechFlags({ layer: false, whisper: false, memory: true }, storage)
    expect(JSON.parse(storage.getItem(HEARTSPEECH_KEY) ?? '{}')).toEqual({
      layer: false,
      whisper: false,
      memory: true,
    })
    expect(loadHeartspeechFlags(storage)).toEqual({ layer: false, whisper: false, memory: true })
    expect(loadHeartspeechFlags(memoryStorage({ [HEARTSPEECH_KEY]: '{bad' }))).toEqual(
      DEFAULT_HEARTSPEECH_FLAGS,
    )
    expect(normalizeHeartspeechFlags({ layer: false, whisper: 'x' })).toEqual({
      layer: false,
      whisper: true,
      memory: true,
    })
  })

  it('maps flags to html data attributes for CSS', () => {
    const root = { dataset: {} as Record<string, string | undefined> }
    applyHeartspeechFlags({ layer: true, whisper: false, memory: true }, root)
    expect(root.dataset).toEqual({ hsLayer: 'on', hsWhisper: 'off', hsMemory: 'on' })
  })

  it('toggles one flag without changing the others', () => {
    expect(toggleHeartspeechFlag({ layer: true, whisper: true, memory: false }, 'whisper')).toEqual({
      layer: true,
      whisper: false,
      memory: false,
    })
  })

  it('matches Ctrl/Cmd+Shift+L but not plain L or Alt combinations', () => {
    expect(isWhisperMuteShortcut({ key: 'l', metaKey: true, shiftKey: true })).toBe(true)
    expect(isWhisperMuteShortcut({ key: 'L', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(isWhisperMuteShortcut({ key: 'l', shiftKey: true })).toBe(false)
    expect(isWhisperMuteShortcut({ key: 'l', ctrlKey: true, shiftKey: true, altKey: true })).toBe(
      false,
    )
  })
})
