// The real engine, under the real worker, downloads from a plugin as from any peer. What the plugin's peer says message by
// message is in plugin-peers.test.ts.
import type { Alert, Session } from 'libtorrent-wasm'
import type { PluginRead } from '../../src/torrent/plugin-peers'
import type { TorrentFormat } from '../../src/torrent/make-torrent'
import type { TorrentDetail, TorrentSnapshot } from '../../src/torrent/worker'

import { randomBytes } from 'node:crypto'
import { duplexPair } from 'node:stream'

import { afterEach, beforeAll, expect, it, vi } from 'vitest'

import { hashPieces } from '../../src/torrent/hash-pieces'
import { encodeTorrent, plan } from '../../src/torrent/make-torrent'
import { installWorkerGlobals } from '../utils/worker-rig'

const engine = vi.hoisted(() => ({
  worker: null as Session | null,
  create: null as null | ((storage: unknown) => Promise<Session>),
}))
/** Files in memory, by the engine's number of each torrent's storage. */
const memory = vi.hoisted(() => () => {
  const files = new Map<number, Uint8Array[]>()
  return {
    files,
    onNewStorage: (id: number, _path: string, list: { size: number }[]) => { files.set(id, list.map(({ size }) => new Uint8Array(size))) },
    onRemoveStorage: () => {},
    read: (id: number, file: number, offset: number, length: number) => files.get(id)![file]!.slice(offset, offset + length),
    write: (id: number, file: number, offset: number, bytes: Uint8Array) => { files.get(id)![file]!.set(bytes, offset) },
    usageOf: async () => 0,
    usageOfStorage: async () => 0,
    refusedFile: () => undefined,
  }
})
const disk = vi.hoisted(() => memory())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

const offline = vi.hoisted(() => ({
  net: { connect: () => { throw new Error('offline') }, createServer: () => ({ on () {}, listen () {}, close () {} }) },
  dgram: { createSocket: () => ({ on () {}, bind () {}, send () {}, close () {} }) },
}))
vi.mock('@fkn/lib/net', () => offline.net)
vi.mock('@fkn/lib/dgram', () => offline.dgram)
vi.mock('libtorrent-wasm', async (importOriginal) => {
  const real = await importOriginal<typeof import('libtorrent-wasm')>()
  type Options = Parameters<typeof real.createSession>[0]
  const quiet = { reserveListenPort: false, enableDht: false }
  return {
    ...real,
    createSession: async (options: Options) => {
      engine.create = (storage) => real.createSession({ ...options, ...quiet, storage } as Options)
      return engine.worker = await real.createSession({ ...options, ...quiet })
    },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => disk,
}))
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

const BLOCK = 16 * 1024
const MIB = 1024 * 1024
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Past the 3 s after which a stream that ended may be opened again, and the worker's next pass. */
const REOPENED = 3_600

type Torrent = { bytes: Uint8Array, content: Uint8Array[] }
const torrentOf = async (sizes: number[], pieceLength: number, format: TorrentFormat = 'v1'): Promise<Torrent> => {
  const content = sizes.map((size) => new Uint8Array(randomBytes(size)))
  const made = plan({ name: 'Pack', files: sizes.map((size, i) => ({ path: [`${i}.bin`], size })), pieceLength, format })
  const hashed = await hashPieces(made, async (file, offset, length) => content[parseInt(file.path[0]!)]!.slice(offset, offset + length))
  return { bytes: encodeTorrent({ plan: made, ...hashed }), content }
}

