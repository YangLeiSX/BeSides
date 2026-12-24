const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Parse `KEY=VALUE` lines for a STDIO MCP child's environment. Values keep any
 * later `=` (base64 keys, URLs); blank lines, `#` comments and invalid names
 * are skipped. Values are plain text (no quote stripping).
 */
export function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const equals = line.indexOf('=')
    if (equals <= 0) continue
    const key = line.slice(0, equals).trim()
    const value = line.slice(equals + 1).trim()
    if (!ENV_NAME_RE.test(key) || !value || value.includes('\0')) continue
    out[key] = value
  }
  return out
}

export function formatEnvLines(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}
