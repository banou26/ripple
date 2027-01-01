import type { Session } from 'libtorrent-wasm'
import type { TorrentSnapshot } from '../../src/torrent/client'
import type { Persisted } from '../../src/torrent/library'

import { createHash } from 'node:crypto'
import { duplexPair } from 'node:stream'

import { TORRENT_FLAG } from 'libtorrent-wasm'
import { afterAll, expect, it, vi } from 'vitest'

import { hashPieces } from '../../src/torrent/hash-pieces'
import { nativeSavePathFor } from '../../src/torrent/hybrid-storage'
import { LIST_KEY, placesKey, resumeKey, torrentKey, writtenKey } from '../../src/torrent/library'
import { encodeInfo, encodeTorrentWithInfo, plan } from '../../src/torrent/make-torrent'
import { personFolder } from '../utils/person-folder'
import { installWorkerGlobals } from '../utils/worker-rig'

/**
 * Films in the person's folders that they rename, sort into sub folders or look for, and that another program changes.
 *
 * On the real worker and the real engine, with a second engine as the peer that asks for them. The cases run in order on
 * one worker (one import per file, see worker-rig), each from where the last left it.
 */

const PIECE = 16_384
const store = vi.hoisted(() => new Map<string, unknown>())
/** `busy` holds up every write of the list, and with it the commands after it. */
const engine = vi.hoisted(() => ({ worker: null as Session | null, busy: Promise.resolve() }))
// with the VPN off the engine has no network in a browser, and its peers are the ones a test hands it
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }), name: 'direct' })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', async () => {
  const { EventEmitter } = await import('node:events')
  return { createSocket: () => Object.assign(new EventEmitter(), { bind (this: InstanceType<typeof EventEmitter>) { this.emit('error', new Error('refused')) }, close: () => {} }) }
})
vi.mock('libtorrent-wasm', async (importOriginal) => {
  const real = await importOriginal<typeof import('libtorrent-wasm')>()
  return { ...real, createSession: async (options: Parameters<typeof real.createSession>[0]) => (engine.worker = await real.createSession(options)) }
})
vi.mock('../../src/torrent/webrtc-peers', () => ({ directPeers: () => ({ refresh: () => {}, close: () => {}, trackers: () => [] }) }))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { await engine.busy; store.set(key, fn(store.get(key))) },
}))
// the engine prints each read a folder has no file for
vi.spyOn(console, 'error').mockImplementation(() => {})

type Film = { infoHash: string, torrent: Uint8Array, files: Uint8Array[] }

const library: Persisted[] = []
store.set(LIST_KEY, library)

/** A film in the library, kept in a folder, with no saved state as one moved there just before Ripple closed. */
const film = async (name: string, sizes: Record<string, number>, entry: Partial<Persisted> = {}): Promise<Film> => {
  const files = Object.entries(sizes).map(([path, size], index) => {
    const seed = name.length + index * 4 + 3
    return { path: path.split('/'), size, bytes: new Uint8Array(size).map((_, at) => (at * seed + (at >> 8) + name.charCodeAt(0)) & 0xff) }
  })
  const layout = plan({ name, files, single: files.length === 1, pieceLength: PIECE })
  const hashed = await hashPieces(layout, async (file, offset, length) => files.find(({ path }) => path.join() === file.path.join())!.bytes.slice(offset, offset + length))
  const info = encodeInfo({ plan: layout, ...hashed })
  const infoHash = createHash('sha1').update(info).digest('hex')
  const torrent = encodeTorrentWithInfo({ plan: layout, ...hashed }, info)
  store.set(torrentKey(infoHash), torrent)
  library.push({
    infoHash, magnet: `magnet:?xt=urn:btih:${infoHash}&dn=${name}`, savePath: nativeSavePathFor(infoHash), saveTo: 'folder',
    addedAt: 1, started: true, paused: false, ephemeral: false, ...entry,
  })
  return { infoHash, torrent, files: files.map(({ bytes }) => bytes) }
}
const changed = (bytes: Uint8Array) => bytes.map((byte, at) => (at === 40_000 ? byte ^ 1 : byte))

