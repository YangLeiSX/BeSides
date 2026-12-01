/** True when running inside the Tauri webview (commands and dialogs available). */
export const IN_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
