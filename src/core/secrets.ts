/**
 * API keys live in the OS credential store, not in the localStorage settings
 * blob. Settings carry the `KEYCHAIN_SENTINEL` in place of a key; the real
 * value is hydrated from an in-memory cache filled at boot, so request paths
 * stay synchronous. When no credential store is available (browser preview,
 * unsupported platform) migration is skipped and plain keys keep working.
 */
import { api } from './ipc'
import type { ProviderSetting, Settings } from './settings'

/** Marks an API key that lives in the OS credential store. */
export const KEYCHAIN_SENTINEL = '«keychain»'

const EMBEDDING_CACHE_KEY = '__embedding'
/** Real key values, keyed by provider id (or EMBEDDING_CACHE_KEY). */
const cache = new Map<string, string>()
/** Owners whose keychain entry has been read successfully this session. */
const attempted = new Set<string>()
/** Resolves when the most recent cache load settles; send paths await it. */
let inflight: Promise<void> = Promise.resolve()

export function providerSecretKey(providerId: string): string {
  return `api.provider.${providerId}`
}

export function embeddingSecretKey(): string {
  return 'api.embedding'
}

export function setCachedKey(owner: string, value: string): void {
  cache.set(owner, value)
}

function hydrateValue(owner: string, raw: string): string {
  if (raw !== KEYCHAIN_SENTINEL) return raw
  return cache.get(owner) ?? ''
}

/** Swap the sentinel for the cached real key (never mutates the input). */
export function hydrateProvider<T extends ProviderSetting>(provider: T): T {
  const apiKey = hydrateValue(provider.id, provider.apiKey)
  return apiKey === provider.apiKey ? provider : { ...provider, apiKey }
}

export function hydrateEmbedding(cfg: Settings['embedding']): Settings['embedding'] {
  const apiKey = hydrateValue(EMBEDDING_CACHE_KEY, cfg.apiKey)
  return apiKey === cfg.apiKey ? cfg : { ...cfg, apiKey }
}

function hasPlainTextKey(value: string): boolean {
  return Boolean(value) && value !== KEYCHAIN_SENTINEL
}

/**
 * One-time-per-key migration: move plaintext keys from settings into the OS
 * credential store and replace them with the sentinel. Only keys that were
 * actually stored are replaced, so a failing store leaves settings untouched.
 * Returns updated settings, or `null` when there was nothing to migrate.
 */
export async function migrateKeysToKeychain(settings: Settings): Promise<Settings | null> {
  let changed = false
  const providers = await Promise.all(
    settings.providers.map(async (p) => {
      if (!hasPlainTextKey(p.apiKey)) return p
      try {
        await api.secretPut(providerSecretKey(p.id), p.apiKey)
        setCachedKey(p.id, p.apiKey)
        changed = true
        return { ...p, apiKey: KEYCHAIN_SENTINEL }
      } catch {
        // No credential store (or it failed): keep the plain key working.
        return p
      }
    }),
  )
  let embedding = settings.embedding
  if (hasPlainTextKey(embedding.apiKey)) {
    try {
      await api.secretPut(embeddingSecretKey(), embedding.apiKey)
      setCachedKey(EMBEDDING_CACHE_KEY, embedding.apiKey)
      changed = true
      embedding = { ...embedding, apiKey: KEYCHAIN_SENTINEL }
    } catch {
      // keep as-is
    }
  }
  if (!changed) return null
  return { ...settings, providers, embedding }
}

/** Fill the in-memory cache for every sentinel-held key. Best-effort and
 * idempotent per owner: owners whose entry was read successfully are skipped
 * on later calls. A failed or empty read is NOT marked, so the next settings
 * change retries it instead of leaving the key empty for the whole session. */
export async function loadKeychainCache(settings: Settings): Promise<void> {
  inflight = (async () => {
    const jobs: Array<Promise<void>> = []
    for (const p of settings.providers) {
      if (p.apiKey !== KEYCHAIN_SENTINEL) continue
      if (attempted.has(p.id)) continue
      jobs.push(
        api
          .secretGet(providerSecretKey(p.id))
          .then((value) => {
            if (!value) return
            setCachedKey(p.id, value)
            attempted.add(p.id)
          })
          .catch(() => undefined),
      )
    }
    if (settings.embedding.apiKey === KEYCHAIN_SENTINEL && !attempted.has(EMBEDDING_CACHE_KEY)) {
      jobs.push(
        api
          .secretGet(embeddingSecretKey())
          .then((value) => {
            if (!value) return
            setCachedKey(EMBEDDING_CACHE_KEY, value)
            attempted.add(EMBEDDING_CACHE_KEY)
          })
          .catch(() => undefined),
      )
    }
    await Promise.all(jobs)
  })()
  await inflight
}

/** Await the latest keychain load before building a request. */
export async function keychainReady(): Promise<void> {
  await inflight.catch(() => undefined)
}

/** Forget a cached owner so a re-added provider reloads its key. */
export function forgetOwner(owner: string): void {
  cache.delete(owner)
  attempted.delete(owner)
}

/**
 * Store a freshly entered key and mark the settings entry as keychain-held.
 * `owner` is the provider id or `EMBEDDING_CACHE_KEY`-style owner for shared
 * configs; use `secretKeyOf` callers to derive the credential-store key.
 */
export async function storeKey(
  secretKey: string,
  owner: string,
  value: string,
): Promise<boolean> {
  try {
    await api.secretPut(secretKey, value)
    setCachedKey(owner, value)
    return true
  } catch {
    return false
  }
}

export async function deleteKey(secretKey: string): Promise<void> {
  await api.secretDelete(secretKey).catch(() => undefined)
}

export const EMBEDDING_OWNER = EMBEDDING_CACHE_KEY
