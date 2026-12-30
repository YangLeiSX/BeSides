export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

let cached: FetchFn | null = null

function hasCredential(headers?: HeadersInit): boolean {
  if (!headers) return false
  const normalized = new Headers(headers)
  const authorization = normalized.get('authorization')?.trim() ?? ''
  if (/^Bearer\s+\S+/i.test(authorization)) return true
  return Boolean(normalized.get('x-api-key')?.trim())
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

/**
 * Never send real credentials over cleartext HTTP to a non-loopback host.
 * Local/LAN targets without auth headers still work (e.g. a home Ollama/vLLM
 * server), but a configured API key requires HTTPS or localhost.
 */
export function assertSafeEndpoint(input: string, init?: RequestInit): void {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return
  }
  if (url.protocol !== 'http:') return
  if (isLoopbackHost(url.hostname)) return
  if (hasCredential(init?.headers)) {
    throw new Error(
      '拒绝通过明文 HTTP 向非本机地址发送 API Key；请改用 HTTPS 或本机免鉴权服务',
    )
  }
}

/** In Tauri use plugin-http to bypass WebView CORS; in tests use global fetch. */
export async function getFetch(): Promise<FetchFn> {
  if (cached) return cached
  const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  if (inTauri) {
    const mod = await import('@tauri-apps/plugin-http')
    // maxRedirections: 0 disables automatic redirects in plugin-http. Following
    // a 30x would otherwise forward x-api-key / MCP auth headers to another
    // origin, and reqwest keeps Authorization on same-host https->http
    // downgrades because it does not compare schemes.
    cached = (input, init) => {
      assertSafeEndpoint(input, init)
      return mod.fetch(input, {
        ...(init ?? {}),
        maxRedirections: 0,
      } as Parameters<typeof mod.fetch>[1])
    }
  } else {
    cached = (input, init) => globalThis.fetch(input, init)
  }
  return cached
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}