const row = (handle: number) => (rig.of('state').at(-1)?.torrents as TorrentSnapshot[] | undefined)?.find((torrent) => torrent.handle === handle)
const add = async ({ bytes }: Torrent, options = {}) => {
  const before = new Set(engine.worker!.torrents())
  rig.send({ type: 'add-torrent-file', bytes: bytes.slice(), savePath: `/dl/${randomBytes(8).toString('hex')}`, ...options })
  const handle = await vi.waitFor(() => {
    const added = engine.worker!.torrents().find((one) => !before.has(one))
    expect(added !== undefined && row(added)?.files).toBeTruthy()
    return added!
  }, { timeout: 5_000 })
  return handle
}
const piecesOf = (handle: number) => {
  const { pieces, numPieces } = row(handle)!.bitfield!
  return Array.from({ length: numPieces }, (_, p) => p).filter((p) => pieces[p >> 3]! & (0x80 >> (p & 7)))
}
const finished = (handle: number, timeout = 20_000) => vi.waitFor(() => expect(row(handle)?.status?.state).toBe(5), { timeout, interval: 100 })
/** Each of the torrent's own files as the engine wrote it. A pad is none. */
const kept = (handle: number) => {
  const layout = engine.worker!.files(handle)!
  return layout.files.flatMap(({ pad }, i) => pad ? [] : [disk.files.get(layout.storageIndex)![i]!])
}

const ports: MessagePort[] = []
/**
 * A plugin that has `torrent`. `answer` stands in for its own bytes: it may wait, answer others, or nothing when it cannot
 * send them.
 */
const serve = (
  handle: number, { content }: Torrent,
  { answer, files, name = 'Étagère 本棚' }: { answer?: (bytes: Uint8Array) => Uint8Array | undefined | Promise<Uint8Array | undefined>, files?: number[], name?: string } = {},
) => {
  const layout = engine.worker!.files(handle)!.files
  const reads: { file: number, offset: number, length: number, at: number }[] = []
  const aborted: number[] = []
  const { port1, port2 } = new MessageChannel()
  port2.onmessage = async ({ data: read }: MessageEvent<PluginRead>) => {
    if ('abort' in read) { aborted.push(read.id); return }
    reads.push({ file: read.file, offset: read.offset, length: read.length, at: Date.now() })
    const bytes = content[parseInt(layout[read.file]!.path.split('/').at(-1)!)]!.slice(read.offset, read.offset + read.length)
    port2.postMessage({ id: read.id, data: answer ? await answer(bytes) : bytes })
  }
  ports.push(port2)
  rig.send({ type: 'serve', handle, uri: 'npm:a-plugin', name, files, port: port1 })
  return { reads, aborted, leave: () => port2.postMessage(null) }
}

/** An ordinary client that has the whole torrent and sends `upload` bytes a second of it, 0 for all it can. */
const seeder = async (handle: number, { bytes, content }: Torrent, upload = 0) => {
  const files = memory()
  const session = await engine.create!({ ...files, check: async () => 2 })
  const seeding = session.addTorrentFile(bytes.slice(), '/seed')
  const pump = setInterval(() => { session.popAlerts(); session.postStatus(seeding) }, 100)
  ends.push(() => { clearInterval(pump); session.destroy() })
  const layout = await vi.waitFor(() => { const made = session.files(seeding); expect(made).toBeTruthy(); return made! }, { timeout: 5_000 })
  await vi.waitFor(() => expect(files.files.size).toBe(1))
  let next = 0
  layout.files.forEach(({ pad }, i) => { if (!pad) files.files.get(layout.storageIndex)![i]!.set(content[next++]!) })
  session.forceRecheck(seeding)
  session.resumeTorrent(seeding)
  await vi.waitFor(() => expect(session.status(seeding)?.state).toBe(5), { timeout: 5_000 })
  session.setUploadLimit(seeding, upload)
  const [near, far] = duplexPair()
  engine.worker!.addPeerStream(handle, near)
  session.addPeerStream(seeding, far)
  return { limit: (bytesPerSecond: number) => session.setUploadLimit(seeding, bytesPerSecond), sends: files.files.get(layout.storageIndex)![0]! }
}

const ends: (() => void)[] = []
beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1), { timeout: 10_000 })
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const end of ends.splice(0)) end()
  for (const port of ports.splice(0)) port.close()
  for (const handle of engine.worker!.torrents()) rig.send({ type: 'remove', handle, deleteFiles: true })
})

