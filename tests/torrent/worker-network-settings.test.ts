import { expect, it, vi } from 'vitest'

import { LIST_KEY } from '../../src/torrent/library'
import { NETWORK_SETTINGS_KEY } from '../../src/torrent/network-settings'
import { installWorkerGlobals } from '../utils/worker-rig'

const FLAGS = vi.hoisted(() => ({
  uploadMode: 1 << 0,
  sequentialDownload: 1 << 1,
  disableDht: 1 << 2,
  disablePex: 1 << 3,
  superSeeding: 1 << 4,
}))

const store = vi.hoisted(() => new Map<string, unknown>())
const engine = vi.hoisted(() => ({
  createOptions: [] as Record<string, unknown>[],
  dhtCalls: [] as boolean[],
  flagCalls: [] as { handle: number, flags: number, mask: number }[],
}))

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async (options: Record<string, unknown>) => {
      engine.createOptions.push(options)
      return fakeSession({
        addMagnet: () => 1,
        setDhtEnabled: (on: boolean) => { engine.dhtCalls.push(on) },
        setFlags: (handle: number, flags: number, mask: number) => {
          engine.flagCalls.push({ handle, flags, mask })
        },
        status: () => ({
          state: 3, progress: 0, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0,
          etaSeconds: -1, totalDownload: 0, totalUpload: 0, totalWanted: 0, totalDone: 0,
          paused: false, flags: 0, queuePosition: -1, activeSeconds: 0, seedingSeconds: 0,
          allTimeDownload: 0, allTimeUpload: 0, wasted: 0, swarmSeeds: -1, swarmPeers: -1,
          numConnections: 0, connectionsLimit: 500, availability: -1, completedAt: 0,
          lastSeenComplete: 0, hadIncoming: false, savePath: '/dl',
        }),
      })
    },
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: FLAGS,
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

const settle = async (check: () => void, stepMs = 50, steps = 40) => {
  let lastErr: unknown
  for (let i = 0; i < steps; i++) {
    try { check(); return } catch (err) { lastErr = err }
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw lastErr
}

it('passes enableDht: false on boot, enforces global flags live, and preserves per-torrent switches when cleared', async () => {
  vi.useFakeTimers()
  try {
    store.set(NETWORK_SETTINGS_KEY, { disableDht: true, disablePex: true })
    store.set(LIST_KEY, [{
      infoHash: 'a'.repeat(40),
      magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
      savePath: `/dl/${'a'.repeat(40)}`,
      addedAt: 1,
      started: true,
      switches: FLAGS.disablePex,
    }])

    await import('../../src/torrent/worker')
    await settle(() => expect(rig.of('ready')).toHaveLength(1), 10)

    expect(engine.createOptions[0]?.enableDht).toBe(false)
    expect(engine.dhtCalls).toEqual([false])
    expect(engine.flagCalls.some((c) => c.handle === 1 && (c.flags & FLAGS.disableDht) !== 0 && (c.flags & FLAGS.disablePex) !== 0)).toBe(true)

    engine.flagCalls.length = 0
    engine.dhtCalls.length = 0
    rig.send({ type: 'set-network-settings', settings: { disableDht: false, disablePex: false } })
    await settle(() => {
      expect(store.get(NETWORK_SETTINGS_KEY)).toEqual({ disableDht: false, disablePex: false })
      expect(engine.dhtCalls).toEqual([true])
      expect(engine.flagCalls.some((c) =>
        c.handle === 1
        && c.mask === (FLAGS.disableDht | FLAGS.disablePex)
        && c.flags === FLAGS.disablePex
      )).toBe(true)
    }, 0, 20)

    // Attempting to clear disablePex while global disablePex is on keeps effective disablePex on, without losing own bit.
    rig.send({ type: 'set-network-settings', settings: { disableDht: false, disablePex: true } })
    await settle(() => expect(store.get(NETWORK_SETTINGS_KEY)).toEqual({ disableDht: false, disablePex: true }), 0, 20)
    engine.flagCalls.length = 0
    rig.send({ type: 'set-flags', handle: 1, flags: 0, mask: FLAGS.disablePex })
    await settle(() => {
      expect(engine.flagCalls.some((c) =>
        c.handle === 1
        && (c.mask & FLAGS.disablePex) !== 0
        && (c.flags & FLAGS.disablePex) !== 0
      )).toBe(true)
    }, 0, 20)

    // Turning global disablePex back off reveals the torrent's own cleared disablePex flag.
    engine.flagCalls.length = 0
    rig.send({ type: 'set-network-settings', settings: { disableDht: false, disablePex: false } })
    await settle(() => {
      expect(engine.flagCalls.some((c) =>
        c.handle === 1
        && c.mask === (FLAGS.disableDht | FLAGS.disablePex)
        && c.flags === 0
      )).toBe(true)
    }, 0, 20)

    expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
