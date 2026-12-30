/**
 * Split a STDIO MCP argument line into argv tokens.
 *
 * Whitespace separates arguments, except inside matching single/double quotes.
 * Backslashes are always literal so Windows paths like
 * `"C:\Program Files\mcp\server.py"` survive intact (no shell escaping rules
 * are applied; the app spawns the process without a shell).
 */
export function parseArgsInput(input: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false
  for (const ch of input) {
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) out.push(current)
  return out
}
