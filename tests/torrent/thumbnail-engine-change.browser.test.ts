// The library makes the pictures one after the other, and the engine can be replaced meanwhile: the VPN is switched, or
// the tab that runs it is closed. The next engine numbers its torrents from 1 again, so once one was removed in this
// visit the same number is another film.
import type { TorrentSnapshot } from '../../src/torrent/client'
import type { Transport, TransportHost } from '../../src/torrent/engine-protocol'

import { delMany } from 'idb-keyval'
import { afterAll, expect, it, vi } from 'vitest'
import { renderHook } from 'vitest-browser-react'

import { createTorrentClient } from '../../src/torrent/client'
import { thumbnailKey } from '../../src/torrent/library'
import { thumbnailFor } from '../../src/torrent/thumbnail-store'
import { useThumbnailGeneration } from '../../src/torrent/use-thumbnails'

// a picture is the film's own first bytes, and the first film's takes until the test lets it end
const decoder = vi.hoisted(() => ({ first: null as Promise<void> | null }))
vi.mock('libav-wasm', () => ({
  makeThumbnailer: async ({ read }: { read: (offset: number, size: number) => Promise<ArrayBuffer> }) => ({
    init: async () => ({ indexes: [{ index: 0, timestamp: 60, pos: 0 }] }),
    readKeyframe: async () => {
      const wait = decoder.first
      decoder.first = null
      await wait
      return read(0, 1000)
    },
    destroy: async () => {},
  }),
}))

const MiB = 1024 * 1024
const FILMS = ['A', 'B', 'C']
const made: string[] = []
afterAll(() => delMany(made.map(thumbnailKey)))

/** An engine that runs the films, numbered from `first` on. */
const engine = (hashOf: (film: string) => string, first: number) => {
  let host!: TransportHost
  const transport = (h: TransportHost): Transport => {
    host = h
    return {
      post: (m: { type: string, id: number, handle: number, len: number }) => {
        if (m.type !== 'read') return
        const film = FILMS[m.handle - first]
        host.message(film
          ? { type: 'read-result', id: m.id, data: new Uint8Array(m.len).fill(film.charCodeAt(0)) }
          : { type: 'read-error', id: m.id, error: 'torrent removed' })
      },
      destroy: () => {}, pending: () => [],
    }
  }
  const state = () => host.message({
    type: 'state',
    torrents: FILMS.map((film, i) => ({
      handle: first + i, magnet: `magnet:?xt=urn:btih:${hashOf(film)}`, ephemeral: false,
      files: { storageIndex: i, pieceLength: MiB, numPieces: 8, totalSize: 8 * MiB, contentSize: 8 * MiB, files: [{ path: `${film}.mkv`, offset: 0, size: 8 * MiB, pad: false }] },
      bitfield: { numPieces: 8, pieceLength: MiB, length: 8, pieces: new Uint8Array([255]) },
      status: { state: 5 },
    }) as unknown as TorrentSnapshot),
  })
  return { transport, ready: () => host.message({ type: 'ready' }), state }
}

it.each([
  ['is never replaced', '0', 'never'],
  ['is replaced while the first is made', '1', 'at work'],
  ['is replaced while the kept pictures are still read', '2', 'at once'],
] as const)('gives each film its own picture when the engine %s', async (_, digit, replaced) => {
  const hashOf = (film: string) => film.charCodeAt(0).toString(16).padStart(39, '0') + digit
  made.push(...FILMS.map(hashOf))
  let decoded = () => {}
  decoder.first = new Promise((resolve) => { decoded = resolve })
  const client = createTorrentClient()
  let running = engine(hashOf, 2)
  client.useTransport(running.transport, true)
  const hook = await renderHook(() => useThumbnailGeneration(client))
  running.ready()
  running.state()
  if (replaced !== 'at once') await vi.waitFor(() => expect(decoder.first).toBeNull())
  if (replaced !== 'never') {
    running = engine(hashOf, 1)
    client.useTransport(running.transport, true)
    running.ready()
  }
  decoded()
  // an engine is ready before it has its torrents back, and then tells its state twice a second
  for (let i = 0; i < 6; i++) { await new Promise((resolve) => setTimeout(resolve, 100)); running.state() }
  await new Promise((resolve) => setTimeout(resolve, 100))
  const shown = await Promise.all(FILMS.map(async (film) => {
    const url = thumbnailFor(hashOf(film))
    return url && (await (await fetch(url)).text())[0]
  }))
  expect(shown).toEqual(FILMS)
  await hook.unmount()
  client.destroy()
})
