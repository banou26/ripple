// A library's stored pictures come back together, so they appear with its rows and each is drawn once.
import { expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, unknown>())
vi.mock('libav-wasm', () => ({}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  getMany: async (keys: string[]) => keys.map((key) => store.get(key)),
  set: async () => {},
  del: async () => {},
}))
const { loadCachedThumbnails, subscribeThumbnails, thumbnailFor } = await import('../../src/torrent/thumbnail-store')

it('brings back every stored picture at once, and leaves out a torrent with none', async () => {
  store.set('ripple:thumb:a', new Blob(['a']))
  store.set('ripple:thumb:c', new Blob(['c']))
  const drawn: boolean[][] = []
  subscribeThumbnails(() => drawn.push(['a', 'b', 'c'].map((hash) => thumbnailFor(hash) !== null)))
  await loadCachedThumbnails(['a', 'b', 'c'])
  expect(drawn).toEqual([[true, false, true]])
})
