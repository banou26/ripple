// A page asks a person about a magnet from its .torrent, which the engine reads for it. Until the answer nothing anybody
// can see changes: no row, no list and no state about it, and a torrent that already runs goes on as it was.
import type { Persisted } from '../../src/torrent/library'

import { readFileSync } from 'node:fs'

import { expect, it, vi } from 'vitest'

import { LIST_KEY, torrentKey } from '../../src/torrent/library'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { installWorkerGlobals } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

const SINTEL = readFileSync(new URL('../../src/assets/sintel.torrent', import.meta.url))
const SINTEL_HASH = '08ada5a7a6183aae1e09d831df6748d566095a10'
const RESTORED = 'a'.repeat(40)

type Held = { hash: string, path: string, upload: boolean, nth: number }
/** One torrent per hash, as libtorrent has it: an add of one it holds changes nothing, and a hash keeps its handle for good. */
const engine = vi.hoisted(() => ({
  hashes: [] as string[],
  held: new Map<number, { hash: string, path: string, upload: boolean, nth: number }>(),
  adds: 0,
  /** The torrents whose metadata has come. */
  known: new Set<string>(),
  log: [] as string[],
}))
const store = vi.hoisted(() => new Map<string, unknown>())
/** Holds the restore of the library, which reads each torrent's resume data. */
const restoring = vi.hoisted(() => {
  let end = () => {}
  const over = new Promise<void>((resolve) => { end = resolve })
  return { over, end: () => end() }
})

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('../../src/torrent/webrtc-peers', () => ({
  relayPeers: () => { engine.log.push('webrtc'); return { refresh: () => {}, trackers: () => [], close: () => {} } },
}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  const { magnetInfoHash } = await import('../../src/torrent/magnet')
  const add = (hash: string, path: string) => {
    if (!engine.hashes.includes(hash)) engine.hashes.push(hash)
    const handle = engine.hashes.indexOf(hash) + 1
    if (!engine.held.has(handle)) engine.held.set(handle, { hash, path, upload: false, nth: ++engine.adds })
    return handle
  }
  const has = (handle: number) => engine.known.has(engine.held.get(handle)?.hash ?? '')
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string, path: string) => add(magnetInfoHash(magnet)!, path),
      addTorrentFile: (_: Uint8Array, path: string) => add(SINTEL_HASH, path),
      addTorrentWithResume: (resume: Uint8Array, path: string) => add(new TextDecoder().decode(resume), path),
      removeTorrent: (handle: number, deleteFiles = false) => {
        engine.held.delete(handle)
        engine.log.push(`remove ${handle}${deleteFiles ? ' with its files' : ''}`)
      },
      infohash: (handle: number) => engine.held.get(handle)?.hash ?? null,
      infohashV2: () => null,
      // one made from the person's own files has them all, and the engine gives up one that would have to download
      status: (handle: number) => engine.held.get(handle)?.path.startsWith('/source') ? { ...DOWNLOADING, state: 5 } : DOWNLOADING,
      postStatus: (handle: number) => { engine.log.push(`status ${handle}`) },
      files: (handle: number) => has(handle)
        ? { storageIndex: handle, pieceLength: 1024, numPieces: 1, totalSize: 1024, contentSize: 1024, files: [{ path: 'Sintel/Sintel.mp4', offset: 0, size: 1024, pad: false }] }
        : null,
      // a .torrent holds the info dictionary a resume blob does
      saveResumeData: async (handle: number) => { if (!has(handle)) throw new Error('no metadata'); return new Uint8Array(SINTEL) },
      clearStreamWindow: () => {},
      prioritizePieces: () => {},
      pauseTorrent: (handle: number) => { engine.log.push(`pause ${handle}`) },
      resumeTorrent: (handle: number) => { engine.log.push(`resume ${handle}`) },
      setFlags: (handle: number, flags: number, mask: number) => {
        const torrent = engine.held.get(handle)
        if (torrent && mask & 1) torrent.upload = (flags & 1) === 1
        engine.log.push(`flags ${handle} ${flags} ${mask}`)
      },
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1, paused: 16, autoManaged: 32 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => { if (key.startsWith('ripple:resume:')) await restoring.over; return store.get(key) },
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

const magnetOf = (hash: string, rest = '') => `magnet:?xt=urn:btih:${hash}${rest}`
const list = () => (store.get(LIST_KEY) as Persisted[] | undefined) ?? []
const entry = (hash: string) => list().find((e) => e.infoHash === hash)
const handle = (hash: string) => engine.hashes.indexOf(hash) + 1
const held = (hash: string): Held | undefined => engine.held.get(handle(hash))
const listed = (hash: string, over: Partial<Persisted> = {}) => store.set(LIST_KEY, [
  ...list(), { infoHash: hash, magnet: magnetOf(hash), savePath: `/dl/${hash}`, addedAt: 1, ...over },
])

let asks = 0
const ask = (magnet: string) => { rig.send({ type: 'read-magnet', id: ++asks, magnet }); return asks }
const answers = () => new Map(rig.of('answer').map((message) => [message.id as number, message]))
const answer = (id: number) => vi.waitFor(() => {
  const given = answers().get(id)
  expect(given).toBeDefined()
  return given!
}, { timeout: 5_000 })
/** Its reader, once the engine has it. */
const reader = (hash: string) => vi.waitFor(() => { expect(held(hash)?.upload).toBe(true); return { ...held(hash)! } }, { timeout: 5_000 })
/** Several turns of the engine's 500 ms loop. */
const turns = (many = 2) => {
  const from = rig.of('state').length
  return vi.waitFor(() => expect(rig.of('state').length).toBeGreaterThanOrEqual(from + many), { timeout: 5_000 })
}

it('leaves a torrent to the library when it is asked about while the library is still coming back', async () => {
  listed(RESTORED, { paused: true })
  await import('../../src/torrent/worker')
  const id = await vi.waitFor(() => {
    const asked = ask(magnetOf(RESTORED))
    expect(answers().get(asked)).toBeUndefined()
    return asked
  }, { timeout: 5_000 })
  const { nth } = await reader(RESTORED)

  restoring.end()
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1), { timeout: 5_000 })
  expect(held(RESTORED)).toMatchObject({ path: `/dl/${RESTORED}`, upload: false })
  expect(held(RESTORED)!.nth).toBeGreaterThan(nth)

  // the question goes on, and has peers looked for though the only torrent of the library is paused
  await vi.waitFor(() => expect(engine.log).toContain('webrtc'), { timeout: 5_000 })
  engine.known.add(RESTORED)
  expect((await answer(id)).value).toBeInstanceOf(Uint8Array)
  expect(held(RESTORED)).toBeDefined()
}, 15_000)

