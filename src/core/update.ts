/** Lightweight update detection via GitHub Releases. No installer, no signing. */
import { getFetch } from './http'

const RELEASES_API = 'https://api.github.com/repos/YangLeiSX/BeSides/releases/latest'
export const RELEASES_PAGE = 'https://github.com/YangLeiSX/BeSides/releases'

export type UpdateCheck =
  | { status: 'available'; version: string; url: string; notes: string }
  | { status: 'current' }
  | { status: 'unknown' }

/** Accept `v1.2.3`, `1.2.3-rc1`, `1.2` — ignore prerelease/build suffixes. */
function parseVersion(input: string): number[] | null {
  const core = input.trim().replace(/^v/i, '').split(/[+-]/)[0]
  const parts = core.split('.')
  if (parts.length < 2 || parts.length > 3) return null
  if (parts.some((part) => !/^\d+$/.test(part))) return null
  const numbers = parts.map(Number)
  while (numbers.length < 3) numbers.push(0)
  return numbers
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseVersion(latest)
  const b = parseVersion(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

/**
 * Best-effort check. Offline, rate-limited, malformed or older responses all
 * degrade to `unknown`/`current`; never surface an error banner for them.
 */
export async function checkForUpdate(current: string): Promise<UpdateCheck> {
  try {
    const fetch = await getFetch()
    const response = await fetch(RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    if (!response.ok) return { status: 'unknown' }
    const data = (await response.json()) as {
      tag_name?: unknown
      html_url?: unknown
      body?: unknown
    }
    const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
    // A missing or unparseable tag is a failed check, not "you are current".
    if (!tag || !parseVersion(tag) || !parseVersion(current)) return { status: 'unknown' }
    if (!isNewerVersion(tag, current)) return { status: 'current' }
    return {
      status: 'available',
      version: tag.replace(/^v/i, ''),
      url: typeof data.html_url === 'string' && data.html_url ? data.html_url : RELEASES_PAGE,
      notes: typeof data.body === 'string' ? data.body.slice(0, 240) : '',
    }
  } catch {
    return { status: 'unknown' }
  }
}
