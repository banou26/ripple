// A magnet added from the question before its file list is known starts as it was asked to: where its files go, in order,
// paused and first in the queue at once, its first and last pieces first when the list comes. All of it is stored with its
// entry. The queue could run nothing sent after the add before the torrent had asked for pieces.
import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const MiB = 1024 * 1024
const [ASKED, PLAIN, LISTED, HELD] = ['a', 'b', 'c', 'd'].map((digit) => digit.repeat(40)) as [string, string, string, string]
const SEQUENTIAL = 4
const magnetOf = (hash: string) => `magnet:?xt=urn:btih:${hash}&dn=Pack`

const engine = vi.hoisted(() => ({ hashes: [] as string[], known: new Set<string>(), log: [] as string[] }))
const store = vi.hoisted(() => new Map<string, unknown>())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const { magnetInfoHash } = await import('../../src/torrent/magnet')
  // two files of 10 pieces each
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 20, totalSize: 20 * MiB, contentSize: 20 * MiB, files: [
    { path: 'Pack/E01.mkv', offset: 0, size: 10 * MiB, pad: false },
    { path: 'Pack/E02.mkv', offset: 10 * MiB, size: 10 * MiB, pad: false },
  ] }
  const told = (handle: number, what: string) => { engine.log.push(`${handle} ${what}`) }
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => engine.hashes.push(magnetInfoHash(magnet)!),
      infohash: (handle: number) => engine.hashes[handle - 1] ?? null,
      infohashV2: () => null,
      status: () => DOWNLOADING,
      files: (handle: number) => (engine.known.has(engine.hashes[handle - 1]!) ? layout : null),
      clearStreamWindow: () => {},
      saveResumeData: async () => new Uint8Array([1]),
      prioritizePieces: (handle: number, map: Uint8Array) => told(handle, `pieces ${[...map].join('')}`),
      setFlags: (handle: number, flags: number, mask: number) => told(handle, `flags ${flags} ${mask}`),
      pauseTorrent: (handle: number) => told(handle, 'pause'),
      resumeTorrent: (handle: number) => told(handle, 'resume'),
      setUploadLimit: (handle: number, limit: number) => told(handle, `upload limit ${limit}`),
      moveInQueue: (handle: number, where: string) => told(handle, `queue ${where}`),
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, sequentialDownload: SEQUENTIAL },
  }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

const list = () => (store.get('ripple:torrents') as Persisted[] | undefined) ?? []
const entry = (hash: string) => list().find((e) => e.infoHash === hash)
const told = (hash: string) => {
  const handle = engine.hashes.indexOf(hash) + 1
  return engine.log.filter((line) => line.startsWith(`${handle} `)).map((line) => line.slice(2))
}
const add = async (message: Record<string, unknown>, hash: string) => {
  rig.send({ type: 'add-magnet', magnet: magnetOf(hash), ...message })
  await vi.waitFor(() => expect(rig.of('added').map((posted) => posted.magnet)).toContain(magnetOf(hash)))
}

it('starts a magnet as it was asked to, before its files are known', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

  await add({ saveTo: 'folder', firstLast: true, sequential: true, paused: true, top: true }, ASKED)
  await add({}, PLAIN)
  await vi.waitFor(() => expect(told(ASKED)).toContain('pause'))
  expect(told(ASKED).slice(0, 2)).toEqual([`flags ${SEQUENTIAL} ${SEQUENTIAL}`, 'queue top'])
  expect(entry(ASKED)).toMatchObject({ started: true, ephemeral: false, paused: true, firstLast: true, switches: SEQUENTIAL, saveTo: 'folder' })

  engine.known.add(ASKED).add(PLAIN)
  await vi.waitFor(() => expect(told(ASKED)).toContainEqual(expect.stringMatching(/^pieces 7+4+7+4+7+$/u)))
  // never in upload mode, in which libtorrent drops every seed as the file list lands
  expect(told(ASKED)).not.toContain('flags 1 1')
  // the control: an add nobody was asked about is told nothing, and runs
  expect(told(PLAIN)).toEqual([])
  expect(entry(PLAIN)).toMatchObject({ paused: false })
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('puts the answers in place of what a row that was not on this device had, and keeps its limit', async () => {
  store.set('ripple:torrents', [...list(), {
    infoHash: LISTED, magnet: magnetOf(LISTED), savePath: `/dl/${LISTED}`, saveTo: 'folder', addedAt: 1, started: false, wantedFiles: [0], firstLast: true,
    switches: SEQUENTIAL, uploadLimit: 1000,
  } satisfies Persisted])
  await add({ firstLast: false, sequential: false, paused: false, top: false }, LISTED)
  await vi.waitFor(() => expect(entry(LISTED)?.started).toBe(true))
  const { wantedFiles, firstLast, switches, saveTo, uploadLimit } = entry(LISTED)!
  expect({ wantedFiles, firstLast, switches: switches || undefined, saveTo, uploadLimit })
    .toEqual({ wantedFiles: undefined, firstLast: undefined, switches: undefined, saveTo: undefined, uploadLimit: 1000 })
  expect(told(LISTED)).toContain('upload limit 1000')
  expect(told(LISTED)).not.toContain(`flags ${SEQUENTIAL} ${SEQUENTIAL}`)
})

it('puts the answers in place of what a film held for the player was set to, and starts it', async () => {
  await add({ ephemeral: true }, HELD)
  const handle = engine.hashes.indexOf(HELD) + 1
  rig.send({ type: 'set-plan', handle, wanted: [0], firstLast: true })
  rig.send({ type: 'pause', handle })
  await vi.waitFor(() => expect(entry(HELD)).toMatchObject({ ephemeral: true, wantedFiles: [0], firstLast: true, paused: true }))
  const before = told(HELD).length

  rig.send({ type: 'add-magnet', magnet: magnetOf(HELD), saveTo: 'folder', firstLast: false, sequential: true, paused: false, top: true })
  await vi.waitFor(() => expect(entry(HELD)).toMatchObject({ ephemeral: false, paused: false, firstLast: false, switches: SEQUENTIAL, saveTo: 'folder' }))
  expect(entry(HELD)?.wantedFiles).toBeUndefined()
  expect(told(HELD).slice(before)).toEqual(expect.arrayContaining([`flags ${SEQUENTIAL} ${SEQUENTIAL}`, 'queue top', 'resume']))
})
