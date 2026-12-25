// A pack bigger than the room the browser gives Ripple (10 GB in Firefox whatever the disk, 2 GiB here), saved into one
// zip from a link. The save writes one episode after the other and never goes back to one it has written, so each gives
// its room to the ones still to come.
import { beforeAll, expect, it, vi } from 'vitest'

import { C, chunks, GiB, installBatch, MiB, state, usage } from '../utils/batch-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => (await import('../utils/batch-rig')).engine())
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: (await import('../utils/batch-rig')).hybridStorage,
}))
vi.mock('../../src/torrent/chunked-storage', async () => ({ createChunkedStorage: (await import('../utils/batch-rig')).chunkedStorage }))
vi.mock('idb-keyval', async () => (await import('../utils/batch-rig')).keyval())

const ROOM = 2 * GiB
const EPISODE = 1400 * MiB
const WHOLE = Math.ceil(EPISODE / C)

const { rig, add, drops, full, pass } = installBatch(() => ROOM)

beforeAll(async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
})

/** The page's claim as it starts a save of these files. Its reads then follow one another through them. */
const saves = (handle: number, needs: number[]) =>
  rig.send({ type: 'watch', viewer: 'page', handle, fileIndex: needs[0], fromOffset: 0, held: false, bulk: true, needs })
const reads = (handle: number, fileIndex: number, offset = 0) =>
  rig.send({ type: 'read', id: `${handle} ${fileIndex} ${offset}`, viewer: 'page', handle, fileIndex, offset, len: 8 * MiB })

/** The swarm sends the episode being read, and the browser refuses a write past the room. Whether all of it came in. */
const arrives = async (h: number, hash: string, episode: number) => {
  const held = state.torrents.get(hash)!.chunks
  reads(h, episode)
  // three steps bring a whole episode, and the rest is for a refused write and the room it gets
  for (let step = 0; step < 7 && held[episode]!.length < WHOLE; step++) {
    const fits = Math.min(8, WHOLE - held[episode]!.length, Math.floor((ROOM - usage()) / C))
    if (fits > 0) held[episode] = chunks(0, held[episode]!.length + fits)
    // the storage keeps this record until the torrent goes
    else state.refused.set(h, episode)
    await pass()
  }
  for (const answer of state.reading.splice(0)) answer()
  return held[episode]!.length === WHOLE
}

it('gets the whole of it into the zip, an episode at a time', async () => {
  const hash = 'a'.repeat(40)
  const h = await add(hash, { sizes: [EPISODE, EPISODE, EPISODE], chunks: [[], [], []] })
  // what the page plans as it starts: these three, of a pack with more
  rig.send({ type: 'set-plan', handle: h, wanted: [0, 1, 2], firstLast: false })
  saves(h, [0, 1, 2])
  for (const episode of [0, 1, 2]) expect(await arrives(h, hash, episode), `episode ${episode + 1}`).toBe(true)
  expect(full()).toEqual([])
}, 90_000)

it('saves the last one alone, though the ones before it hold the room', async () => {
  const hash = 'b'.repeat(40)
  const h = await add(hash, { sizes: [EPISODE, EPISODE, EPISODE], chunks: [chunks(0, WHOLE), chunks(0, 8), []] })
  rig.send({ type: 'set-plan', handle: h, wanted: [2], firstLast: false })
  saves(h, [2])
  expect(await arrives(h, hash, 2)).toBe(true)
  expect(full()).toEqual([])
}, 60_000)

it('keeps what is still to come, and everything once the save is over', async () => {
  const hash = 'c'.repeat(40)
  const h = await add(hash, { sizes: [EPISODE, EPISODE, EPISODE], chunks: [chunks(0, 6), chunks(0, 8), chunks(0, 8)] })
  saves(h, [1, 2])
  // well into its first file, which moves the page's claim along in it
  reads(h, 1, 640 * MiB)
  await arrives(h, hash, 1)
  expect(new Set(drops(hash).map(([file]) => file))).toEqual(new Set([0]))

  // the page holds the torrent again, its files there for the next save
  const given = drops(hash).length
  rig.send({ type: 'watch', viewer: 'page', handle: h, fileIndex: 0, fromOffset: 0, held: true })
  rig.send({ type: 'watch', viewer: 'player', handle: h, fileIndex: 2, fromOffset: 0 })
  await arrives(h, hash, 2)
  expect(drops(hash)).toHaveLength(given)
}, 60_000)

it('does not call the browser full over a file it has yet to come to', async () => {
  const hash = 'd'.repeat(40)
  const h = await add(hash, { sizes: [EPISODE, EPISODE, EPISODE], chunks: [chunks(0, WHOLE), chunks(0, 8), []] })
  saves(h, [0, 1, 2])
  // the browser took less than it had said, while the save still writes the first
  state.refused.set(h, 1)
  await pass()
  expect(full()).toEqual([])
  expect(await arrives(h, hash, 1), 'the save came to it').toBe(true)
  expect(full()).toEqual([])
}, 60_000)
