// The real engine reads a magnet's .torrent off a peer without asking it for a piece, and the torrent can be added after.
import type { Session } from 'libtorrent-wasm'
import type { Persisted } from '../../src/torrent/library'

import { readFileSync } from 'node:fs'
import { duplexPair } from 'node:stream'

import { expect, it, vi } from 'vitest'

import { LIST_KEY } from '../../src/torrent/library'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { installWorkerGlobals } from '../utils/worker-rig'

const SINTEL = readFileSync(new URL('../../src/assets/sintel.torrent', import.meta.url))
const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10'
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Sintel`

const engine = vi.hoisted(() => ({
  worker: null as Session | null,
  create: null as null | ((storage: unknown) => Promise<Session>),
  written: 0,
}))
const store = vi.hoisted(() => new Map<string, unknown>())
/** Files kept in memory, counting what is written: a reader writes nothing. */
const memory = vi.hoisted(() => () => ({
  onNewStorage: () => {},
  onRemoveStorage: () => {},
  read: (_id: number, _file: number, _offset: number, length: number) => new Uint8Array(length),
  write: () => { engine.written++ },
  usageOf: async () => 0,
  usageOfStorage: async () => 0,
  refusedFile: () => undefined,
}))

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
  createHybridStorage: () => memory(),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

it('reads a magnet off a peer, asks it for no piece, and has the torrent added after it', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1), { timeout: 10_000 })
  const seeder = await engine.create!(memory())
  const seeding = seeder.addTorrentFile(new Uint8Array(SINTEL), '/seed')
  await vi.waitFor(() => { seeder.popAlerts(); expect(seeder.infohash(seeding)).toBe(HASH) }, { timeout: 5_000 })
  seeder.resumeTorrent(seeding)

  rig.send({ type: 'read-magnet', id: 1, magnet: MAGNET })
  const reader = await vi.waitFor(() => { const [h] = engine.worker!.torrents(); expect(h).toBeDefined(); return h! }, { timeout: 5_000 })
  await vi.waitFor(() => expect(engine.worker!.infohash(reader)).toBe(HASH), { timeout: 5_000 })
  const [near, far] = duplexPair()
  engine.worker!.addPeerStream(reader, near)
  seeder.addPeerStream(seeding, far)

  const answer = await vi.waitFor(() => { seeder.popAlerts(); expect(rig.of('answer')).toHaveLength(1); return rig.of('answer')[0]! }, { timeout: 15_000 })
  expect(await readTorrentFile(answer.value as Uint8Array)).toMatchObject({ name: 'Sintel', files: expect.any(Array) })
  expect(engine.worker!.torrents()).toEqual([])
  expect(engine.written).toBe(0)

  rig.send({ type: 'add-torrent-file', bytes: answer.value, magnet: MAGNET, savePath: `/dl/${HASH}`, firstLast: false })
  await vi.waitFor(() => expect((store.get(LIST_KEY) as Persisted[] | undefined)?.[0]).toMatchObject({ infoHash: HASH, magnet: MAGNET, started: true }), { timeout: 10_000 })
  await vi.waitFor(() => {
    const [torrent] = rig.of('state').at(-1)!.torrents as { files: unknown, status: { flags: number } | null }[]
    expect(torrent!.files).not.toBeNull()
    // out of the upload mode its reader was in
    expect(torrent!.status!.flags & 1).toBe(0)
  }, { timeout: 5_000 })
}, 60_000)

it('has a torrent added while its magnet is read run as any other', async () => {
  const hash = 'e'.repeat(40)
  rig.send({ type: 'read-magnet', id: 2, magnet: `magnet:?xt=urn:btih:${hash}` })
  await vi.waitFor(() => expect(engine.worker!.torrents()).toHaveLength(2), { timeout: 5_000 })
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${hash}` })
  await vi.waitFor(() => {
    const torrents = rig.of('state').at(-1)!.torrents as { magnet: string, status: { flags: number, savePath: string } | null }[]
    const status = torrents.find((torrent) => torrent.magnet.includes(hash))?.status
    expect(status?.savePath).toBe(`/dl/${hash}`)
    expect(status!.flags & 1).toBe(0)
  }, { timeout: 5_000 })
}, 15_000)
