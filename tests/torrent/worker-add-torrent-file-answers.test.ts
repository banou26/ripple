// A .torrent added from the add dialog starts as it was asked to, held until then: its left-out files skipped, in order,
// paused, first in the queue, and all of it stored with its entry. The handle exists only once this add runs, so nothing
// sent after it could do this, and an add with no answers is left as it always was.
import type { Persisted } from '../../src/torrent/library'

import { readFileSync } from 'node:fs'

import { expect, it, vi } from 'vitest'

import { magnetInfoHash } from '../../src/torrent/magnet'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { installWorkerGlobals } from '../utils/worker-rig'
import { REFERENCE_CASES } from './reference-torrents'

const MiB = 1024 * 1024
const ASKED = 'a'.repeat(40)
const PLAIN = 'b'.repeat(40)
const STOPPED = 'c'.repeat(40)
const SINTEL = '08ada5a7a6183aae1e09d831df6748d566095a10'
const LISTED = 'd'.repeat(40)
const NAMED = 'e'.repeat(40)
const OTHER = 'f'.repeat(40)
const LATE = '1'.repeat(40)
const SEQUENTIAL = 4

// what the engine was told, by handle
const log = vi.hoisted(() => [] as string[])
const store = vi.hoisted(() => new Map<string, unknown>())
// what the engine reads of a file the page cannot, once it has
const read = vi.hoisted(() => ({ hash: null as string | null }))

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  // two files of 10 pieces each
  const layout = { storageIndex: 0, pieceLength: MiB, numPieces: 20, totalSize: 20 * MiB, contentSize: 20 * MiB, files: [
    { path: 'Pack/E01.mkv', offset: 0, size: 10 * MiB, pad: false },
    { path: 'Pack/E02.mkv', offset: 10 * MiB, size: 10 * MiB, pad: false },
  ] }
  return {
    createSession: async () => fakeSession({
      // handles count from 1, so each add answers with its own hash on the first poll
      infohash: (handle: number) => [ASKED, PLAIN, STOPPED, SINTEL, LISTED, NAMED, OTHER, 'f7fdff7fdf'.repeat(4)][handle - 1] ?? read.hash,
      infohashV2: () => null,
      status: () => DOWNLOADING,
      files: () => layout,
      clearStreamWindow: () => {},
      saveResumeData: async () => new Uint8Array([1]),
      prioritizePieces: (handle: number, map: Uint8Array) => { log.push(`${handle} pieces ${[...map].join('')}`) },
      setFlags: (handle: number, flags: number, mask: number) => { log.push(`${handle} flags ${flags} ${mask}`) },
      pauseTorrent: (handle: number) => { log.push(`${handle} pause`) },
      resumeTorrent: (handle: number) => { log.push(`${handle} resume`) },
      setUploadLimit: (handle: number, limit: number) => { log.push(`${handle} upload limit ${limit}`) },
      moveInQueue: (handle: number, where: string) => { log.push(`${handle} queue ${where}`) },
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

const entry = (hash: string) => (store.get('ripple:torrents') as Persisted[] | undefined)?.find((e) => e.infoHash === hash)
const told = (handle: number) => log.filter((line) => line.startsWith(`${handle} `)).map((line) => line.slice(2))

it('skips the files left out, in order, paused and first in the queue, as stored with its entry', async () => {
  // listed with another choice, and not on this device: the answers win over it
  store.set('ripple:torrents', [{ infoHash: ASKED, magnet: 'magnet:?xt=urn:btih:' + ASKED, savePath: '/dl', addedAt: 1, started: false, wantedFiles: [1] }] satisfies Persisted[])
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([1]), wanted: [0], firstLast: true, sequential: true, paused: true, top: true })
  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([2]) })
  // every file wanted, only not started
  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([3]), firstLast: false, sequential: false, paused: true, top: false })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(3))
  await vi.waitFor(() => expect(told(1)).toContainEqual(expect.stringMatching(/^pieces 7+4+7+0{10}$/u)))
  await vi.waitFor(() => expect(told(1)).toContain('pause'))
  await vi.waitFor(() => expect(told(3)).toContain('pause'))

  // held in upload mode from the add until the pump has written the plan, then let go
  expect(told(1)[0]).toBe('flags 1 1')
  await vi.waitFor(() => expect(told(1)).toContain('flags 0 1'))
  expect(told(1).indexOf('flags 0 1')).toBeGreaterThan(told(1).findIndex((line) => line.startsWith('pieces')))
  expect(told(3).slice(0, 3)).toEqual(['flags 1 1', 'flags 0 1', 'pause'])
  expect(entry(STOPPED)).toMatchObject({ paused: true })
  expect(entry(STOPPED)?.wantedFiles).toBeUndefined()
  expect(told(2)).not.toContain('flags 1 1')
  expect(told(1)).toContain('queue top')
  // told at the add, and again by the pump, whose clear of the stream window turns it off
  expect(told(1).indexOf(`flags ${SEQUENTIAL} ${SEQUENTIAL}`)).toBe(1)
  expect(told(1).lastIndexOf(`flags ${SEQUENTIAL} ${SEQUENTIAL}`)).toBeGreaterThan(told(1).indexOf('queue top'))
  expect(entry(ASKED)).toMatchObject({ wantedFiles: [0], firstLast: true, paused: true, switches: SEQUENTIAL })
  // the control: an add with no answers is written nothing of them, and runs
  expect(told(2).filter((line) => !line.startsWith('flags 0 1'))).toEqual([])
  expect(entry(PLAIN)).toMatchObject({ paused: false })
  expect(entry(PLAIN)?.wantedFiles).toBeUndefined()
  expect([...rig.of('worker-error'), ...rig.of('error')]).toEqual([])
})

