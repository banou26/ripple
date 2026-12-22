import type { Persisted } from '../../src/torrent/library'

import { expect, it, vi } from 'vitest'

import { SYNCED_FILE_CAP } from '../../src/torrent/library'
import { installWorkerGlobals } from '../utils/worker-rig'
import { STORED_FILES } from './padded-pack'

/** The file list a torrent leaves in the library, which names its files on a device that does not run it. */
const [PACK, SONGS] = ['a'.repeat(40), 'b'.repeat(40)]

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10_000_000_000 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  const { paddedPack } = await import('./padded-pack')
  const pack = paddedPack({}, []).files!
  const songs = { ...pack, files: Array.from({ length: 250 }, (_, i) => ({ path: `Songs/${i}.flac`, size: 1_000, offset: i * 1_000, pad: false })) }
  return {
    // a layout is there from the first pass, as a magnet's is once the swarm has sent it
    createSession: async () => fakeSession({ files: (handle: number) => (handle === 1 ? pack : songs) }),
    PRIORITY: { skip: 0 }, TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

const filesOf = (infoHash: string) => (rig.of('list').at(-1)?.list as Persisted[] | undefined)?.find((e) => e.infoHash === infoHash)?.files

it('says each file\'s number in the engine\'s list where the padding before it makes it another than its place', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
  for (const infoHash of [PACK, SONGS]) rig.send({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:' + infoHash })
  await vi.waitFor(() => expect(filesOf(SONGS)).toBeTruthy(), { timeout: 5_000 })
  expect(filesOf(PACK)).toEqual(STORED_FILES)
  // the longest list it keeps, with nothing to say of files that are where they were
  expect(filesOf(SONGS)).toEqual(Array.from({ length: SYNCED_FILE_CAP }, (_, i) => ({ name: `Songs/${i}.flac`, size: 1_000 })))
  expect(rig.of('worker-error')).toEqual([])
})

it('takes the account\'s list for one stored without those numbers, and keeps its own otherwise', async () => {
  const [OLD, NEW] = ['c'.repeat(40), 'd'.repeat(40)]
  const entry = (infoHash: string, files: Persisted['files']): Persisted => ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl', addedAt: 1, files })
  const unnumbered = STORED_FILES.map(({ name, size }) => ({ name, size }))
  rig.send({ type: 'import-list', list: [entry(OLD, unnumbered), entry(NEW, STORED_FILES)] })
  await vi.waitFor(() => expect(filesOf(OLD)).toEqual(unnumbered))
  rig.send({ type: 'import-list', list: [entry(OLD, STORED_FILES), entry(NEW, unnumbered)] })
  await vi.waitFor(() => expect(filesOf(OLD)).toEqual(STORED_FILES))
  expect(filesOf(NEW)).toEqual(STORED_FILES)
})