it('answers with the magnet\'s .torrent, and nothing anybody can see changes', async () => {
  const hash = '1'.repeat(40)
  // the library's own torrent got its files a moment ago: the list that says so is stored first and posted after
  await vi.waitFor(() => expect((rig.of('list').at(-1)?.list as Persisted[] | undefined)?.[0]?.files).toBeDefined(), { timeout: 5_000 })
  await turns()
  const before = structuredClone([...store])
  const posted = rig.posted.length

  const id = ask(magnetOf(hash, '&dn=Own&tr=udp%3A%2F%2Ftracker.example%3A1337&ws=https%3A%2F%2Fseed.example%2F'))
  expect(await reader(hash)).toMatchObject({ path: `/cache/${hash}` })
  await turns()
  // out of the engine's queue as well, so three running downloads do not hold it, and looked for among WebRTC peers
  expect(engine.log).toContain(`flags ${handle(hash)} 1 49`)
  expect(engine.log).toContain(`status ${handle(hash)}`)
  engine.known.add(hash)

  const file = await readTorrentFile((await answer(id)).value as Uint8Array)
  expect(file).toMatchObject({ name: 'Sintel', files: expect.arrayContaining([expect.objectContaining({ index: 0 })]) })
  expect(file!.magnet).toContain(encodeURIComponent('udp://tracker.example:1337'))
  // gone with its answer, and no file deleted: the player may be copying the same film to the path it had
  expect(held(hash)).toBeUndefined()
  expect(engine.log).toContain(`remove ${handle(hash)}`)

  await turns()
  expect([...store]).toEqual(before)
  const since = rig.posted.slice(posted)
  expect(since.filter((message) => ['list', 'added', 'add-failed'].includes(message.type))).toEqual([])
  for (const state of since.filter((message) => message.type === 'state')) {
    expect((state.torrents as { handle: number }[]).map((torrent) => torrent.handle)).toEqual([handle(RESTORED)])
  }
}, 15_000)

it('reads a magnet once for everybody who asks, however they spell it', async () => {
  const [first, second] = [ask(magnetOf('2'.repeat(40))), ask(magnetOf('EIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRC'))]
  await reader('2'.repeat(40))
  await turns()
  engine.known.add('2'.repeat(40))
  expect((await answer(first)).value).toBeInstanceOf(Uint8Array)
  expect((await answer(second)).value).toBeInstanceOf(Uint8Array)
  expect(engine.hashes.filter((hash) => /^(2{40}|eirc.*)$/.test(hash))).toEqual(['2'.repeat(40)])
}, 15_000)

