/**
 * A stored record the browser cannot read back, as Chromium answers for good once a crash or a power cut took the file it
 * keeps a value over 64 KB in. The real worker over a stand-in engine and database, and the page's real rows.
 */
import type { TorrentSnapshot } from '../../src/torrent/client'
import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { intl } from '../../src/i18n'
import { LIST_KEY, resumeKey, torrentKey } from '../../src/torrent/library'
import { libraryRows } from '../../src/torrent/use-torrents'
import { fakeDir, fakeFile, installWorkerGlobals } from '../utils/worker-rig'

const [FIRST, SECOND, THIRD, FOURTH] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40)) as [string, string, string, string]
const magnetOf = (infoHash: string, name: string) => `magnet:?xt=urn:btih:${infoHash}&dn=${name}`

const store = vi.hoisted(() => new Map<string, unknown>())
/** The records that cannot be read, until they are written again. */
const lost = vi.hoisted(() => new Set<string>())
const engine = vi.hoisted(() => ({ added: [] as string[], refuses: '' }))

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async () => {
      let next = 1
      const add = (from: string) => (what: string | Uint8Array) => {
        const name = typeof what === 'string' ? new URLSearchParams(what.slice('magnet:?'.length)).get('dn') : new TextDecoder().decode(what)
        engine.added.push(`${name} from its ${from}`)
        return engine.added.at(-1) === engine.refuses ? -2 >>> 0 : next++
      }
      return fakeSession({
        addTorrentWithResume: add('saved state'), addTorrentFile: add('.torrent'), addMagnet: add('magnet'),
        status: () => DOWNLOADING, pauseTorrent: () => {}, resumeTorrent: () => {}, saveResumeData: async () => new Uint8Array([1]),
      })
    },
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 2, autoManaged: 32, paused: 16 },
  }
})
vi.mock('idb-keyval', () => ({
  get: async (key: string) => {
    // Chromium 149's own error, measured with the record's file deleted
    if (lost.has(key)) throw new DOMException('Data lost due to missing file. Affected record should be considered irrecoverable', 'NotReadableError')
    return structuredClone(store.get(key))
  },
  set: async (key: string, value: unknown) => { lost.delete(key); store.set(key, structuredClone(value)) },
  del: async (key: string) => { lost.delete(key); store.delete(key) },
  // idb-keyval's own waits for the read to succeed and for nothing else
  update: (key: string, fn: (prev: unknown) => unknown) => {
    if (lost.has(key)) return new Promise(() => {})
    store.set(key, structuredClone(fn(structuredClone(store.get(key)))))
    return Promise.resolve()
  },
}))

const entry = (infoHash: string, name: string): Persisted => ({
  infoHash, magnet: magnetOf(infoHash, name), savePath: '/dl/' + infoHash, name, addedAt: 1, started: true, paused: false,
})
const saved = (name: string) => new TextEncoder().encode(name)

beforeEach(() => {
  vi.useFakeTimers()
  store.clear()
  store.set(LIST_KEY, [entry(FIRST, 'First'), entry(SECOND, 'Second'), entry(THIRD, 'Third')])
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); lost.clear(); engine.refuses = '' })

/** Opens Ripple, and answers how each row reads two minutes later. */
const visit = async () => {
  vi.clearAllTimers()
  vi.resetModules()
  engine.added.length = 0
  const rig = installWorkerGlobals({
    estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }),
    // the films' own files, or it all reads as storage the browser cleared
    root: fakeDir('', [fakeDir('dl', [FIRST, SECOND, THIRD].map((infoHash) => fakeDir(infoHash, [fakeFile('film.mkv', 1)])))]),
  })
  await import('../../src/torrent/worker')
  await vi.advanceTimersByTimeAsync(120_000)
  expect(rig.of('ready')).toHaveLength(1)
  const rows = libraryRows(rig.of('state').at(-1)!.torrents as TorrentSnapshot[], rig.of('list').at(-1)!.list as Persisted[], intl)
  return { rig, rows: Object.fromEntries(rows.map(({ name, state }) => [name, state === 'starting' || state === 'missing' ? state : 'runs'])) }
}
const ALL_RUN = { First: 'runs', Second: 'runs', Third: 'runs' }

