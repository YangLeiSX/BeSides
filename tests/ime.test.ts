import { describe, expect, it } from 'vitest'
import { isImeEnter } from '../src/core/ime'

describe('IME-aware Enter', () => {
  it('ignores Enter while the browser marks the event as composing', () => {
    expect(isImeEnter({ isComposing: true, keyCode: 13 }, false)).toBe(true)
  })

  it('ignores the legacy WebKit composing keyCode 229', () => {
    expect(isImeEnter({ isComposing: false, keyCode: 229 }, false)).toBe(true)
  })

  it('uses the composition ref when native flags arrive late', () => {
    expect(isImeEnter({ isComposing: false, keyCode: 13 }, true)).toBe(true)
  })

  it('accepts a plain Enter after composition ends', () => {
    expect(isImeEnter({ isComposing: false, keyCode: 13 }, false)).toBe(false)
  })
})