it.each(['v1', 'hybrid', 'v2'] as const)('downloads a whole %s torrent from a plugin and nobody else', async (format) => {
  const torrent = await torrentOf([100_001, 5, 3_500_123, 0, 70_000, 16_384, 33_333], 256 * 1024, format)
  const handle = await add(torrent)
  const { reads } = serve(handle, torrent)
  await finished(handle)
  expect(kept(handle).map((bytes) => Buffer.from(bytes).toString('base64'))).toEqual(torrent.content.map((bytes) => Buffer.from(bytes).toString('base64')))

  const layout = row(handle)!.files!.files
  for (const { file, offset, length } of reads) {
    expect(layout[file]!.pad).toBe(false)
    expect(offset + length).toBeLessThanOrEqual(layout[file]!.size)
    expect(length).toBeLessThanOrEqual(MIB)
  }
  // each byte once, and most blocks together with their neighbours
  expect(reads.reduce((sum, { length }) => sum + length, 0)).toBe(torrent.content.reduce((sum, { length }) => sum + length, 0))
  expect(reads.length).toBeLessThan(3_719_846 / BLOCK / 2)
}, 30_000)

it('asks a plugin only for the pieces lying whole in the files it has, and leaves the rest missing', async () => {
  const torrent = await torrentOf([100_001, 300_123, 70_000], 32 * 1024)
  const handle = await add(torrent)
  const dial = vi.spyOn(engine.worker!, 'addPeerStream')
  const { reads } = serve(handle, torrent, { files: [1] })
  // the second file goes from the middle of piece 3 to the middle of piece 12
  const whole = [4, 5, 6, 7, 8, 9, 10, 11]
  await vi.waitFor(() => expect(piecesOf(handle)).toEqual(whole), { timeout: 10_000 })
  const asked = reads.length
  await wait(REOPENED)
  expect(piecesOf(handle)).toEqual(whole)
  expect(reads).toHaveLength(asked)
  expect(reads.reduce((sum, { length }) => sum + length, 0)).toBe(whole.length * 32 * 1024)
  expect(new Set(reads.map(({ file }) => file))).toEqual(new Set([1]))
  expect(row(handle)!.status!.state).toBe(3)
  expect(dial).toHaveBeenCalledTimes(1)
}, 30_000)

it('waits while a plugin cannot send, asking it a few times, and then finishes', async () => {
  const torrent = await torrentOf([2_000_003], 32 * 1024)
  const handle = await add(torrent)
  let until = 0
  const { reads } = serve(handle, torrent, { answer: (bytes) => { until ||= Date.now() + 3_000; return Date.now() < until ? undefined : bytes } })
  await finished(handle)
  // the four of the first round
  expect(reads.filter(({ at }) => at < until).length).toBeGreaterThan(0)
  expect(reads.filter(({ at }) => at < until).length).toBeLessThanOrEqual(4)
  expect(Buffer.compare(kept(handle)[0]!, torrent.content[0]!)).toBe(0)
}, 30_000)

/** One bit off in every block. */
const wrong = (bytes: Uint8Array) => { for (let i = 0; i < bytes.length; i += 1_000) bytes[i]! ^= 1; return bytes }

it('keeps nothing of wrong bytes, asks that plugin for no more of the torrent, and finishes from another peer', async () => {
  const torrent = await torrentOf([2_000_003, 500_000], 32 * 1024)
  const handle = await add(torrent)
  const first = serve(handle, torrent, { answer: wrong })
  let asked = 0
  await vi.waitFor(() => {
    const before = asked
    asked = first.reads.length
    expect(asked > 0 && asked === before).toBe(true)
  }, { timeout: 10_000, interval: 1_000 })
  await wait(REOPENED)
  expect(piecesOf(handle)).toEqual([])
  expect(first.reads).toHaveLength(asked)
  // its next answer about the same torrent is not taken either
  const second = serve(handle, torrent)
  await seeder(handle, torrent)
  await finished(handle)
  expect(second.reads).toEqual([])
  expect(kept(handle).every((bytes, i) => !Buffer.compare(bytes, torrent.content[i]!))).toBe(true)
}, 40_000)