it('starts a torrent whose saved state is lost from its .torrent, and those after it', async () => {
  store.set(resumeKey(SECOND), saved('Second'))
  store.set(torrentKey(SECOND), saved('Second'))
  // THE CONTROL: with both there it goes on from its saved state
  expect((await visit()).rows).toEqual(ALL_RUN)
  expect(engine.added).toEqual(['First from its magnet', 'Second from its saved state', 'Third from its magnet'])

  lost.add(resumeKey(SECOND))
  expect((await visit()).rows).toEqual(ALL_RUN)
  expect(engine.added[1]).toBe('Second from its .torrent')
})

it('starts one with both records lost from its magnet', async () => {
  lost.add(resumeKey(SECOND)).add(torrentKey(SECOND))
  expect((await visit()).rows).toEqual(ALL_RUN)
  expect(engine.added[1]).toBe('Second from its magnet')
})

it('never starts a private one from its magnet, and leaves a row that has its buttons', async () => {
  store.set(LIST_KEY, [entry(FIRST, 'First'), { ...entry(SECOND, 'Second'), private: true }, entry(THIRD, 'Third')])
  lost.add(resumeKey(SECOND)).add(torrentKey(SECOND))
  expect((await visit()).rows).toEqual({ ...ALL_RUN, Second: 'missing' })
  expect(engine.added).toEqual(['First from its magnet', 'Third from its magnet'])
})

it('goes on to the .torrent when the engine refuses the saved state', async () => {
  store.set(resumeKey(SECOND), saved('Second'))
  store.set(torrentKey(SECOND), saved('Second'))
  engine.refuses = 'Second from its saved state'
  expect((await visit()).rows).toEqual(ALL_RUN)
  expect(engine.added.slice(1, 3)).toEqual(['Second from its saved state', 'Second from its .torrent'])
})

it('leaves a row that has its buttons when the engine takes a torrent from nothing', async () => {
  engine.refuses = 'Second from its magnet'
  expect((await visit()).rows).toEqual({ ...ALL_RUN, Second: 'missing' })
})

it('starts the others when one fails in a way nobody thought of', async () => {
  store.set(LIST_KEY, [entry(FIRST, 'First'), { ...entry(SECOND, 'Second'), magnet: undefined }, entry(THIRD, 'Third')])
  await visit()
  expect(engine.added).toEqual(['First from its magnet', 'Third from its magnet'])
})

/** Sends the worker one of the page's commands, and answers what the library then holds. */
const after = async ({ rig }: Awaited<ReturnType<typeof visit>>, command: Record<string, unknown>) => {
  rig.send(command)
  await vi.advanceTimersByTimeAsync(1_000)
  return (rig.of('list').at(-1)!.list as Persisted[]).map((e) => e.infoHash)
}

it('goes on from a copy of the list when the list itself is lost, and still takes a torrent', async () => {
  await after(await visit(), { type: 'set-location', infoHash: FIRST, to: 'folder' })
  lost.add(LIST_KEY)
  const next = await visit()
  expect(next.rows).toEqual(ALL_RUN)
  expect(await after(next, { type: 'add-magnet', magnet: magnetOf(FOURTH, 'Fourth') })).toEqual([FIRST, SECOND, THIRD, FOURTH])
})

it('keeps no removed torrent in that copy', async () => {
  const first = await visit()
  // or the copy would be due with the removal, whatever it says
  await after(first, { type: 'set-location', infoHash: FIRST, to: 'folder' })
  expect(await after(first, { type: 'remove', handle: 2, deleteFiles: true })).toEqual([FIRST, THIRD])
  lost.add(LIST_KEY)
  const next = await visit()
  expect(next.rows).toEqual({ First: 'runs', Third: 'runs' })

  // nor any once another account empties the library
  await after(next, { type: 'set-location', infoHash: FIRST, to: 'browser' })
  expect(await after(next, { type: 'clear-list' })).toEqual([])
  lost.add(LIST_KEY)
  expect((await visit()).rows).toEqual({})
})
