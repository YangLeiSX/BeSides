import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  put: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
}))

vi.mock('../src/core/ipc', () => ({
  api: {
    secretPut: mocks.put,
    secretGet: mocks.get,
    secretDelete: mocks.del,
  },
}))

import type { Settings } from '../src/core/settings'

async function fresh() {
  const mod = await import('../src/core/secrets')
  return mod
}

const settings = (over: Partial<Settings> = {}): Settings => ({
  providers: [
    {
      id: 'p1',
      name: '网关',
      protocol: 'openai-chat',
      baseUrl: 'https://gw.test/v1',
      apiKey: 'sk-plain',
      models: [],
    },
    {
      id: 'p2',
      name: '旧',
      protocol: 'openai-chat',
      baseUrl: 'https://old.test/v1',
      apiKey: '',
      models: [],
    },
  ],
  activeModelId: '',
  utilityModelId: '',
  systemPrompt: '',
  embedding: { baseUrl: 'https://emb.test/v1', apiKey: 'emb-plain', model: 'bge-m3' },
  mineruBaseUrl: '',
  providerTools: [],
  enableMemory: true,
  enableMemoryTools: true,
  autoConfirmExtracted: true,
  enableHistoryTool: true,
  autoCompact: true,
  compactThreshold: 0.7,
  historyImageTurns: 2,
  autoLocation: false,
  enableStarterSuggestions: true,
  ...over,
})

beforeEach(() => {
  vi.resetModules()
  mocks.put.mockReset().mockResolvedValue(undefined)
  mocks.get.mockReset().mockResolvedValue(null)
  mocks.del.mockReset().mockResolvedValue(undefined)
})

