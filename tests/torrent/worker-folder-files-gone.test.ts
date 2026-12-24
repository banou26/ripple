import type { StorageBackend } from 'libtorrent-wasm/types'
import type { TorrentSnapshot } from '../../src/torrent/client'
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { personFolder } from '../utils/person-folder'
import { installWorkerGlobals, sessions } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

/**
 * A torrent kept in the person's folder with any of its files deleted outside Ripple, or cut short, goes to "Files
 * missing" once every folder it may be in is allowed again, and never before. A folder takes no writes, so one with part
 * of its files gone could never get the rest back there.
 *
 * The engine restores a saved state without asking the storage anything (`no_verify_files`): measured on
 * libtorrent-wasm 0.3.28 in node, 2026-11-16, a torrent whose files were gone came back seeding at progress 1 with no
 * check asked. And until the page offers the folders, a file that is not there and a folder not allowed yet read the
 * same, so nothing may be given up at restore.
 *
 * One moved there has no saved state until its files were hashed again. Ripple closed before that, the next visit starts
 * that check before the folder is allowed: the first read is refused, and the engine leaves the torrent paused with the
 * error in the middle of its check, which nothing started again (libtorrent-wasm 0.3.36, node, 2026-12-22).
 *
 * Nor does the engine see that a file was written to meanwhile, and it would give a peer whatever that one holds.
 *
 * The cases run in order on one worker (one import per file, see worker-rig), each from where the last left it.
 */

const GONE = 'a'.repeat(40)
const KEPT = 'b'.repeat(40)
const REFUSED = 'c'.repeat(40)
const PARTIAL = 'd'.repeat(40)
const SHORT = 'e'.repeat(40)
const PADDED = 'f'.repeat(40)
const CUT = '1'.repeat(40)
const CUT_GONE = '2'.repeat(40)
const EDITED = '3'.repeat(40)
const LAYOUTS: Record<string, { path: string, size: number, pad?: boolean }[]> = {
  [GONE]: [{ path: 'Gone/ep1.mkv', size: 50_100 }, { path: 'Gone/ep2.mkv', size: 50_200 }],
  [KEPT]: [{ path: 'Kept/film.mkv', size: 80_000 }],
  [REFUSED]: [{ path: 'Refused/film.mkv', size: 80_100 }],
  [PARTIAL]: [{ path: 'Partial/ep1.mkv', size: 50_000 }, { path: 'Partial/ep2.mkv', size: 50_000 }],
  [SHORT]: [{ path: 'Short/film.mkv', size: 80_200 }],
  // a hybrid's pad is in the engine's list and in no folder
  [PADDED]: [{ path: 'Padded/ep1.mkv', size: 30_000 }, { path: 'Padded/.pad/2768', size: 2_768, pad: true }, { path: 'Padded/ep2.mkv', size: 30_000 }],
  [CUT]: [{ path: 'Cut/film.mkv', size: 80_300 }],
  [CUT_GONE]: [{ path: 'CutGone/film.mkv', size: 80_400 }],
  [EDITED]: [{ path: 'Edited/film.mkv', size: 80_500 }],
}
const GIVEN_UP = [GONE, PARTIAL, SHORT, CUT_GONE]
const KEPT_ALL = [KEPT, REFUSED, PADDED, CUT, EDITED]
// closed while their files were checked, so with no saved state
const UNSAVED = [CUT, CUT_GONE]
const saved = (infoHash: string) => !UNSAVED.includes(infoHash)
// what the engine reports of a torrent restored from a saved state, whatever is on disk
const SEEDING = {
  state: 5, paused: false, autoManaged: true, errorCode: 0, totalDone: 1, downloadRate: 0, numPeers: 0, progress: 1,
  activeSeconds: 0, seedingSeconds: 0, allTimeDownload: 0, allTimeUpload: 0, wasted: 0,
}
// and of one whose check could not read a file
const CHECK_STOPPED = { ...SEEDING, state: 1, paused: true, autoManaged: false, errorCode: 5, error: 'I/O error', totalDone: 0, progress: 0 }

