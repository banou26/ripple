// A torrent's lifetime totals carry on through every way it joins the engine again, take a higher figure another device
// synced, and what is shown of this session is the part it added to them.
import type { TorrentSnapshot } from '../../src/torrent/client'
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { snapshotToTorrent } from '../../src/torrent/use-torrents'
import { installWorkerGlobals } from '../utils/worker-rig'

const HOUR = 3600
const [RUNNING, MOVED, MISSING, READDED, MAGNET] = ['1', '2', '3', '4', '5'].map((c) => c.repeat(40)) as [string, string, string, string, string]
const engine = vi.hoisted(() => ({ joined: new Map<number, number>(), added: [] as string[] }))
const store = vi.hoisted(() => new Map<string, unknown>())

vi.useFakeTimers()
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const add = (infoHash: string) => { engine.added.push(infoHash); engine.joined.set(engine.added.length, Date.now()); return engine.added.length }
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => add(magnet.slice(-40)),
      addTorrentFile: (_bytes: Uint8Array, savePath: string) => add(savePath.slice(-40)),
      infohash: (h: number) => engine.added[h - 1],
      infohashV2: () => null,
      // the engine counts from nothing at each add with no resume blob: a second and a megabyte up a second. Its own bytes
      // of the session, the protocol's traffic among them, start over at every resume
      status: (h: number) => {
        const seconds = Math.floor((Date.now() - engine.joined.get(h)!) / 1000)
        return { ...DOWNLOADING, state: 5, activeSeconds: seconds, seedingSeconds: seconds, allTimeUpload: seconds * 1e6, sessionUpload: 70_596 }
      },
      saveResumeData: async () => new Uint8Array(0),
      pauseTorrent: () => {},
      resumeTorrent: () => {},
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, autoManaged: 64 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => {
  store.set('ripple:torrents', ['1', '2', '3', '4', '5'].map((c): Persisted => ({
    infoHash: c.repeat(40), magnet: 'magnet:?xt=urn:btih:' + c.repeat(40), savePath: '/dl/' + c.repeat(40), addedAt: 1, started: c < '3', paused: false,
    activeSeconds: 10 * 3600, seedingSeconds: 9 * 3600, downloaded: 1e9, uploaded: 5e9, wasted: 7,
  })))
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, structuredClone(fn(structuredClone(store.get(key))))) },
  }
})

const shown = (infoHash: string) => (rig.of('state').at(-1)!.torrents as TorrentSnapshot[]).find((t) => t.magnet.includes(infoHash))!
const kept = (infoHash: string) => (store.get('ripple:torrents') as Persisted[]).find((e) => e.infoHash === infoHash)!
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000)

it('goes on from the library after a restore, and counts its time this session from there', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  await seconds(180)
  expect(kept(RUNNING).uploaded).toBeGreaterThan(5e9)
  expect(shown(RUNNING).sessionUptime.activeSeconds, 'started over at a write').toBeGreaterThan(170)
})

it('shows as uploaded this session what was added to the library since, not the count the engine keeps', () => {
  const { allTimeUpload, sessionUpload } = snapshotToTorrent(shown(RUNNING)).stats!
  expect(sessionUpload).toBeGreaterThan(170e6)
  expect(sessionUpload).toBe(allTimeUpload - 5e9)
})

it.each([
  ['a move to the folder', MOVED, { type: 'relocate', infoHash: MOVED, to: 'folder' }],
  ['Download on a row not on this device', MISSING, { type: 'start', infoHash: MISSING }],
  ['its .torrent added again', READDED, { type: 'add-torrent-file', savePath: '/dl/' + READDED, bytes: new Uint8Array([1]) }],
  ['its magnet added again', MAGNET, { type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + MAGNET }],
])('goes on from them through %s', async (_name, infoHash, message) => {
  const before = engine.added.length
  rig.send(message)
  await vi.waitFor(() => expect(engine.added.slice(before)).toEqual([infoHash]))
  await seconds(3)
  expect(shown(infoHash).totals.uploaded).toBeGreaterThanOrEqual(5e9)
  await seconds(60)
  expect(kept(infoHash).uploaded, 'written over with this session alone').toBeGreaterThan(5e9)
})

it('keeps a higher total synced from another device, which is no part of this session', async () => {
  const session = shown(RUNNING).sessionUptime.activeSeconds
  rig.send({ type: 'import-list', list: [{ ...kept(RUNNING), uploaded: 9e9, activeSeconds: 100 * HOUR }], removed: [] })
  await seconds(60)
  expect(kept(RUNNING).uploaded, 'the next write put the lower one back').toBeGreaterThan(9e9)
  expect(shown(RUNNING).totals.uploaded).toBeGreaterThan(9e9)
  expect(shown(RUNNING).sessionUptime.activeSeconds).toBeLessThan(session + 70)
})

it('counts nothing twice as a figure close to its own is synced', async () => {
  for (let i = 0; i < 60 && shown(RUNNING).totals.uploaded - kept(RUNNING).uploaded! < 10e6; i++) await seconds(1)
  const before = shown(RUNNING).totals.uploaded
  rig.send({ type: 'import-list', list: [{ ...kept(RUNNING), uploaded: before - 1e6 }], removed: [] })
  await seconds(1)
  expect(shown(RUNNING).totals.uploaded - before).toBeLessThanOrEqual(2e6)
})

it('goes on being written while each library pass imports what is already here', async () => {
  const before = kept(RUNNING).uploaded!
  for (let i = 0; i < 9; i++) {
    rig.send({ type: 'import-list', list: [kept(RUNNING)], removed: [] })
    await seconds(20)
  }
  expect(kept(RUNNING).uploaded, 'put off at each import').toBeGreaterThan(before + 100e6)
})