// the engine checks them one after another, in this order
const playing = await film('Solaris.mkv', { 'Solaris.mkv': 200_000 })
const swapped = await film('Persona.mkv', { 'Persona.mkv': 75_000 })
const known = await film('Mirror.mkv', { 'Mirror.mkv': 65_000 })
const altered = await film('Jaws.mkv', { 'Jaws.mkv': 85_000 })
const renamed = await film('Dune.mkv', { 'Dune.mkv': 100_000 })
const sorted = await film('Show', { 'e1.mkv': 60_000, 'e2.mkv': 61_000 })
const twin = await film('Heat.mkv', { 'Heat.mkv': 90_000 })
const elsewhere = await film('Alien.mkv', { 'Alien.mkv': 90_000 }, { started: false })
const older = await film('Ran.mkv', { 'Ran.mkv': 70_000 }, { saveTo: 'browser' })
const lookalike = await film('Gone.mkv', { 'Gone.mkv': 80_000 })
// whole pieces, as a piece shared with a file that is gone cannot pass
const partly = await film('Season', { 'e1.mkv': 4 * PIECE, 'e2.mkv': 3 * PIECE }, { wantedFiles: [0] })
const listed = await film('Stalker.mkv', { 'Stalker.mkv': 95_000 }, { started: false })
const edited = await film('Nostalghia.mkv', { 'Nostalghia.mkv': 105_000 })
const native = [playing, swapped, known, altered, renamed, sorted, twin, older, lookalike, partly, edited]

const movies = personFolder({
  'Dune (2021).mkv': renamed.files[0]!,
  'Show/e1.mkv': sorted.files[0]!,
  'Show/Season 1/e2.mkv': sorted.files[1]!,
  'A/Alien.mkv': elsewhere.files[0]!,
  'B/Heat.mkv': twin.files[0]!,
  'Not Gone.mkv': new Uint8Array(80_000).fill(7),
  'Jaws.mkv': changed(altered.files[0]!),
  'Solaris.mkv': playing.files[0]!,
  'Persona.mkv': swapped.files[0]!,
  'Season/e1.mkv': partly.files[0]!,
  'Nostalghia.mkv': edited.files[0]!,
})
const before = personFolder({ 'Ran.mkv': older.files[0]! })
const desktop = personFolder({ 'mirror (1975).mkv': known.files[0]!, 'stalker.mkv': listed.files[0]! })
store.set(placesKey(known.infoHash), { 0: await desktop.handle.getFileHandle('mirror (1975).mkv') })

const row = ({ infoHash }: Film) =>
  (rig.of('state').at(-1)?.torrents as TorrentSnapshot[] | undefined)?.find((torrent) => torrent.magnet.includes(infoHash))
const entryOf = ({ infoHash }: Film) => (store.get(LIST_KEY) as Persisted[]).find((e) => e.infoHash === infoHash)
const placesOf = ({ infoHash }: Film) => {
  const places = store.get(placesKey(infoHash)) as Record<number, { path: string }> | undefined
  return places && Object.fromEntries(Object.entries(places).map(([index, { path }]) => [index, path]))
}
const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 15_000 })
/** Checked whole where it is now. */
const shared = (of: Film) => until(() => expect(row(of)?.status, of.infoHash).toMatchObject({ progress: 1, state: of === partly ? 4 : 5 }))
const filesMissing = async (of: Film) => {
  await until(() => expect(entryOf(of)).toMatchObject({ started: false, savePath: nativeSavePathFor(of.infoHash) }))
  expect(placesOf(of)).toBeUndefined()
}
let asked = 0
/** What a player or the page is given of the start of a film's file. */
const read = async (of: Film, fileIndex = 0) => {
  const id = ++asked
  rig.send({ type: 'read', id, handle: row(of)!.handle, fileIndex, offset: 0, len: 32 })
  const answer = await until(() => {
    const said = rig.posted.find((message) => /^read-/.test(message.type) && message.id === id)
    expect(said).toBeDefined()
    return said!
  })
  return answer.data ?? 'refused'
}
const findFiles = async ({ infoHash }: Film) => {
  const id = ++asked
  rig.send({ type: 'find-files', id, infoHash })
  return (await until(() => { const answer = rig.of('answer').find((each) => each.id === id); expect(answer).toBeDefined(); return answer! })).value
}
const pumps = (n: number) => new Promise((resolve) => setTimeout(resolve, n * 500 + 100))
/** A peer that wants a film: what it got, how much of that is the film's, and a way to meet the engine. */
const peerFor = async ({ torrent, files: [file] }: Film) => {
  const got = new Uint8Array(file!.length)
  const { createSession, offlineHost } = await vi.importActual<typeof import('libtorrent-wasm')>('libtorrent-wasm')
  const session = await createSession({
    ...offlineHost(), enableDht: false, reserveListenPort: false,
    storage: {
      onNewStorage: () => {}, onRemoveStorage: () => {}, check: async () => 0,
      read: (_id, _file, offset, len) => got.slice(offset, offset + len),
      write: (_id, _file, offset, bytes) => { got.set(bytes, offset) },
    },
  })
  const h = session.addTorrentFile(torrent, '/')
  const pump = setInterval(() => { session.postStatus(h); session.popAlerts() }, 50)
  afterAll(() => { clearInterval(pump); session.destroy() })
  await until(() => expect(session.status(h)?.state).toBe(3))
  const meet = (handle: number) => {
    const [near, far] = duplexPair()
    for (const end of [near, far]) end.on('error', () => {})
    engine.worker!.addPeerStream(handle, near)
    session.addPeerStream(h, far)
  }
  /** How many of its bytes are the film's. */
  const right = () => got.reduce((sum, byte, at) => sum + Number(byte === file![at]), 0) / got.length
  return { got, meet, right }
}