const store = vi.hoisted(() => new Map<string, unknown>())
const handleOf = vi.hoisted(() => new Map<string, number>())
const resumed = vi.hoisted(() => [] as number[])
const engine = vi.hoisted(() => ({ storage: null as StorageBackend | null }))
// the engine numbers its storages apart from its handles (handle 1 had storage 2 on libtorrent-wasm 0.3.28)
const storageOf = (h: number) => h + 100

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  const hashOf = (h: number) => [...handleOf].find(([, id]) => id === h)?.[0]
  const add = (storage: StorageBackend) => (_bytes: Uint8Array, savePath: string) => {
    const hash = savePath.slice(-40)
    const h = handleOf.size + 1
    handleOf.set(hash, h)
    void storage.onNewStorage(storageOf(h), savePath, LAYOUTS[hash]!)
    return h
  }
  return {
    createSession: async ({ storage }: { storage: StorageBackend }) => (engine.storage = storage) && fakeSession({
      addTorrentWithResume: add(storage),
      addTorrentFile: add(storage),
      status: (h: number) => (hashOf(h) ? (saved(hashOf(h)!) ? SEEDING : CHECK_STOPPED) : null),
      files: (h: number) => {
        const files = LAYOUTS[hashOf(h)!]
        if (!files) return null
        let offset = 0
        const placed = files.map((f) => ({ ...f, offset: (offset += f.size) - f.size, pad: f.pad === true }))
        return { storageIndex: storageOf(h), pieceLength: 16_384, numPieces: 12, totalSize: offset, contentSize: offset, files: placed }
      },
      saveResumeData: async () => new Uint8Array([9]),
      pauseTorrent: () => {},
      resumeTorrent: (h: number) => { resumed.push(h) },
      forceRecheck: () => {},
      clearStreamWindow: () => {},
      prioritizePieces: () => {},
      setSequential: () => {},
    }),
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('idb-keyval', () => {
  store.set('ripple:torrents', Object.keys(LAYOUTS).map((infoHash): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/native/' + infoHash, saveTo: 'folder',
    addedAt: 1, lastUsedAt: 1, started: true, paused: false, ephemeral: false,
  })))
  for (const infoHash of Object.keys(LAYOUTS)) store.set((saved(infoHash) ? 'ripple:resume:' : 'ripple:torrent:') + infoHash, new Uint8Array([1]))
  // when each was last written as its pieces were checked: now that is 0 for both
  store.set('ripple:written:' + PADDED, { 0: 0 })
  store.set('ripple:written:' + EDITED, { 0: 5 })
  return {
    // copies, as the browser's database gives and takes
    get: async (key: string) => structuredClone(store.get(key)),
    set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

/** What `set-folders` offers: a folder with files of these sizes. */
const folderOf = (sizes: Record<string, number> = {}) => {
  const folder = personFolder(Object.fromEntries(Object.entries(sizes).map(([path, size]) => [path, new Uint8Array(size)])))
  folder.refuses = (path) => (path.startsWith('Refused') ? 'NotAllowedError' : undefined)
  return folder.handle
}

const entryOf = (infoHash: string) => (store.get('ripple:torrents') as Persisted[]).find((e) => e.infoHash === infoHash)
const pumps = (n: number) => new Promise((resolve) => setTimeout(resolve, n * 500 + 100))
const removed = () => [...sessions[0]!.removed].sort((x, y) => x - y)
const handlesOf = (hashes: string[]) => hashes.map((infoHash) => handleOf.get(infoHash)!).sort((x, y) => x - y)

it('keeps every folder torrent and its saved state while the folder is not allowed yet', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  await pumps(3)
  expect(removed()).toEqual([])
  for (const infoHash of [...GIVEN_UP, ...KEPT_ALL]) {
    expect(store.has('ripple:resume:' + infoHash), infoHash).toBe(saved(infoHash))
    expect(entryOf(infoHash), infoHash).toMatchObject({ started: true, savePath: '/native/' + infoHash })
  }
}, 20_000)

it('says what stopped a check that could not read the folder', async () => {
  // past the 10 s a torrent just added is left alone
  const now = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => now() + 11_000)
  const retry = () => (rig.of('state').at(-1)!.torrents as TorrentSnapshot[]).find((t) => t.handle === handleOf.get(CUT))!.recovery
  await vi.waitFor(() => expect(retry()).toMatchObject({ reason: 'stopped', message: 'I/O error' }), { timeout: 2_000 })
  expect(resumed).toEqual([])
}, 20_000)

