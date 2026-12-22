import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { LIST_KEY, copiedKey, placesKey, resumeKey, thumbnailKey, torrentKey } from '../../src/torrent/library'
import { installWorkerGlobals } from '../utils/worker-rig'

/** A torrent removed from the library leaves nothing of its own in the browser, so one added again starts afresh. */

const HASH = 'a'.repeat(40)
const KEYS = [resumeKey(HASH), torrentKey(HASH), thumbnailKey(HASH), copiedKey(HASH), placesKey(HASH), 'ripple:source:' + HASH, 'ripple:trackers:' + HASH]
const store = vi.hoisted(() => new Map<string, unknown>())

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return { createSession: async () => fakeSession(), PRIORITY: { skip: 0 }, TORRENT_FLAG: { uploadMode: 1 } }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
}))

const kept = () => KEYS.filter((key) => store.has(key))

it('forgets all it kept of a torrent once the torrent is removed', async () => {
  const entry: Persisted = { infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/dl/' + HASH, addedAt: 1, started: false }
  store.set(LIST_KEY, [entry])
  for (const key of KEYS) store.set(key, new Uint8Array([1]))
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  // THE CONTROL: the start leaves them all
  expect(kept()).toEqual(KEYS)

  rig.send({ type: 'remove-missing', infoHash: HASH })
  await vi.waitFor(() => expect(rig.of('list').at(-1)?.list).toEqual([]))
  expect(kept()).toEqual([])
})
