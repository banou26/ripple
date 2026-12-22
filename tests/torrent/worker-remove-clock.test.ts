// A torrent added while the computer's clock was ahead stays removed once the clock is right, and can be added again. The
// real worker, and the page's real pass with the account after each change.
import type { Persisted } from '../../src/torrent/library'

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 23, 12)
const FILM = 'f'.repeat(40)

/** This device's IndexedDB, and the account's files. */
const store = vi.hoisted(() => new Map<string, unknown>())
const cloud = vi.hoisted(() => new Map<string, string>())
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 ** 3 }) })

vi.mock('@fkn/lib', () => ({ account: {} }))
vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('@fkn/lib/cloud/fs', () => ({
  promises: {
    readFile: async (path: string) => {
      const hit = cloud.get(path)
      if (hit === undefined) throw Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })
      return hit
    },
    writeFile: async (path: string, data: string) => { cloud.set(path, data) },
  },
}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return { createSession: async () => fakeSession(), PRIORITY: { skip: 0, normal: 4, top: 7 }, TORRENT_FLAG: { uploadMode: 1, autoManaged: 64 } }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => structuredClone(store.get(key)),
  set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) },
  del: async (key: string) => { store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, structuredClone(fn(structuredClone(store.get(key))))) },
}))
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => ({}) }))
vi.mock('../../src/torrent/thumbnail-sync', () => ({
  forgetSyncedThumbnails: async () => {}, resetThumbnailSync: () => {}, syncThumbnails: async () => {},
}))
vi.mock('../../src/torrent/torrent-file-sync', () => ({
  followAccount: () => {}, forgetSyncedTorrentFiles: async () => {}, syncTorrentFiles: async () => {},
}))

const { BACKUP_PATH, publishBackupPass } = await import('../../src/torrent/use-cloud-backup')

const stored = () => (store.get('ripple:torrents') ?? []) as Persisted[]
/** Where the film is: running here, a row with no files here, or gone. */
const here = () => stored().map((e) => (e.started === false ? 'not on this device' : 'runs'))[0] ?? 'gone'
const inAccount = () => (JSON.parse(cloud.get(BACKUP_PATH) ?? '[]') as Persisted[]).length === 1

/** What a page does 3 s after its list changed, and what the worker does with the answer. */
const sync = async () => {
  const { published, removals } = await publishBackupPass(stored(), null)
  rig.send({ type: 'import-list', list: published, removed: removals })
  await new Promise((resolve) => setTimeout(resolve, 50))
}
const add = async () => {
  const before = rig.of('added').length
  rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + FILM })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(before + 1))
  await sync()
}
const remove = async () => {
  rig.send({ type: 'remove', handle: rig.of('added').at(-1)!.handle, deleteFiles: true })
  await vi.waitFor(() => expect(here()).toBe('gone'))
  await sync()
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
})
beforeEach(() => { store.clear(); cloud.clear() })
afterAll(() => { vi.useRealTimers() })

// the first is the control
it.each([['right', 0], ['three hours ahead', 3]])('stays removed when it was added with the clock %s, and stays when it is added again', async (_, ahead) => {
  vi.setSystemTime(NOW + ahead * HOUR)
  await add()
  expect([here(), inAccount()]).toEqual(['runs', true])

  vi.setSystemTime(NOW + 60_000)
  await remove()
  expect([here(), inAccount()]).toEqual(['gone', false])

  vi.setSystemTime(NOW + 120_000)
  await add()
  expect([here(), inAccount()]).toEqual(['runs', true])

  await remove()
  expect([here(), inAccount()]).toEqual(['gone', false])
})
