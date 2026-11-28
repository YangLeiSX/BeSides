export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

let cached: FetchFn | null = null

/** In Tauri use plugin-http to bypass WebView CORS; in tests use global fetch. */
export async function getFetch(): Promise<FetchFn> {
  if (cached) return cached
  const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  if (inTauri) {
    const mod = await import('@tauri-apps/plugin-http')
    cached = mod.fetch as FetchFn
  } else {
    cached = (input, init) => globalThis.fetch(input, init)
  }
  return cached
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}
