import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getFetchMock } = vi.hoisted(() => ({ getFetchMock: vi.fn() }))
vi.mock('../src/core/http', () => ({ getFetch: getFetchMock }))

import { checkForUpdate, isNewerVersion } from '../src/core/update'

const jsonResponse = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response

describe('update detection', () => {
  beforeEach(() => {
    getFetchMock.mockReset()
  })

  it('compares numeric versions and ignores suffixes', () => {
    expect(isNewerVersion('v0.1.9', '0.1.8')).toBe(true)
    expect(isNewerVersion('0.2.0', '0.1.99')).toBe(true)
    expect(isNewerVersion('1.0.0', '0.9.9')).toBe(true)
    expect(isNewerVersion('0.1.8', '0.1.8')).toBe(false)
    expect(isNewerVersion('0.1.7', '0.1.8')).toBe(false)
    expect(isNewerVersion('v0.1.9-rc1', '0.1.8')).toBe(true)
    expect(isNewerVersion('0.1.10', '0.1.9')).toBe(true)
    expect(isNewerVersion('V0.1.9', '0.1.8')).toBe(true)
    expect(isNewerVersion('0.1', '0.1.0')).toBe(false)
    expect(isNewerVersion('1.2.', '1.2.0')).toBe(false)
    expect(isNewerVersion('garbage', '0.1.8')).toBe(false)
    expect(isNewerVersion('0.1.9', 'garbage')).toBe(false)
  })

  it('reports an available release with its download URL', async () => {
    getFetchMock.mockResolvedValue(async () =>
      jsonResponse({
        tag_name: 'v0.1.9',
        html_url: 'https://github.com/YangLeiSX/BeSides/releases/tag/v0.1.9',
        body: '修复与改进',
      }),
    )
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({
      status: 'available',
      version: '0.1.9',
      url: 'https://github.com/YangLeiSX/BeSides/releases/tag/v0.1.9',
      notes: '修复与改进',
    })
  })

  it('treats an equal or older release as current', async () => {
    getFetchMock.mockResolvedValue(async () => jsonResponse({ tag_name: 'v0.1.8' }))
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'current' })
  })

  it('degrades quietly on network, HTTP and parse failures', async () => {
    getFetchMock.mockResolvedValueOnce(async () => {
      throw new Error('offline')
    })
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'unknown' })

    getFetchMock.mockResolvedValueOnce(async () => jsonResponse({}, 403))
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'unknown' })

    getFetchMock.mockResolvedValueOnce(async () => jsonResponse({ tag_name: 42 }))
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'unknown' })

    getFetchMock.mockResolvedValueOnce(async () => jsonResponse({}))
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'unknown' })

    getFetchMock.mockResolvedValueOnce(async () => jsonResponse({ tag_name: 'latest' }))
    await expect(checkForUpdate('0.1.8')).resolves.toEqual({ status: 'unknown' })
  })

  it('falls back to the releases page when the API has no download URL', async () => {
    getFetchMock.mockResolvedValue(async () => jsonResponse({ tag_name: 'v0.1.9' }))
    await expect(checkForUpdate('0.1.8')).resolves.toMatchObject({
      status: 'available',
      version: '0.1.9',
      url: 'https://github.com/YangLeiSX/BeSides/releases',
      notes: '',
    })
  })
})