it('says nothing of a film it does not find while the browser has yet to allow a folder', async () => {
  await import('../../src/torrent/worker')
  await until(() => expect(rig.of('ready')).toHaveLength(1))
  rig.send({ type: 'set-folders', folders: [movies.handle], waiting: true })
  // the last where it was found before
  await Promise.all([playing, swapped, known].map(shared))
  // checked, and not the film, which may be in the folder still to come
  await until(() => expect(row(altered)?.status).toMatchObject({ state: 3, numPiecesHave: 5 }))
  await pumps(3)
  for (const each of native) expect(entryOf(each)?.started, each.infoHash).toBe(true)
  expect(movies.opened).not.toContain('Dune (2021).mkv')
  // with no saved state to bring it back, and nothing may ever be fetched into a folder
  for (const each of native) expect(row(each)!.status!.flags & TORRENT_FLAG.uploadMode, each.infoHash).not.toBe(0)
}, 30_000)

it('finds a film renamed, one sorted into a sub folder and one in the folder chosen before, and shares them', async () => {
  rig.send({ type: 'set-folders', folders: [movies.handle, before.handle], waiting: false })
  await Promise.all([renamed, sorted, older].map(shared))
  expect([renamed, sorted, older].map(placesOf)).toEqual([{ 0: 'Dune (2021).mkv' }, { 1: 'Show/Season 1/e2.mkv' }, undefined])
  expect(await read(renamed)).toEqual(renamed.files[0]!.slice(0, 32))
}, 30_000)

it('tells two films of one size apart by their names', async () => {
  await shared(twin)
  expect(placesOf(twin)).toEqual({ 0: 'B/Heat.mkv' })
}, 30_000)

it('never shares another file of the same size, and says Files missing', async () => {
  await filesMissing(lookalike)
  expect(movies.opened).toContain('Not Gone.mkv')
  const seen = rig.of('state').flatMap(({ torrents }) => (torrents as TorrentSnapshot[]).filter((t) => t.magnet.includes(lookalike.infoHash)))
  expect(Math.max(...seen.map((t) => t.status?.numPiecesHave ?? 0))).toBe(0)
}, 30_000)

it('says Files missing of a film another program changed, once its check has seen it', async () => {
  await filesMissing(altered)
}, 30_000)

it('shares the files the person wants of a pack without one they left out', async () => {
  await shared(partly)
  expect(entryOf(partly)).toMatchObject({ started: true, wantedFiles: [0] })
}, 30_000)

it('goes on sharing a film renamed while it runs, once a peer asked for it and it was checked again', async () => {
  const peer = await peerFor(playing)
  // past the engine's queue, which seeds only some of these at a time
  rig.send({ type: 'force-start', handle: row(playing)!.handle })
  movies.rename('Solaris.mkv', 'Tarkovsky/Solaris (1972).mkv')
  peer.meet(row(playing)!.handle)
  await until(() => expect(placesOf(playing)).toEqual({ 0: 'Tarkovsky/Solaris (1972).mkv' }))
  expect(peer.got.every((byte) => byte === 0)).toBe(true)
  // the engine hung up on it to check the film, and a peer comes back
  await vi.waitFor(() => { peer.meet(row(playing)!.handle); expect(peer.right()).toBe(1) }, { timeout: 15_000, interval: 500 })
}, 30_000)

it('has a film whose file was gone for a moment checked again, as another may have its name now', async () => {
  let gone = true
  movies.refuses = (path) => {
    if (path !== 'Persona.mkv' || !gone) return undefined
    gone = false
    movies.files.set(path, changed(swapped.files[0]!))
    return 'NotFoundError'
  }
  expect(await read(swapped)).toBe('refused')
  await filesMissing(swapped)
}, 30_000)