const handleFor = { kind: 'file', getFile: async () => new File([], 'a') }
const ADDS: [string, string, (hash: string) => void][] = [
  ['a link or a paste', '3'.repeat(40), (hash) => rig.send({ type: 'add-magnet', magnet: magnetOf(hash) })],
  ['its .torrent', SINTEL_HASH, (hash) => rig.send({ type: 'add-torrent-file', bytes: new Uint8Array(SINTEL), savePath: `/dl/${hash}` })],
  ['Download on its row', '4'.repeat(40), (hash) => { listed(hash, { started: false }); rig.send({ type: 'start', infoHash: hash }) }],
  ['a copy from the player', '5'.repeat(40), (hash) => {
    rig.send({ type: 'import-start', id: ++asks, infoHash: hash, magnet: magnetOf(hash) })
    rig.send({ type: 'import', infoHash: hash, magnet: magnetOf(hash), resume: new TextEncoder().encode(hash) })
  }],
  ['the files it was made from', SINTEL_HASH, (hash) => rig.send({ type: 'create-source', infoHash: hash, magnet: magnetOf(hash), bytes: new Uint8Array(SINTEL), handles: [handleFor] })],
]
it.each(ADDS)('gives way to %s, and answers from the torrent added', async (_, hash, add) => {
  engine.known.delete(hash)
  const id = ask(magnetOf(hash))
  const { nth } = await reader(hash)

  add(hash)
  // the engine would have handed the add its reader, which never asks for a piece
  await vi.waitFor(() => {
    expect(entry(hash)?.started).toBe(true)
    expect(held(hash)!.nth).toBeGreaterThan(nth)
  }, { timeout: 5_000 })
  await turns()
  engine.known.add(hash)
  expect((await answer(id)).value).toBeInstanceOf(Uint8Array)
  expect(held(hash)).toBeDefined()
  expect(engine.log).not.toContain(`remove ${handle(hash)} with its files`)

  rig.send({ type: 'remove', handle: handle(hash), deleteFiles: false })
  await vi.waitFor(() => expect(entry(hash)).toBeUndefined(), { timeout: 5_000 })
}, 15_000)

it('answers from a torrent that runs once its files are known, and leaves it as it was', async () => {
  const hash = '6'.repeat(40)
  rig.send({ type: 'add-magnet', magnet: magnetOf(hash), ephemeral: true })
  await vi.waitFor(() => expect(entry(hash)?.ephemeral).toBe(true), { timeout: 5_000 })
  const { nth } = held(hash)!
  const from = engine.log.length

  const id = ask(magnetOf(hash))
  await turns()
  expect(answers().get(id)).toBeUndefined()
  engine.known.add(hash)
  expect((await answer(id)).value).toBeInstanceOf(Uint8Array)
  await turns()
  expect(held(hash)).toMatchObject({ nth, upload: false })
  expect(engine.log.slice(from).filter((line) => line.includes(` ${handle(hash)}`) && !line.startsWith('status'))).toEqual([])
  expect(entry(hash)).toMatchObject({ ephemeral: true, started: true, paused: false })
}, 15_000)

it('answers at once with the .torrent kept for a row that is not on this device', async () => {
  const hash = '7'.repeat(40)
  const kept = new Uint8Array([1, 2, 3])
  listed(hash, { started: false, private: true })
  store.set(torrentKey(hash), kept)
  expect((await answer(ask(magnetOf(hash)))).value).toEqual(kept)
  expect(engine.hashes).not.toContain(hash)
})

it('gives a reader up a little after the page last asked', async () => {
  const hash = '8'.repeat(40)
  const now = Date.now.bind(Date)
  let ahead = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead)

  const first = ask(magnetOf(hash))
  await reader(hash)
  // the page asks again every 120 s for as long as its question is open
  ahead += 120_000
  const second = ask(magnetOf(hash))
  await turns()
  ahead += 120_000
  await turns()
  expect(held(hash)).toBeDefined()
  ahead += 12_000
  await vi.waitFor(() => expect(held(hash)).toBeUndefined(), { timeout: 5_000 })
  // not a refusal, so a page still waiting asks again
  for (const id of [first, second]) expect(await answer(id)).toMatchObject({ error: expect.any(String) })
  vi.restoreAllMocks()
}, 15_000)

it('answers a question left open for long once, not every time it was asked', async () => {
  const hash = 'c'.repeat(40)
  const now = Date.now.bind(Date)
  let ahead = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead)
  const first = ask(magnetOf(hash))
  await reader(hash)
  ahead += 120_000
  const second = ask(magnetOf(hash))
  await turns()
  ahead += 20_000
  engine.known.add(hash)
  expect((await answer(second)).value).toBeInstanceOf(Uint8Array)
  await turns()
  expect(answers().get(first)).toBeUndefined()
  vi.restoreAllMocks()
}, 15_000)

it('refuses a magnet that names two torrents, and a private one with no .torrent here', async () => {
  const refusals = () => rig.of('add-failed').map((message) => (message.message as { message: string }).message)
  expect((await answer(ask(`${magnetOf('9'.repeat(40))}&xt=urn:btih:${'0'.repeat(40)}`))).value).toBeNull()
  expect(refusals()).toEqual(['That is not a valid magnet link'])

  const hash = 'b'.repeat(40)
  listed(hash, { started: false, private: true })
  expect((await answer(ask(magnetOf(hash)))).value).toBeNull()
  expect(refusals()).toEqual(['That is not a valid magnet link', 'This private torrent needs its .torrent file. Add it again.'])
  expect(engine.hashes).not.toContain(hash)
})
