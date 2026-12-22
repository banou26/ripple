// A picture kept from an earlier visit is never made again, however early the engine says the film is on the device.
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'

import { delMany, set } from 'idb-keyval'
import { afterAll, expect, it, vi } from 'vitest'
import { renderHook } from 'vitest-browser-react'

import { LIST_KEY, thumbnailKey } from '../../src/torrent/library'
import { thumbnailFor } from '../../src/torrent/thumbnail-store'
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
