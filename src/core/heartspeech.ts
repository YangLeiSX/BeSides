/**
 * Heartspeech rendering flags (display-only).
 *
 * `layer` switches the chat page between the original chat layout and the
 * heartspeech voice layout; `whisper` is the global mute for the optional
 * whisper layer; `memory` toggles memory interjections. They only shape what
 * the renderer shows and never enter provider requests or stored prompts.
 */
export interface HeartspeechFlags {
  layer: boolean
  whisper: boolean
  memory: boolean
}

export type HeartspeechFlag = keyof HeartspeechFlags

export interface FlagStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const HEARTSPEECH_KEY = 'besides.heartspeech.v1'

/** Migration default: heartspeech on, whisper + memory layers on. */
export const DEFAULT_HEARTSPEECH_FLAGS: HeartspeechFlags = {
  layer: true,
  whisper: true,
  memory: true,
}

function defaultStorage(): FlagStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function normalizeHeartspeechFlags(raw: unknown): HeartspeechFlags {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_HEARTSPEECH_FLAGS }
  const record = raw as Record<string, unknown>
  return {
    layer:
      typeof record.layer === 'boolean' ? record.layer : DEFAULT_HEARTSPEECH_FLAGS.layer,
    whisper:
      typeof record.whisper === 'boolean' ? record.whisper : DEFAULT_HEARTSPEECH_FLAGS.whisper,
    memory:
      typeof record.memory === 'boolean' ? record.memory : DEFAULT_HEARTSPEECH_FLAGS.memory,
  }
}

export function loadHeartspeechFlags(storage: FlagStorage | null = defaultStorage()): HeartspeechFlags {
  if (!storage) return { ...DEFAULT_HEARTSPEECH_FLAGS }
  try {
    const raw = storage.getItem(HEARTSPEECH_KEY)
    if (!raw) return { ...DEFAULT_HEARTSPEECH_FLAGS }
    return normalizeHeartspeechFlags(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_HEARTSPEECH_FLAGS }
  }
}

export function saveHeartspeechFlags(
  flags: HeartspeechFlags,
  storage: FlagStorage | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(HEARTSPEECH_KEY, JSON.stringify(flags))
  } catch {
    // Storage quota / privacy mode: keep the in-memory flags.
  }
}

export function applyHeartspeechFlags(
  flags: HeartspeechFlags,
  root: { dataset: { [key: string]: string | undefined } } | null = typeof document ===
  'undefined'
    ? null
    : document.documentElement,
): void {
  if (!root) return
  root.dataset.hsLayer = flags.layer ? 'on' : 'off'
  root.dataset.hsWhisper = flags.whisper ? 'on' : 'off'
  root.dataset.hsMemory = flags.memory ? 'on' : 'off'
}

export function toggleHeartspeechFlag(
  flags: HeartspeechFlags,
  flag: HeartspeechFlag,
): HeartspeechFlags {
  return { ...flags, [flag]: !flags[flag] }
}

/** Ctrl/Cmd+Shift+L mutes/unmutes the whisper layer globally. */
export function isWhisperMuteShortcut(event: {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
}): boolean {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'l',
  )
}