it('puts the answers in place of what a temporary one was set to, and starts it', async () => {
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${SINTEL}&dn=Sintel`, ephemeral: true })
  await vi.waitFor(() => expect(entry(SINTEL)?.ephemeral).toBe(true))
  rig.send({ type: 'set-plan', handle: 4, wanted: [0], firstLast: true })
  rig.send({ type: 'pause', handle: 4 })
  await vi.waitFor(() => expect(entry(SINTEL)).toMatchObject({ wantedFiles: [0], firstLast: true, paused: true }))
  const before = told(4).length

  const bytes = new Uint8Array(readFileSync(new URL('../../src/assets/sintel.torrent', import.meta.url)))
  rig.send({ type: 'add-torrent-file', bytes, firstLast: false, sequential: false, paused: false, top: false })
  await vi.waitFor(() => expect(entry(SINTEL)).toMatchObject({ ephemeral: false, paused: false, firstLast: false }))
  expect(entry(SINTEL)?.wantedFiles).toBeUndefined()
  expect(told(4).slice(before)).toEqual(expect.arrayContaining([`pieces ${'4'.repeat(20)}`, `flags 0 ${SEQUENTIAL}`, 'resume']))
})

it('lists a row that was not on this device where the engine saves it, with every file and its own magnet and limit', async () => {
  const magnet = `magnet:?xt=urn:btih:${LISTED}&dn=Listed`
  store.set('ripple:torrents', [
    ...store.get('ripple:torrents') as Persisted[],
    { infoHash: LISTED, magnet, savePath: `/cache/${LISTED}`, saveTo: 'folder', addedAt: 1, started: false, wantedFiles: [0], switches: SEQUENTIAL, uploadLimit: 1000 },
  ])
  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([5]), savePath: `/dl/${LISTED}`, firstLast: false })
  await vi.waitFor(() => expect(entry(LISTED)?.started).toBe(true))
  expect(entry(LISTED)).toMatchObject({ savePath: `/dl/${LISTED}`, magnet })
  expect(entry(LISTED)?.wantedFiles).toBeUndefined()
  expect(entry(LISTED)?.saveTo, 'answered with the default place').toBeUndefined()
  expect(entry(LISTED)?.switches, 'answered with no order').toBeFalsy()
  expect(told(5)).not.toContain(`flags ${SEQUENTIAL} ${SEQUENTIAL}`)
  expect(told(5)).toContain('upload limit 1000')
})

it('lists a .torrent under the magnet it was asked about by, unless that names another torrent', async () => {
  const listedAs = async (hash: string, bytes: number, magnet: string) => {
    rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([bytes]), savePath: `/dl/${hash}`, magnet })
    return vi.waitFor(() => { expect(entry(hash)).toBeDefined(); return entry(hash)!.magnet })
  }
  const asked = `magnet:?xt=urn:btih:${NAMED}&dn=Named&tr=udp%3A%2F%2Ftracker.example%3A1337`
  expect(await listedAs(NAMED, 6, asked)).toBe(asked)
  expect(await listedAs(OTHER, 7, asked)).toBe(`magnet:?xt=urn:btih:${OTHER}`)
  // the page finds a torrent's entry by the hash its magnet names, so a base32 one is listed by that spelling
  const base32 = `magnet:?xt=urn:btih:${'67'.repeat(16)}&dn=Base32`
  expect(await listedAs('67'.repeat(16), 8, base32)).toBe(base32)
})

it('keeps the files chosen for a temporary one when its .torrent comes with no answers', async () => {
  const bytes = new Uint8Array(Buffer.from(REFERENCE_CASES[0]!.torrents.v1, 'base64'))
  const hash = magnetInfoHash((await readTorrentFile(bytes))!.magnet)!
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${hash}`, ephemeral: true })
  await vi.waitFor(() => expect(entry(hash)?.ephemeral).toBe(true))
  rig.send({ type: 'set-plan', handle: rig.of('added').at(-1)!.handle, wanted: [0], firstLast: false })
  await vi.waitFor(() => expect(entry(hash)?.wantedFiles).toEqual([0]))
  rig.send({ type: 'add-torrent-file', bytes })
  await vi.waitFor(() => expect(entry(hash)?.ephemeral).toBe(false))
  expect(entry(hash)?.wantedFiles).toEqual([0])
})

it('keeps a Pause pressed while the engine still reads the file', async () => {
  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array([10]) })
  await vi.waitFor(() => expect(rig.of('state').at(-1)?.torrents).toContainEqual(expect.objectContaining({ handle: 10 })))
  rig.send({ type: 'pause', handle: 10 })
  await vi.waitFor(() => expect(log).toContain('10 pause'))
  expect(entry(LATE)).toBeUndefined()
  read.hash = LATE
  await vi.waitFor(() => expect(entry(LATE)).toMatchObject({ paused: true }))
})
