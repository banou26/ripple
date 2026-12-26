// A storage with no room left refuses the list's writes too, which is just when a person removes something to make room.
import type { Persisted, Removal } from '../../src/torrent/library'

import { beforeEach, expect, it, vi } from 'vitest'

import { DOWNLOADING, installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

const GiB = 1024 ** 3
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 100 * GiB, quota: 110 * GiB }) })
const browser = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  /** Refuses every write as it is committed, and still lets a key go, as Chromium does. */
  full: false,
  deleteMs: 0,
  /** The torrents whose files are known, and those the browser had no room for, by handle. */
  named: new Set<number>(),
  stopped: new Set<number>(),
  resumed: [] as { handle: number, at: number }[],
  /** What the engine's storage says once the files of a removed torrent are gone, and what the test makes of it. */
  freed: () => {},
  gone: () => {},
}))
const commit = (key: string, value: unknown) => {
  if (browser.full) throw new DOMException('The current transaction exceeded its quota limitations.', 'QuotaExceededError')
  browser.store.set(key, structuredClone(value))
}

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => fakeSession({
      status: (h: number) => ({ ...DOWNLOADING, ...(browser.stopped.has(h) ? { paused: true, autoManaged: false, errorCode: 5, error: 'I/O error' } : {}) }),
      files: (h: number) => (browser.named.has(h)
        ? { storageIndex: h, pieceLength: 1 << 20, numPieces: 1024, totalSize: GiB, contentSize: GiB, files: [{ path: `film ${h}.mkv`, offset: 0, size: GiB, pad: false }] }
        : null),
      resumeTorrent: (handle: number) => { browser.resumed.push({ handle, at: Date.now() }) },
      removeTorrent: () => { setTimeout(() => { browser.gone(); browser.freed() }, 100) },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, autoManaged: 64 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: (...given: unknown[]) => {
    browser.freed = given.at(-1) as () => void
    return { usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: (id: number) => (browser.stopped.has(id) ? 0 : undefined) }
  },
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => structuredClone(browser.store.get(key)),
  set: async (key: string, value: unknown) => { commit(key, value) },
  del: async (key: string) => {
    if (browser.deleteMs) await new Promise((resolve) => setTimeout(resolve, browser.deleteMs))
    browser.store.delete(key)
  },
  update: async (key: string, fn: (prev: unknown) => unknown) => { commit(key, fn(structuredClone(browser.store.get(key)))) },
}))

const kept = () => (browser.store.get('ripple:torrents') ?? []) as Persisted[]
const told = () => (rig.of('list').at(-1)?.list ?? []) as Persisted[]
const add = async (letter: string) => {
  const before = rig.of('added').length
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + letter.repeat(40) })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(before + 1))
  return rig.of('added').at(-1)!.handle as number
}
const hashes = (list: Persisted[]) => list.map((e) => e.infoHash[0]).join('')

beforeEach(async () => {
  Object.assign(browser, { full: false, deleteMs: 0, resumed: [], gone: () => {} })
  browser.stopped.clear()
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'clear-list' })
  await vi.waitFor(() => expect(kept()).toEqual([]))
})

it('holds what a person removes and pauses, and writes it down once there is room', async () => {
  const gone = await add('a'), stays = await add('b')
  expect(hashes(kept())).toBe('ab')

  browser.full = true
  rig.send({ type: 'remove', handle: gone, deleteFiles: true })
  rig.send({ type: 'pause', handle: stays })
  await vi.waitFor(() => expect(told().map((e) => [e.infoHash[0], e.paused])).toEqual([['b', true]]))
  await new Promise((resolve) => setTimeout(resolve, 10_000))
  expect(hashes(kept()), 'the control: nothing could be written').toBe('ab')
  expect(hashes(told())).toBe('b')

  browser.full = false
  await vi.waitFor(() => expect(kept().map((e) => [e.infoHash[0], e.paused])).toEqual([['b', true]]), { timeout: 3_000 })
  // the account hears of it from this, or its copy of the list would bring the torrent back
  await vi.waitFor(() => expect((browser.store.get('ripple:removed') as Removal[]).map((r) => r.infoHash[0])).toEqual(['a']))
})

it('writes a removal down as soon as its files are gone, as a page is soon closed', async () => {
  const goes = await add('g')
  await add('h')
  browser.full = true
  browser.gone = () => { browser.full = false }
  rig.send({ type: 'remove', handle: goes, deleteFiles: true })
  await vi.waitFor(() => expect(hashes(kept())).toBe('h'), { timeout: 500 })
})

it('never tells a tab an older list after a newer one', async () => {
  const gone = await add('c'), stays = await add('d')
  // forgetting a torrent takes a while, in which the other one's name comes in
  browser.deleteMs = 600
  rig.send({ type: 'remove', handle: gone, deleteFiles: true })
  browser.named.add(stays)
  await vi.waitFor(() => expect(kept().map((e) => e.name)).toEqual([`film ${stays}.mkv`]), { timeout: 5_000 })
  await new Promise((resolve) => setTimeout(resolve, 10_000))
  expect(told().map((e) => e.name)).toEqual([`film ${stays}.mkv`])
})

it('goes on with what stopped for want of room a second after something was removed', async () => {
  const goes = await add('e'), stopped = await add('f')
  browser.named.add(stopped)
  browser.stopped.add(stopped)
  const tries = () => browser.resumed.filter((r) => r.handle === stopped)
  // the tries of its own are minutes apart by then
  await new Promise((resolve) => setTimeout(resolve, 300_000))
  const before = tries().length, at = Date.now()
  rig.send({ type: 'remove', handle: goes, deleteFiles: true })
  await vi.waitFor(() => expect(tries().length).toBeGreaterThan(before), { timeout: 5_000 })
  expect(tries()[before]!.at - at).toBeLessThan(2_500)
}, 20_000)