describe('secrets', () => {
  it('migrates plaintext keys into the keychain and replaces them with the sentinel', async () => {
    const s = await fresh()
    const next = await s.migrateKeysToKeychain(settings())
    expect(next).not.toBeNull()
    expect(mocks.put).toHaveBeenCalledWith('api.provider.p1', 'sk-plain')
    expect(mocks.put).toHaveBeenCalledWith('api.embedding', 'emb-plain')
    expect(next?.providers[0].apiKey).toBe(s.KEYCHAIN_SENTINEL)
    expect(next?.embedding.apiKey).toBe(s.KEYCHAIN_SENTINEL)
    // Untouched rows stay as they were.
    expect(next?.providers[1].apiKey).toBe('')
    // The migrated values are already cached, so hydration works immediately.
    expect(s.hydrateProvider(next!.providers[0]).apiKey).toBe('sk-plain')
    expect(s.hydrateEmbedding(next!.embedding).apiKey).toBe('emb-plain')
  })

  it('returns null when there is nothing to migrate', async () => {
    const s = await fresh()
    const already = settings()
    already.providers[0].apiKey = s.KEYCHAIN_SENTINEL
    already.embedding.apiKey = s.KEYCHAIN_SENTINEL
    expect(await s.migrateKeysToKeychain(already)).toBeNull()
    expect(mocks.put).not.toHaveBeenCalled()
  })

  it('keeps plain keys working when the credential store is unavailable', async () => {
    mocks.put.mockRejectedValue(new Error('no store'))
    const s = await fresh()
    const next = await s.migrateKeysToKeychain(settings())
    expect(next).toBeNull()
    expect(s.hydrateProvider(settings().providers[0]).apiKey).toBe('sk-plain')
  })

  it('loads the cache once per owner and retries owners with no stored value', async () => {
    const s = await fresh()
    mocks.get.mockImplementation(async (key: string) =>
      key === 'api.provider.p2' ? null : 'sk-stored',
    )
    const cfg = settings()
    cfg.providers[0].apiKey = s.KEYCHAIN_SENTINEL
    cfg.providers[1].apiKey = s.KEYCHAIN_SENTINEL
    cfg.embedding.apiKey = s.KEYCHAIN_SENTINEL
    await s.loadKeychainCache(cfg)
    expect(mocks.get).toHaveBeenCalledTimes(3)
    // Owners that returned a value are not fetched again; the empty entry is
    // retried so a later write (or a transient read failure) can self-heal.
    await s.loadKeychainCache(cfg)
    expect(mocks.get).toHaveBeenCalledTimes(4)
    expect(mocks.get).toHaveBeenLastCalledWith('api.provider.p2')
    expect(s.hydrateEmbedding(cfg.embedding).apiKey).toBe('sk-stored')
    expect(s.hydrateProvider(cfg.providers[0]).apiKey).toBe('sk-stored')
    // A sentinel whose entry is missing (fresh provider, nothing typed yet)
    // hydrates to an empty key, never to the sentinel itself.
    expect(s.hydrateProvider(cfg.providers[1]).apiKey).toBe('')
  })

  it('forgetOwner makes the next load fetch the key again', async () => {
    const s = await fresh()
    mocks.get.mockResolvedValue('sk-again')
    const cfg = settings()
    cfg.providers[0].apiKey = s.KEYCHAIN_SENTINEL
    cfg.embedding.apiKey = ''
    await s.loadKeychainCache(cfg)
    expect(mocks.get).toHaveBeenCalledTimes(1)
    s.forgetOwner('p1')
    await s.loadKeychainCache(cfg)
    expect(mocks.get).toHaveBeenCalledTimes(2)
    expect(s.hydrateProvider(cfg.providers[0]).apiKey).toBe('sk-again')
  })

  it('adopts a stored key for an empty row and marks it as keychain-held', async () => {
    const s = await fresh()
    mocks.get.mockImplementation(async (key: string) =>
      key === 'api.provider.p2' ? 'sk-adopted' : null,
    )
    const next = await s.adoptStoredKeys(settings())
    expect(next).not.toBeNull()
    // Only the empty row is probed; plaintext rows are left for the migration.
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(mocks.get).toHaveBeenCalledWith('api.provider.p2')
    expect(next?.providers[0].apiKey).toBe('sk-plain')
    expect(next?.providers[1].apiKey).toBe(s.KEYCHAIN_SENTINEL)
    expect(next?.embedding.apiKey).toBe('emb-plain')
    expect(s.hydrateProvider(next!.providers[1]).apiKey).toBe('sk-adopted')
    // One probe per owner per session: the second boot pass is a no-op.
    expect(await s.adoptStoredKeys(settings())).toBeNull()
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  it('does not invent a key for an empty row with no stored entry', async () => {
    const s = await fresh()
    mocks.get.mockResolvedValue(null)
    expect(await s.adoptStoredKeys(settings())).toBeNull()
    expect(s.hydrateProvider(settings().providers[1]).apiKey).toBe('')
  })

  it('survives an unavailable credential store during adoption', async () => {
    const s = await fresh()
    mocks.get.mockRejectedValue(new Error('locked'))
    expect(await s.adoptStoredKeys(settings())).toBeNull()
  })

  it('hydrates an empty row from the cache after a successful store', async () => {
    const s = await fresh()
    await s.storeKey('api.provider.p2', 'p2', 'sk-fresh')
    // The settings write that marks the row can still be in flight when the
    // request is built; the cache already holds the value.
    expect(s.hydrateProvider(settings().providers[1]).apiKey).toBe('sk-fresh')
  })

  it('readStoredKey reads once, caches, and lets store errors surface', async () => {
    const s = await fresh()
    mocks.get.mockResolvedValue('sk-lazy')
    expect(await s.readStoredKey('p2', 'api.provider.p2')).toBe('sk-lazy')
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(await s.readStoredKey('p2', 'api.provider.p2')).toBe('sk-lazy')
    expect(mocks.get).toHaveBeenCalledTimes(1)

    mocks.get.mockRejectedValue(new Error('denied'))
    const other = await fresh()
    await expect(other.readStoredKey('p3', 'api.provider.p3')).rejects.toThrow('denied')
  })

  it('keychainReady waits for the in-flight cache load', async () => {
    const s = await fresh()
    let release: (value: string) => void = () => undefined
    mocks.get.mockImplementation(() => new Promise<string>((resolve) => (release = resolve)))
    const cfg = settings()
    cfg.providers[0].apiKey = s.KEYCHAIN_SENTINEL
    cfg.embedding.apiKey = ''
    const load = s.loadKeychainCache(cfg)
    let ready = false
    const wait = s.keychainReady().then(() => {
      ready = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(ready).toBe(false)
    release('sk-late')
    await Promise.all([load, wait])
    expect(ready).toBe(true)
    expect(s.hydrateProvider(cfg.providers[0]).apiKey).toBe('sk-late')
  })

  it('hydration never mutates and never leaks the sentinel to a request', async () => {
    const s = await fresh()
    const cfg = settings()
    cfg.providers[0].apiKey = s.KEYCHAIN_SENTINEL
    const snapshot = JSON.stringify(cfg.providers[0])
    const hydrated = s.hydrateProvider(cfg.providers[0])
    expect(hydrated.apiKey).toBe('')
    expect(JSON.stringify(cfg.providers[0])).toBe(snapshot)
    expect(hydrated).not.toBe(cfg.providers[0])
    // Non-sentinel rows pass through untouched by identity.
    expect(s.hydrateProvider(cfg.providers[1])).toBe(cfg.providers[1])
  })
})
