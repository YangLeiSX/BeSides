import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SETTINGS,
  findModelSelection,
  migrateSettings,
  resolveActiveModelId,
  type Settings,
} from '../src/core/settings'

describe('migrateSettings', () => {
  it('returns defaults for empty input', () => {
    const s = migrateSettings({})
    expect(s.providers).toEqual([])
    expect(s.activeModelId).toBe('')
    expect(s.utilityModelId).toBe('')
    expect(s.historyImageTurns).toBe(2)
    expect(s.enableMemory).toBe(true)
  })

  it('turns legacy string models into structured model entries', () => {
    const s = migrateSettings({
      providers: [
        {
          id: 'p1',
          name: '网关',
          protocol: 'openai-chat',
          baseUrl: 'https://gw.test/v1',
          apiKey: 'k',
          model: 'qwen-max',
          models: ['qwen-max', 'qwen-flash'],
          contextWindow: 131072,
          maxOutputTokens: 32768,
        },
      ],
      activeId: 'p1',
    })
    const models = s.providers[0].models
    expect(models).toHaveLength(2)
    expect(models.every((m) => typeof m.id === 'string' && m.id)).toBe(true)
    expect(models.map((m) => m.model).sort()).toEqual(['qwen-flash', 'qwen-max'])
    // Provider-level legacy limits are inherited by each model entry.
    expect(models.every((m) => m.contextWindow === 131072)).toBe(true)
    // A missing activeModelId falls back to the first model of the active provider.
    expect(s.activeModelId).toBe(models[0].id)
  })

  it('maps the legacy utility provider onto a model entry id', () => {
    const s = migrateSettings({
      providers: [
        {
          id: 'p1',
          name: '主',
          protocol: 'openai-chat',
          baseUrl: 'u',
          apiKey: 'k',
          models: ['big-model'],
        },
        {
          id: 'p2',
          name: '小',
          protocol: 'openai-chat',
          baseUrl: 'u',
          apiKey: 'k',
          models: ['small-model'],
        },
      ],
      utilityProviderId: 'p2',
      utilityModel: 'small-model',
    })
    expect(findModelSelection(s as Settings, s.utilityModelId)?.model.model).toBe('small-model')
  })

  it('uses the utility provider default model when only the provider is known', () => {
    const s = migrateSettings({
      providers: [
        {
          id: 'p2',
          name: '小',
          protocol: 'openai-chat',
          baseUrl: 'u',
          apiKey: 'k',
          models: ['small-model'],
        },
      ],
      utilityProviderId: 'p2',
    })
    expect(s.utilityModelId).toBe(s.providers[0].models[0].id)
  })

  it('enables starter suggestions by default and preserves an explicit opt-out', () => {
    expect(migrateSettings({}).enableStarterSuggestions).toBe(true)
    expect(migrateSettings({ enableStarterSuggestions: false }).enableStarterSuggestions).toBe(false)
    expect(migrateSettings({ enableStarterSuggestions: 'x' }).enableStarterSuggestions).toBe(true)
  })

  it('resolves a valid active model without manufacturing an empty model id', () => {
    expect(resolveActiveModelId(migrateSettings({}))).toBeNull()

    const configured = migrateSettings({
      providers: [
        {
          id: 'p1',
          name: '网关',
          protocol: 'openai-chat',
          baseUrl: 'https://gw.test/v1',
          apiKey: 'k',
          models: ['model-a', 'model-b'],
        },
      ],
    })
    expect(resolveActiveModelId({ ...configured, activeModelId: 'stale-id' })).toBe(
      configured.providers[0].models[0].id,
    )
    expect(
      resolveActiveModelId({
        ...configured,
        activeModelId: configured.providers[0].models[1].id,
      }),
    ).toBe(configured.providers[0].models[1].id)
  })

  it('clamps the image resend budget into 1..5', () => {
    expect(migrateSettings({ historyImageTurns: 0 }).historyImageTurns).toBe(1)
    expect(migrateSettings({ historyImageTurns: 9 }).historyImageTurns).toBe(5)
    expect(migrateSettings({ historyImageTurns: 'x' }).historyImageTurns).toBe(
      DEFAULT_SETTINGS.historyImageTurns,
    )
  })

  it('migrates auto-compaction settings with a clamped threshold', () => {
    expect(migrateSettings({}).autoCompact).toBe(true)
    expect(migrateSettings({}).compactThreshold).toBe(0.7)
    expect(migrateSettings({ autoCompact: false, compactThreshold: 0.5 })).toMatchObject({
      autoCompact: false,
      compactThreshold: 0.5,
    })
    expect(migrateSettings({ compactThreshold: 4 }).compactThreshold).toBe(0.9)
    expect(migrateSettings({ compactThreshold: 0.1 }).compactThreshold).toBe(0.3)
  })
})
