import { afterEach, describe, expect, it, vi } from 'vitest'

const cloudFetchMock = vi.hoisted(() => vi.fn<typeof fetch>())
vi.mock('@fkn/lib/cloud/fetch', () => ({ fetch: cloudFetchMock }))

import {
  SETUP_CHECK_SEEN_KEY,
  SPEED_TEST_BYTES,
  SPEED_TEST_URL,
  evaluateInboundCheck,
  evaluateStorageCheck,
  markSetupCheckSeen,
  measureConnectionSpeed,
  readSetupCheckSeen,
  shouldOfferSetupCheck,
} from '../../src/torrent/setup-check'

const makeStorage = () => {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    map,
  }
}

afterEach(() => {
  cloudFetchMock.mockReset()
  vi.restoreAllMocks()
})

describe('setup check persistence and offer gating', () => {
  it('persists dismissal flag in storage', () => {
    const store = makeStorage()
    expect(readSetupCheckSeen(store)).toBe(false)
    markSetupCheckSeen(store)
    expect(store.map.get(SETUP_CHECK_SEEN_KEY)).toBe('1')
    expect(readSetupCheckSeen(store)).toBe(true)
  })

  it('only offers on an empty, unseen, unframed first visit without direct launches or errors', () => {
    const base = {
      listRead: true,
      torrentCount: 0,
      firstVisit: true,
      seen: false,
      framed: false,
      storageUnavailable: false,
      workerError: null,
      hasDirectLaunch: false,
    }
    expect(shouldOfferSetupCheck(base)).toBe(true)
    expect(shouldOfferSetupCheck({ ...base, listRead: false })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, torrentCount: 1 })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, firstVisit: false })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, seen: true })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, framed: true })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, storageUnavailable: true })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, workerError: 'boom' })).toBe(false)
    expect(shouldOfferSetupCheck({ ...base, hasDirectLaunch: true })).toBe(false)
  })
})

describe('evaluateStorageCheck', () => {
  const persist = { persisted: false, permission: 'prompt' as const, attempted: false, granted: null }

  it('reports unavailable when storage cannot run', () => {
    expect(evaluateStorageCheck({
      storageUnavailable: true,
      storage: null,
      persist,
      folderSupported: false,
      folderPermitted: false,
    })).toMatchObject({ tone: 'error', kind: 'unavailable', persisted: false })
  })

  it('reports checking while quota estimate is pending', () => {
    expect(evaluateStorageCheck({
      storageUnavailable: false,
      storage: null,
      persist,
      folderSupported: true,
      folderName: 'Downloads',
      folderPermitted: false,
    })).toMatchObject({ tone: 'pending', kind: 'checking', folderName: 'Downloads', folderPermitted: false })
  })

  it('flags low free room under 2 GB and reports healthy room above it', () => {
    const low = evaluateStorageCheck({
      storageUnavailable: false,
      storage: { usedBytes: 8_500_000_000, limitBytes: 10_000_000_000 },
      persist,
      folderSupported: true,
      folderName: 'Videos',
      folderPermitted: true,
    })
    expect(low).toMatchObject({ tone: 'warn', kind: 'low', freeBytes: 1_500_000_000, folderName: 'Videos', folderPermitted: true })

    const ok = evaluateStorageCheck({
      storageUnavailable: false,
      storage: { usedBytes: 1_000_000_000, limitBytes: 10_000_000_000 },
      persist: { ...persist, persisted: true },
      folderSupported: false,
      folderName: 'Hidden',
      folderPermitted: true,
    })
    expect(ok).toMatchObject({ tone: 'ok', kind: 'ok', freeBytes: 9_000_000_000, persisted: true, folderName: undefined })
  })
})