it('checks a film again that another program wrote to, and gives a peer none of its bytes before', async () => {
  await shared(edited)
  // THE CONTROL: what a read is answered with, and the time it was written, kept beside the state a restart begins from
  expect(await read(edited)).toEqual(edited.files[0]!.slice(0, 32))
  await until(() => expect([store.has(resumeKey(edited.infoHash)), store.get(writtenKey(edited.infoHash))]).toEqual([true, { 0: 0 }]))

  // the same film, copied over itself by a program that is at it for longer than the check
  let writing = true
  movies.refuses = (path) => { if (writing && path === 'Nostalghia.mkv') movies.write(path, edited.files[0]!); return undefined }
  expect(await read(edited)).toBe('refused')
  await until(() => expect(store.get(writtenKey(edited.infoHash))).not.toEqual({ 0: 0 }))
  writing = false
  expect(await read(edited)).toBe('refused')
  await vi.waitFor(async () => expect(await read(edited)).toEqual(edited.files[0]!.slice(0, 32)), { timeout: 15_000, interval: 500 })

  const peer = await peerFor(edited)
  rig.send({ type: 'force-start', handle: row(edited)!.handle })
  movies.write('Nostalghia.mkv', edited.files[0]!.map((byte) => byte ^ 1))
  peer.meet(row(edited)!.handle)
  await filesMissing(edited)
  expect(peer.got.every((byte) => byte === 0)).toBe(true)
  expect(store.has(writtenKey(edited.infoHash))).toBe(false)
}, 30_000)

/** Shares a file of the person's own as a torrent made from it, which is in no folder Ripple saves to. */
const make = async (name: string, size: number) => {
  const made = await film(name, { [name]: size })
  const desk = personFolder({ [name]: made.files[0]! })
  rig.send({
    type: 'create-source', infoHash: made.infoHash, magnet: `magnet:?xt=urn:btih:${made.infoHash}`, bytes: made.torrent,
    handles: [await desk.handle.getFileHandle(name)], name, size, pieceLength: PIECE, files: [{ name, size }],
  })
  await shared(made)
  return { made, desk }
}

it('shares a file the person made a torrent from until they change it, and gives a peer none of its new bytes', async () => {
  const { made, desk } = await make('Notes.txt', 115_000)
  const peer = await peerFor(made)
  const [bytes] = made.files
  // saved again as it was
  desk.write('Notes.txt', bytes!.slice())
  expect(await read(made)).toBe('refused')
  await vi.waitFor(async () => expect(await read(made)).toEqual(bytes!.slice(0, 32)), { timeout: 15_000, interval: 500 })
  expect(entryOf(made)).toMatchObject({ started: true, saveTo: 'source' })
  await shared(made)
  // still nothing it could ask for, which would be written into the person's file
  expect(row(made)!.status!.flags & TORRENT_FLAG.uploadMode).not.toBe(0)

  // past the engine's queue
  rig.send({ type: 'force-start', handle: row(made)!.handle })
  desk.write('Notes.txt', bytes!.map((byte) => byte ^ 1))
  peer.meet(row(made)!.handle)
  await until(() => expect(entryOf(made)).toMatchObject({ started: false, saveTo: 'source' }))
  expect(peer.got.every((byte) => byte === 0)).toBe(true)
}, 30_000)

it('gives up a torrent made from a file the person deleted, or cut short, whatever folder is not allowed yet', async () => {
  rig.send({ type: 'set-folders', folders: [], waiting: true })
  for (const [name, change] of [
    ['Gone.txt', (desk: ReturnType<typeof personFolder>) => desk.files.delete('Gone.txt')],
    ['Short.txt', (desk: ReturnType<typeof personFolder>) => desk.write('Short.txt', new Uint8Array(10))],
  ] as const) {
    const { made, desk } = await make(name, 50_000)
    change(desk)
    expect(await read(made)).toBe('refused')
    await until(() => expect(entryOf(made), name).toMatchObject({ started: false, saveTo: 'source' }))
  }
}, 30_000)

it('goes on with everything else during a long search, and finds a film in a folder allowed meanwhile', async () => {
  let end = () => {}
  const next = () => new Promise((resolve) => { end = () => { resolve({ done: true, value: undefined }) } })
  const long = Object.assign(personFolder().handle, { entries: () => ({ [Symbol.asyncIterator]: () => ({ next }) }) })
  rig.send({ type: 'set-folders', folders: [long, movies.handle], waiting: false })
  before.rename('Ran.mkv', 'Kurosawa/Ran.mkv')
  expect(await read(older)).toBe('refused')
  await pumps(2)
  const states = rig.of('state').length
  rig.send({ type: 'pause', handle: row(twin)!.handle })
  await until(() => expect(entryOf(twin)).toMatchObject({ paused: true }))
  await until(() => expect(rig.of('state').length).toBeGreaterThan(states + 1))
  expect(placesOf(older)).toBeUndefined()
  rig.send({ type: 'set-folders', folders: [movies.handle, before.handle], waiting: false })
  end()
  await shared(older)
  await until(() => expect(placesOf(older)).toEqual({ 0: 'Kurosawa/Ran.mkv' }))
  // where the person wants it is for them to say
  expect(entryOf(older)).toMatchObject({ started: true, saveTo: 'browser' })
}, 30_000)