/** Holds every read but the first until it is let go. */
const held = () => {
  let release = () => {}
  let answered = 0
  const go = new Promise<void>((resolve) => { release = resolve })
  return { release, answer: async (bytes: Uint8Array) => { if (answered++) await go; return bytes } }
}

it('asks a plugin for no more either when its wrong bytes went into a piece with those of another peer', async () => {
  // the plugin has the first piece alone, which is fetched again while others are still to come
  const torrent = await torrentOf([2 * MIB, 38 * MIB], 2 * MIB)
  const handle = await add(torrent, { sequential: true })
  const dial = vi.spyOn(engine.worker!, 'addPeerStream')
  const { answer, release } = held()
  // right from its second read on: a peer that refuses the failed piece keeps it from the others until nothing else is left
  const { reads } = serve(handle, torrent, { files: [0], answer: (bytes) => answer(reads.length > 1 ? bytes : wrong(bytes)) })
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1), { timeout: 5_000 })
  const other = await seeder(handle, torrent, 2 * MIB)
  // by then it has sent its part of the first
  await vi.waitFor(() => expect(piecesOf(handle)).toContain(1), { timeout: 20_000 })
  release()
  // libtorrent bans it without a word
  const clients = () => engine.worker!.lastPeers(handle).map(({ client }) => client)
  await vi.waitFor(() => expect(clients()).toEqual([expect.stringMatching(/^libtorrent/)]), { timeout: 20_000, interval: 50 })
  other.limit(100_000)
  const dialled = dial.mock.calls.length
  await wait(REOPENED)
  expect(row(handle)!.status!.state).toBe(3)
  expect(dial).toHaveBeenCalledTimes(dialled)
  other.limit(0)
  await finished(handle)
  expect(kept(handle).every((bytes, i) => !Buffer.compare(bytes, torrent.content[i]!))).toBe(true)
}, 80_000)

it('reads nothing while the torrent is paused, and goes on once it is resumed', async () => {
  const torrent = await torrentOf([6 * MIB + 1], 32 * 1024)
  const handle = await add(torrent)
  const { answer, release } = held()
  const { reads, aborted } = serve(handle, torrent, { answer })
  await vi.waitFor(() => expect(piecesOf(handle).length).toBeGreaterThan(0), { timeout: 5_000 })
  rig.send({ type: 'pause', handle })
  await vi.waitFor(() => expect(row(handle)!.status!.paused).toBe(true), { timeout: 5_000 })
  await vi.waitFor(() => expect(aborted.length).toBeGreaterThan(0))
  release()
  const asked = reads.length
  await wait(1_000)
  expect(reads).toHaveLength(asked)
  rig.send({ type: 'resume', handle })
  await finished(handle)
  expect(Buffer.compare(kept(handle)[0]!, torrent.content[0]!)).toBe(0)
}, 40_000)

it('goes on after a pause and a resume at once, though a piece failed in which another peer had sent wrong bytes', async () => {
  const torrent = await torrentOf([16 * MIB], 2 * MIB)
  const handle = await add(torrent, { sequential: true })
  const heard = vi.spyOn(engine.worker!, 'popAlerts')
  const { answer, release } = held()
  // slow enough that the alert of a failed piece is read before all has come
  const { reads } = serve(handle, torrent, { answer: async (bytes) => { await wait(50); return answer(bytes) } })
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1), { timeout: 5_000 })
  const other = await seeder(handle, torrent, 4 * MIB)
  wrong(other.sends)
  const failed = () => heard.mock.results.flatMap(({ value }) => (value as Alert[]).flatMap(({ message }) => message.match(/ piece (\d+) failed$/)?.[1] ?? []))
  // one that the other sent alone, and then the first, in which both had a part
  await vi.waitFor(() => expect(failed()).not.toEqual([]), { timeout: 15_000 })
  expect(failed()).not.toContain('0')
  release()
  await vi.waitFor(() => expect(failed()).toContain('0'), { timeout: 15_000, interval: 5 })
  expect(row(handle)!.status!.state).toBe(3)
  rig.send({ type: 'pause', handle })
  rig.send({ type: 'resume', handle })
  const asked = reads.length
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(asked), { timeout: 10_000 })
  await finished(handle)
  expect(Buffer.compare(kept(handle)[0]!, torrent.content[0]!)).toBe(0)
}, 60_000)

