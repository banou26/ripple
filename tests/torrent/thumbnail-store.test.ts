// A torrent's picture: kept ones come back together, so they appear with the library's rows and each is drawn once, and
// one is made of the film itself as soon as there is a scene of it to show.
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'

import { beforeEach, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, unknown>())
const defaults = vi.hoisted(() => () => ({
  opened: 0, drawn: [] as number[], every: 10, needsEnd: false, broken: false, unindexed: false, later: 'ok',
}))
const libav = vi.hoisted(() => defaults())
/**
 * A film with twelve keyframes, one `every` so many seconds, listed at its end as an .mkv does: until that is there, only
 * the first two are known. With `needsEnd` it cannot be opened before, as many an .mp4.
 */
vi.mock('libav-wasm', () => ({
  makeThumbnailer: async ({ read, length }: { read: (offset: number, size: number) => Promise<ArrayBuffer>, length: number }) => ({
    init: async () => {
      libav.opened++
      const whole = await read(length - 1000, 1000).then(() => true, () => false)
      if (libav.broken || (libav.needsEnd && !whole)) throw new Error('no index')
      if (libav.unindexed) return { indexes: [] }
      return { indexes: Array.from({ length: whole ? 12 : 2 }, (_, index) => ({ index, timestamp: index * libav.every, pos: index * length / 12 })) }
    },
    readKeyframe: async (timestamp: number) => {
      libav.drawn.push(timestamp)
      if (timestamp && libav.later === 'refused') throw new Error('past the end')
      return timestamp && libav.later === 'empty' ? new ArrayBuffer(0) : new Uint8Array([1]).buffer
    },
    destroy: async () => {},
  }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  getMany: async (keys: string[]) => keys.map((key) => store.get(key)),
  set: async () => {},
  del: async () => {},
}))
const { considerThumbnails, loadCachedThumbnails, subscribeThumbnails, thumbnailFor } = await import('../../src/torrent/thumbnail-store')

const PIECE = 1 << 20
const file = (path: string, size: number) => ({ path, size: size * PIECE, pad: false })
/** Files of so many pieces each, one after the other, the pieces named in `held` on the device. */
const torrent = (hash: string, files: ReturnType<typeof file>[], held: (piece: number) => boolean, over: { ephemeral?: boolean, state?: number } = {}) => {
  const numPieces = files.reduce((sum, { size }) => sum + size / PIECE, 0)
  const pieces = new Uint8Array(Math.ceil(numPieces / 8))
  for (let piece = 0; piece < numPieces; piece++) if (held(piece)) pieces[piece >> 3]! |= 0x80 >> (piece & 7)
  let end = 0
  const placed = files.map((one) => ({ ...one, offset: (end += one.size) - one.size }))
  return {
    handle: 1, magnet: `magnet:?xt=urn:btih:${hash}`, ephemeral: over.ephemeral === true,
    files: { storageIndex: 0, pieceLength: PIECE, numPieces, totalSize: end, contentSize: end, files: placed },
    bitfield: { numPieces, pieceLength: PIECE, length: numPieces, pieces }, status: { state: over.state ?? 3 },
  } as unknown as TorrentSnapshot
}
const client = { read: async (_handle: number, _file: number, _offset: number, length: number) => new Uint8Array(length) } as unknown as TorrentClient
/** What the library page does with each state of the engine. */
const tell = async (snapshot: TorrentSnapshot, eligible?: (index: number) => boolean) => {
  considerThumbnails(client, [snapshot], { publicPath: '/', workerUrl: '/' }, eligible)
  await new Promise((resolve) => setTimeout(resolve, 5))
}

beforeEach(() => { Object.assign(libav, defaults()) })

it('brings back every stored picture at once, and leaves out a torrent with none', async () => {
  store.set('ripple:thumb:a', new Blob(['a']))
  store.set('ripple:thumb:c', new Blob(['c']))
  const drawn: boolean[][] = []
  subscribeThumbnails(() => drawn.push(['a', 'b', 'c'].map((hash) => thumbnailFor(hash) !== null)))
  await loadCachedThumbnails(['a', 'b', 'c'])
  expect(drawn).toEqual([[true, false, true]])
})

it('waits past a film\'s black first seconds for a scene of it, while more of it is coming', async () => {
  const hash = 'a'.repeat(40)
  const film = [file('Film.mkv', 120)]
  await tell(torrent(hash, film, (piece) => piece < 60))
  expect(libav.opened, 'the half that is there was looked into').toBe(1)
  expect(thumbnailFor(hash)).toBeNull()

  // its end arrives, and with it the list of its keyframes, while a part of the middle is still missing
  await tell(torrent(hash, film, (piece) => piece < 70 || piece > 90))
  expect(thumbnailFor(hash)).not.toBeNull()
  expect(libav.drawn).toEqual([110])
})

it('takes what there is of a clip shorter than that, once it is whole', async () => {
  const hash = 'b'.repeat(40)
  Object.assign(libav, { every: 1, needsEnd: true })
  const clip = [file('Clip.mp4', 100)]
  // each miss waits for 5 percent more, which a film missed at 97 percent never gets
  await tell(torrent(hash, clip, (piece) => piece < 97))
  expect(libav.opened).toBe(1)
  for (let state = 0; state < 3; state++) await tell(torrent(hash, clip, () => true, { state: 5 }))
  expect(thumbnailFor(hash)).not.toBeNull()
  expect(libav.opened).toBe(2)
})

it('looks once into a whole film it can make no picture of', async () => {
  libav.broken = true
  for (let state = 0; state < 3; state++) await tell(torrent('d'.repeat(40), [file('Film.avi', 100)], () => true, { state: 5 }))
  expect(libav.opened).toBe(1)
})

const PACK = [file('Pack/Film.mkv', 120), file('Pack/Extras/poster.jpg', 2)]
it.each([
  ['a film watched out of its pack', { ephemeral: true }],
  ['a finished download that left the image out', { state: 4 }],
])('makes the picture of %s from the film, not from an image nobody fetches', async (what, over) => {
  const hash = (what.length % 10).toString().repeat(40)
  await tell(torrent(hash, PACK, (piece) => piece < 120, over))
  expect(thumbnailFor(hash)).not.toBeNull()
  expect(libav.drawn).toEqual([110])
})

it('waits for a pack\'s own image while it is being fetched, and takes it over the film', async () => {
  const hash = 'c'.repeat(40)
  await tell(torrent(hash, PACK, (piece) => piece < 120))
  expect(thumbnailFor(hash)).toBeNull()
  await tell(torrent(hash, PACK, () => true, { state: 5 }))
  expect(thumbnailFor(hash)).not.toBeNull()
  expect(libav.opened, 'the film was not needed').toBe(0)
})

it('waits for the image a link asked for, which its download page fetches', async () => {
  const hash = 'e'.repeat(40)
  await tell(torrent(hash, PACK, (piece) => piece < 120, { ephemeral: true }), () => true)
  expect(thumbnailFor(hash)).toBeNull()
})

it('waits for a recording with no index to finish, then asks past its opening', async () => {
  libav.unindexed = true
  const hash = 'f'.repeat(40)
  const recording = [file('Recording.ts', 120)]
  await tell(torrent(hash, recording, (piece) => piece < 60))
  expect(libav.opened).toBe(1)
  expect(libav.drawn).toEqual([])
  expect(thumbnailFor(hash)).toBeNull()
  await tell(torrent(hash, recording, () => true, { state: 5 }))
  expect(libav.drawn).toEqual([30])
  expect(thumbnailFor(hash)).not.toBeNull()
})

it.each(['empty', 'refused'])('tries the beginning of a short clip if a later frame is %s', async (later) => {
  Object.assign(libav, { unindexed: true, later })
  const hash = (later === 'empty' ? 'ab' : 'cd').repeat(20)
  await tell(torrent(hash, [file('Clip.mpg', 2)], () => true, { state: 5 }))
  expect(libav.drawn).toEqual([30, 0])
  expect(thumbnailFor(hash)).not.toBeNull()
})