it('goes on sharing a pack without a file the person left out and deleted, and gives nobody zeros for it', async () => {
  rig.send({ type: 'set-plan', handle: row(sorted)!.handle, wanted: [0] })
  movies.files.delete('Show/Season 1/e2.mkv')
  await pumps(1)
  expect([await read(sorted, 1), await read(sorted)]).toEqual(['refused', sorted.files[0]!.slice(0, 32)])
  await pumps(2)
  expect(row(sorted)?.status).toMatchObject({ progress: 1 })
  expect(entryOf(sorted)?.started).toBe(true)
}, 30_000)

it('leaves a film as it is while a folder cannot be read, and goes through the others once for it', async () => {
  rig.send({ type: 'set-plan', handle: row(sorted)!.handle })
  before.refuses = () => 'NotFoundError'
  movies.opened.length = 0
  for (let times = 0; times < 3; times++) {
    expect(await read(sorted, 1)).toBe('refused')
    await pumps(1)
  }
  expect(movies.opened.filter((path) => path === 'Not Gone.mkv')).toHaveLength(1)
  expect(entryOf(sorted)?.started).toBe(true)

  before.refuses = () => undefined
  rig.send({ type: 'set-folders', folders: [movies.handle, before.handle], waiting: false })
  expect(await read(sorted, 1)).toBe('refused')
  await filesMissing(sorted)
}, 30_000)

it('shares a film the person points at, in their folders or outside them, and says when it is in neither', async () => {
  store.set(placesKey(listed.infoHash), { 0: await desktop.handle.getFileHandle('mirror (1975).mkv') })
  expect(await findFiles(listed)).toBe(false)
  expect([row(listed), placesOf(listed)]).toEqual([undefined, undefined])

  // a file of its own, and a folder offered just before, whatever else the engine is at
  store.set(placesKey(listed.infoHash), { 0: await desktop.handle.getFileHandle('stalker.mkv') })
  rig.send({ type: 'set-folders', folders: [before.handle], waiting: false })
  let done = () => {}
  engine.busy = new Promise((resolve) => { done = resolve })
  rig.send({ type: 'set-location', infoHash: elsewhere.infoHash, to: 'folder' })
  rig.send({ type: 'set-folders', folders: [movies.handle, before.handle], waiting: false })
  const found = Promise.all([findFiles(listed), findFiles(elsewhere)])
  await pumps(1)
  done()
  expect(await found).toEqual([true, true])
  await Promise.all([shared(listed), shared(elsewhere)])
  expect(await read(listed)).toEqual(listed.files[0]!.slice(0, 32))
  expect(placesOf(elsewhere)).toEqual({ 0: 'A/Alien.mkv' })
  for (const each of [listed, elsewhere]) {
    expect(entryOf(each)).toMatchObject({ started: true, savePath: nativeSavePathFor(each.infoHash), saveTo: 'folder' })
    expect(row(each)!.status!.flags & TORRENT_FLAG.uploadMode).not.toBe(0)
  }
}, 30_000)

it('says Files missing again when what the person pointed at is another film', async () => {
  expect(await findFiles(lookalike)).toBe(true)
  await filesMissing(lookalike)
}, 30_000)

it('forgets where a film was found once it is removed, moved into the browser or downloaded again', async () => {
  rig.send({ type: 'remove', handle: row(renamed)!.handle, deleteFiles: true })
  rig.send({ type: 'relocate', infoHash: twin.infoHash, to: 'browser' })
  await until(() => expect([placesOf(renamed), placesOf(twin)]).toEqual([undefined, undefined]))
  expect(movies.files.get('Dune (2021).mkv')).toEqual(renamed.files[0])

  for (const [each, download] of [
    [altered, { type: 'start', infoHash: altered.infoHash }],
    [lookalike, { type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${lookalike.infoHash}` }],
    [swapped, { type: 'add-torrent-file', bytes: swapped.torrent, savePath: '/dl/' + swapped.infoHash }],
  ] as const) {
    store.set(placesKey(each.infoHash), {})
    rig.send(download)
    await until(() => expect(entryOf(each)).toMatchObject({ started: true, savePath: '/dl/' + each.infoHash }))
    expect(placesOf(each), download.type).toBeUndefined()
  }
}, 30_000)