it('ends a plugin that goes at once, and goes on when it is back', async () => {
  const torrent = await torrentOf([6 * MIB + 1], 32 * 1024)
  const handle = await add(torrent)
  const { answer, release } = held()
  const first = serve(handle, torrent, { answer })
  await vi.waitFor(() => expect(engine.worker!.lastPeers(handle)).toHaveLength(1), { timeout: 5_000 })
  const asked = first.reads.length
  first.leave()
  release()
  await vi.waitFor(() => expect(engine.worker!.lastPeers(handle)).toEqual([]), { timeout: 5_000 })
  expect(first.reads).toHaveLength(asked)
  const second = serve(handle, torrent)
  await finished(handle)
  expect(first.reads).toHaveLength(asked)
  expect(second.reads.length).toBeGreaterThan(0)
  expect(Buffer.compare(kept(handle)[0]!, torrent.content[0]!)).toBe(0)
}, 40_000)

it('is asked again when more is wanted of a torrent that had all it was to get', async () => {
  const torrent = await torrentOf([200_001, 300_123], 32 * 1024)
  const handle = await add(torrent)
  rig.send({ type: 'set-plan', handle, wanted: [0], firstLast: false })
  const { reads } = serve(handle, torrent)
  await vi.waitFor(() => expect(row(handle)!.status!.state).toBe(4), { timeout: 10_000 })
  expect(piecesOf(handle)).toEqual([0, 1, 2, 3, 4, 5, 6])
  const asked = reads.length
  rig.send({ type: 'set-plan', handle, wanted: [0, 1], firstLast: false })
  await finished(handle)
  expect(reads.length).toBeGreaterThan(asked)
}, 40_000)

it('names a plugin in the peers list, and marks it apart from a peer that says the same name', async () => {
  const torrent = await torrentOf([6 * MIB + 1], 32 * 1024)
  const handle = await add(torrent)
  await seeder(handle, torrent, 100_000)
  rig.send({ type: 'inspect', handle })
  const detail = () => rig.of('state').at(-1)!.detail as TorrentDetail | null
  const other = await vi.waitFor(() => {
    const client = detail()?.peers[0]?.client
    expect(client).toMatch(/^libtorrent\//)
    return client!
  }, { timeout: 10_000 })
  const { leave } = serve(handle, torrent, { name: other, answer: held().answer })
  await vi.waitFor(() => {
    const rows = detail()!.peers.map(({ client, transport, plugin }) => ({ client, transport, plugin }))
    expect(rows).toHaveLength(2)
    expect(rows).toEqual(expect.arrayContaining([
      { client: other, transport: 'webrtc', plugin: undefined }, { client: other, transport: 'webrtc', plugin: true },
    ]))
  }, { timeout: 10_000 })
  // what a plugin that may read the peers is answered from
  rig.send({ type: 'torrent-detail', id: 1, handle })
  await vi.waitFor(() => expect(rig.of('answer')).toHaveLength(1))
  const { peers } = rig.of('answer')[0]!.value as TorrentDetail
  expect(peers.map(({ plugin }) => plugin)).toEqual(expect.arrayContaining([undefined, true]))
  // and while the engine still lists it, once it is gone
  const from = rig.of('state').length
  leave()
  await vi.waitFor(() => expect(detail()!.peers).toHaveLength(1), { timeout: 10_000 })
  const others = rig.of('state').slice(from).map((state) => (state.detail as TorrentDetail).peers.filter(({ plugin }) => !plugin).length)
  expect(others).toEqual(others.map(() => 1))
}, 40_000)
