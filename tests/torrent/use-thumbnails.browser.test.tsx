// A picture kept from an earlier visit is never made again, however early the engine says the film is on the device.
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'

import { delMany, get, set } from 'idb-keyval'
import { afterAll, expect, it, vi } from 'vitest'
import { renderHook } from 'vitest-browser-react'

import { LIST_KEY, thumbnailKey } from '../../src/torrent/library'
import { considerThumbnails, forgetThumbnail, loadCachedThumbnails, thumbnailFor } from '../../src/torrent/thumbnail-store'
import { opaqueName, syncThumbnails, thumbPath } from '../../src/torrent/thumbnail-sync'
import { useThumbnailGeneration } from '../../src/torrent/use-thumbnails'

const made = vi.hoisted(() => ({ decoders: 0 }))
vi.mock('libav-wasm', () => ({ makeThumbnailer: async () => { made.decoders++; throw new Error('no decoder here') } }))

const MiB = 1024 * 1024
const hashes = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'))
const finished = (infoHash: string, handle: number) => ({
  handle,
  magnet: 'magnet:?xt=urn:btih:' + infoHash,
  files: { storageIndex: handle, pieceLength: MiB, numPieces: 8, totalSize: 8 * MiB, contentSize: 8 * MiB, files: [{ path: 'film.mkv', offset: 0, size: 8 * MiB, pad: false }] },
  bitfield: { numPieces: 8, pieceLength: MiB, length: 8 * MiB, pieces: new Uint8Array([255]) },
  status: { state: 5 },
}) as unknown as TorrentSnapshot

// other files share this browser's store
afterAll(() => delMany([LIST_KEY, ...hashes.map(thumbnailKey)]))

it('waits for the kept pictures before it makes any', async () => {
  await set(LIST_KEY, hashes.map((infoHash) => ({ infoHash })))
  for (const hash of hashes) await set(thumbnailKey(hash), new Blob(['x'], { type: 'image/webp' }))
  // the engine's first word comes with the page's own first effect, before any read of the store can have ended
  const client = {
    onState: (cb: (all: TorrentSnapshot[]) => void) => { cb(hashes.map(finished)); return () => {} },
    onEngineReset: () => () => {},
  } as unknown as TorrentClient
  await renderHook(() => useThumbnailGeneration(client))
  await vi.waitFor(() => expect(hashes.every((hash) => thumbnailFor(hash))).toBe(true), { timeout: 5_000 })
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(made.decoders).toBe(0)
})

const account = new Map<string, Uint8Array>()
const downloads: string[] = []
const uploads: string[] = []
let waiting: Promise<void> | undefined
vi.mock('@fkn/lib/cloud/fs', () => ({
  promises: {
    readdir: async (dir: string) => [...account.keys()].filter((path) => path.startsWith(dir + '/')).map((path) => path.slice(dir.length + 1)),
    readFile: async (path: string) => {
      if (path === 'ripple/thumbnail-key') return new Uint8Array(32)
      downloads.push(path)
      await waiting
      return account.get(path)
    },
    writeFile: async (path: string) => { uploads.push(path) },
  },
}))

it('moves on to the seventh picture after this device failed to make the first six', async () => {
  const films = Array.from({ length: 7 }, (_, i) => (i + 1000).toString(16).padStart(40, '0'))
  const keys = films.map(thumbnailKey)
  try {
    downloads.length = uploads.length = 0
    const before = made.decoders
    considerThumbnails({} as TorrentClient, films.map(finished), { publicPath: '/', workerUrl: '/' })
    await vi.waitFor(() => expect(made.decoders).toBe(before + films.length))
    for (const hash of films) account.set(thumbPath(await opaqueName(hash)), new TextEncoder().encode(hash))
    await syncThumbnails(films)
    expect(downloads).toHaveLength(6)
    await syncThumbnails(films)
    expect(downloads).toHaveLength(7)
    const pictures = await Promise.all(films.map(async (hash) => {
      const url = thumbnailFor(hash)
      return url && (await fetch(url)).text()
    }))
    expect(pictures).toEqual(films)
    expect(uploads).toEqual([])
  } finally {
    await delMany([...keys, 'ripple:thumb-pushed'])
  }
})

it('forgets a saved picture even while the library is reading it', async () => {
  const hash = '6d'.repeat(20)
  await set(thumbnailKey(hash), new Blob(['removed']))
  const reading = loadCachedThumbnails([hash])
  await forgetThumbnail(hash)
  await reading
  expect(thumbnailFor(hash)).toBeNull()
})

it('a removal while a picture comes from the account leaves no copy here', async () => {
  const hash = '6e'.repeat(20)
  const path = thumbPath(await opaqueName(hash))
  account.set(path, new Uint8Array([9]))
  const gate = Promise.withResolvers<void>()
  waiting = gate.promise
  try {
    const reading = syncThumbnails([hash])
    await vi.waitFor(() => expect(downloads).toContain(path))
    await forgetThumbnail(hash)
    gate.resolve()
    await reading
    expect(await get(thumbnailKey(hash))).toBeUndefined()
    expect(thumbnailFor(hash)).toBeNull()
  } finally {
    gate.resolve()
    waiting = undefined
    await delMany([thumbnailKey(hash), 'ripple:thumb-pushed'])
  }
})