describe('evaluateInboundCheck', () => {
  const baseReachable = {
    listening: {},
    listenFailed: [] as string[],
    inbound: 0,
    inboundByTransport: {},
    lastInbound: null,
    port: 41000,
    portOpen: true,
    listeners: [
      { transport: 'udp' as const, port: 41000, up: true, healing: false, attempts: 0 },
      { transport: 'tcp' as const, port: 41000, up: true, healing: false, attempts: 0 },
    ],
  }

  it('handles direct VPN-off, checking, and no-response states', () => {
    expect(evaluateInboundCheck({ reachable: null, transport: 'direct', settled: true })).toEqual({ tone: 'muted', kind: 'vpn-off' })
    expect(evaluateInboundCheck({ reachable: null, transport: 'relay', settled: false })).toEqual({ tone: 'pending', kind: 'checking' })
    expect(evaluateInboundCheck({ reachable: null, transport: 'relay', settled: true })).toEqual({ tone: 'warn', kind: 'no-response' })
  })

  it('reports failed, unreachable, reconnecting, and closed states', () => {
    expect(evaluateInboundCheck({ reachable: { ...baseReachable, listenFailed: ['refused'] }, transport: 'relay', settled: true })).toEqual({ tone: 'error', kind: 'failed' })
    expect(evaluateInboundCheck({ reachable: { ...baseReachable, port: null }, transport: 'relay', settled: true })).toEqual({ tone: 'warn', kind: 'unreachable' })
    expect(evaluateInboundCheck({
      reachable: { ...baseReachable, portOpen: false, listeners: [{ transport: 'udp', port: 41000, up: false, healing: true, attempts: 1 }] },
      transport: 'relay',
      settled: true,
    })).toEqual({ tone: 'warn', kind: 'reconnecting', port: 41000 })
    expect(evaluateInboundCheck({
      reachable: { ...baseReachable, portOpen: false, listeners: [{ transport: 'udp', port: 41000, up: false, healing: false, attempts: 3 }] },
      transport: 'relay',
      settled: true,
    })).toEqual({ tone: 'error', kind: 'closed', port: 41000 })
  })

  it('distinguishes TCP + UDP, UDP only, and account-gated UDP', () => {
    expect(evaluateInboundCheck({ reachable: baseReachable, transport: 'relay', settled: true })).toEqual({ tone: 'ok', kind: 'tcp-udp', port: 41000 })
    expect(evaluateInboundCheck({
      reachable: { ...baseReachable, listeners: [{ transport: 'udp', port: 41000, up: true, healing: false, attempts: 0 }] },
      transport: 'relay',
      settled: true,
    })).toEqual({ tone: 'ok', kind: 'udp', port: 41000 })
    expect(evaluateInboundCheck({
      reachable: { ...baseReachable, listeners: [{ transport: 'udp', port: 41000, up: true, healing: false, attempts: 0, authRequired: true }] },
      transport: 'relay',
      account: { ready: true, info: null },
      settled: true,
    })).toEqual({ tone: 'warn', kind: 'udp-auth', port: 41000, needsAccount: true })
  })
})

describe('measureConnectionSpeed', () => {
  it('returns offline immediately without calling fetch', async () => {
    const fake = vi.fn<typeof fetch>()
    const res = await measureConnectionSpeed({ transport: 'relay', fetchImpl: fake, online: false })
    expect(res).toEqual({ status: 'offline' })
    expect(fake).not.toHaveBeenCalled()
  })

  it('uses cloudFetch when transport is relay and global fetch when direct', async () => {
    const okRes = (size: number) => new Response(new Uint8Array(size), { status: 200 })
    cloudFetchMock.mockResolvedValueOnce(okRes(0)).mockResolvedValueOnce(okRes(100_000))
    const times = [100, 145, 200, 400]
    const relayRes = await measureConnectionSpeed({ transport: 'relay', online: true, now: () => times.shift() ?? 400 })
    expect(relayRes).toEqual({ status: 'ok', latencyMs: 45, bytesPerSecond: 500_000, bytes: 100_000 })
    expect(cloudFetchMock).toHaveBeenNthCalledWith(1, `${SPEED_TEST_URL}?bytes=0`, expect.objectContaining({ cache: 'no-store' }))
    expect(cloudFetchMock).toHaveBeenNthCalledWith(2, `${SPEED_TEST_URL}?bytes=${SPEED_TEST_BYTES}`, expect.objectContaining({ cache: 'no-store' }))

    const globalSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(okRes(0)).mockResolvedValueOnce(okRes(250_000))
    const directTimes = [0, 30, 50, 300]
    const directRes = await measureConnectionSpeed({ transport: 'direct', online: true, now: () => directTimes.shift() ?? 300 })
    expect(directRes).toEqual({ status: 'ok', latencyMs: 30, bytesPerSecond: 1_000_000, bytes: 250_000 })
    expect(globalSpy).toHaveBeenCalledTimes(2)
  })

  it('returns error on non-ok response or network failure, and propagates caller abort', async () => {
    const bad = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect(await measureConnectionSpeed({ transport: 'relay', fetchImpl: bad, online: true })).toEqual({ status: 'error' })

    const fail = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('network down'))
    expect(await measureConnectionSpeed({ transport: 'relay', fetchImpl: fail, online: true })).toEqual({ status: 'error' })

    const ac = new AbortController()
    const aborting = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      ac.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    await expect(measureConnectionSpeed({ transport: 'relay', fetchImpl: aborting, signal: ac.signal, online: true })).rejects.toThrow()
  })
})