it('gives up none in a folder while another is not allowed yet, nor on the word of an older page', async () => {
  rig.send({ type: 'set-folders', folders: [folderOf()], waiting: true })
  await pumps(2)
  rig.send({ type: 'set-folder', folder: folderOf() })
  await pumps(2)
  expect(removed()).toEqual([])
}, 20_000)

it('gives up one with any file gone or short once the folders are allowed, and keeps one whole or unreadable', async () => {
  resumed.length = 0
  rig.send({
    type: 'set-folders',
    folders: [folderOf(), folderOf({
      'Kept/film.mkv': 80_000, 'Partial/ep1.mkv': 50_000, 'Short/film.mkv': 40_000, 'Padded/ep1.mkv': 30_000, 'Padded/ep2.mkv': 30_000,
      'Cut/film.mkv': 80_300, 'Edited/film.mkv': 80_500,
    })],
    waiting: false,
  })
  // well before its next retry, which comes 5 s after the row said why
  await vi.waitFor(() => expect(resumed).toContain(handleOf.get(CUT)), { timeout: 2_000 })
  for (const infoHash of GIVEN_UP) await vi.waitFor(() => expect(entryOf(infoHash)?.started, infoHash).toBe(false), { timeout: 5_000 })
  // Files missing, with nothing claimed of a disk that lacks it, and a Download that fetches into browser storage
  for (const infoHash of GIVEN_UP) {
    expect(store.has('ripple:resume:' + infoHash), infoHash).toBe(false)
    expect(entryOf(infoHash), infoHash).toMatchObject({ savePath: '/native/' + infoHash, saveTo: 'folder' })
  }
  expect(removed()).toEqual(handlesOf(GIVEN_UP))
  await pumps(2)
  expect(removed()).toEqual(handlesOf(GIVEN_UP))
  for (const infoHash of KEPT_ALL) {
    expect(store.has('ripple:resume:' + infoHash), infoHash).toBe(saved(infoHash))
    expect(entryOf(infoHash), infoHash).toMatchObject({ started: true, savePath: '/native/' + infoHash })
  }
}, 20_000)

it('asks once per restore, so a folder offered later that holds none of them gives up nothing', async () => {
  rig.send({ type: 'set-folders', folders: [], waiting: true })
  rig.send({ type: 'set-folders', folders: [folderOf()], waiting: false })
  await pumps(3)
  expect(removed()).toEqual(handlesOf(GIVEN_UP))
  for (const infoHash of KEPT_ALL) expect(entryOf(infoHash)?.started, infoHash).toBe(true)
  expect(rig.of('worker-error')).toEqual([])
}, 20_000)

it('looks again when the person has one checked again', async () => {
  rig.send({ type: 'recheck', handle: handleOf.get(KEPT) })
  await vi.waitFor(() => expect(entryOf(KEPT)).toMatchObject({ started: false, savePath: '/native/' + KEPT, saveTo: 'folder' }), { timeout: 5_000 })
  await pumps(2)
  expect(removed()).toEqual(handlesOf([...GIVEN_UP, KEPT]))
}, 20_000)

it('gives nobody a byte of a film written to while Ripple was closed, and has it checked again', async () => {
  rig.send({ type: 'set-folders', folders: [folderOf({ 'Padded/ep1.mkv': 30_000, 'Padded/ep2.mkv': 30_000, 'Edited/film.mkv': 80_500 })], waiting: false })
  await pumps(1)
  const read = (infoHash: string, file = 0) => Promise.resolve(engine.storage!.read(storageOf(handleOf.get(infoHash)!), file, 0, 16))
  expect(await read(PADDED)).toEqual(new Uint8Array(16))
  // one it had no time of, as from a version before, is taken as it is and kept for the next visit
  expect(await read(PADDED, 2)).toEqual(new Uint8Array(16))
  await vi.waitFor(() => expect(store.get('ripple:written:' + PADDED)).toEqual({ 0: 0, 2: 0 }), { timeout: 5_000 })
  await expect(read(EDITED)).rejects.toThrow(/written since/)
  await vi.waitFor(() => expect(removed()).toEqual(handlesOf([...GIVEN_UP, KEPT, EDITED])), { timeout: 5_000 })
  // added again with no saved state, which is a check of all of it
  expect(store.has('ripple:resume:' + EDITED)).toBe(false)
  expect(entryOf(EDITED)).toMatchObject({ started: true, savePath: '/native/' + EDITED })
}, 20_000)
