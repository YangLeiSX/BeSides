/** Enter-to-submit must not fire while an input method is still composing. */
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'

export function isImeEnter(
  native: { isComposing?: boolean; keyCode?: number },
  composing: boolean,
): boolean {
  // keyCode 229 is the legacy WebKit signal for a composing keystroke.
  return composing || Boolean(native.isComposing) || native.keyCode === 229
}

/**
 * Attach `onCompositionStart` / `onCompositionEnd` to the input and call
 * `isComposing(e)` from its Enter handler. The ref covers browsers where the
 * Enter keydown arrives before `compositionend` with `isComposing === false`.
 */
export function useImeGuard() {
  const composing = useRef(false)
  return {
    onCompositionStart: () => {
      composing.current = true
    },
    onCompositionEnd: () => {
      composing.current = false
    },
    isComposing: (event: ReactKeyboardEvent) => isImeEnter(event.nativeEvent, composing.current),
  }
}
