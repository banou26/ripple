import type { Persisted } from '../../src/torrent/library'

import { readFileSync } from 'node:fs'

import { expect, it, vi } from 'vitest'

import { LIST_KEY } from '../../src/torrent/library'
import { installWorkerGlobals } from '../utils/worker-rig'

/**
 * Queued commands (`resume`, `watch`) write to IndexedDB or update viewer claims on the serialized
 * command chain, while `read` is unqueued so playback never waits behind unrelated list writes.
 * Without ordering `read` behind an in-flight `resume` on the same handle, `resume` + `read`
 * overtakes `resume` whenever `commands` is behind an IndexedDB write and fails with `torrent paused`.
 */

const GiB = 1024 ** 3
const SINTEL = readFileSync(new URL('../../src/assets/sintel.torrent', import.meta.url))
const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10'

const state = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  holdWait: null as Promise<void> | null,
  onBlocked: null as (() => void) | null,
  readCalls: [] as { handle: number, fileIndex: number, offset: number, len: number, options: unknown, entryPaused?: boolean }[],
}))

const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * GiB }) })

const maybeHold = async (key: string) => {
  if (key !== LIST_KEY || !state.holdWait) return
  const wait = state.holdWait
  state.holdWait = null
  const notify = state.onBlocked
  state.onBlocked = null
  notify?.()
  await wait
}

const armHold = () => {
  let release!: () => void
  let markBlocked!: () => void
  state.holdWait = new Promise<void>((resolve) => { release = resolve })
  const blocked = new Promise<void>((resolve) => { markBlocked = resolve })
  state.onBlocked = markBlocked
  return { blocked, release }
}

vi.mock('@fkn/lib/net', () => ({ connect: () => { throw new Error('offline') }, createServer: () => ({ on () {}, listen () {}, close () {} }) }))
vi.mock('@fkn/lib/dgram', () => ({ createSocket: () => ({ on () {}, bind () {}, send () {}, close () {} }) }))
vi.mock('@fkn/lib/dns', () => ({ lookup: () => Promise.reject(new Error('offline')) }))
vi.mock('libtorrent-wasm', async (importOriginal) => {
  const real = await importOriginal<typeof import('libtorrent-wasm')>()
  return {
    ...real,
    createSession: async (options: Parameters<typeof real.createSession>[0]) => {
      const session = await real.createSession({ ...options, reserveListenPort: false, enableDht: false })
      session.read = async (handle, fileIndex, offset, len, readOpts) => {
        state.readCalls.push({
          handle,
          fileIndex,
          offset,
          len,
          options: readOpts ?? {},
          entryPaused: entry()?.paused,
        })
        return new Uint8Array(len)
      }
      return session
    },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({
    onNewStorage: () => {},
    onRemoveStorage: () => {},
    read: (_id: number, _fileIndex: number, _offset: number, len: number) => new Uint8Array(len),
    write: () => {},
    check: async () => 0,
    release: async () => {},
    stop: async () => {},
    deleteFiles: async () => {},
    usageOf: async () => 0,
    usageOfStorage: async () => 0,
    refusedFile: () => undefined,
  }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => state.store.get(key),
  set: async (key: string, value: unknown) => {
    await maybeHold(key)
    state.store.set(key, value)
  },
  del: async (key: string) => { state.store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => {
    await maybeHold(key)
    state.store.set(key, fn(state.store.get(key)))
  },
}))

const entry = () => ((state.store.get(LIST_KEY) as Persisted[] | undefined) ?? []).find((e) => e.infoHash === HASH)

const latestSnapshot = (handle: number) => {
  const snaps = rig.of('state').at(-1)?.torrents as { handle: number, userPaused: boolean }[] | undefined
  return snaps?.find((t) => t.handle === handle)
}

it('waits for a queued resume and bulk watch before executing an unqueued read', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('state')).toHaveLength(1), { timeout: 10_000 })

  rig.send({ type: 'add-torrent-file', bytes: new Uint8Array(SINTEL) })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1), { timeout: 10_000 })
  const handle = rig.of('added')[0]!.handle as number

  rig.send({ type: 'pause', handle })
  await vi.waitFor(() => {
    expect(entry()?.paused).toBe(true)
    expect(latestSnapshot(handle)?.userPaused).toBe(true)
  }, { timeout: 5_000 })

  const beforeCalls = state.readCalls.length
  const { blocked, release } = armHold()

  rig.send({ type: 'set-plan', handle, wanted: [0] })
  rig.send({ type: 'resume', handle })
  rig.send({ type: 'watch', viewer: 'dl:1', handle, fileIndex: 0, fromOffset: 0, held: false, bulk: true })
  rig.send({ type: 'read', id: 101, handle, fileIndex: 0, offset: 0, len: 16, prioritize: true, viewer: 'dl:1' })

  try {
    await blocked
    await new Promise((resolve) => setTimeout(resolve, 40))

    // While set-plan holds the queue, read must neither fail with `torrent paused` nor enter session.read yet.
    expect(rig.of('read-error')).toEqual([])
    expect(state.readCalls.slice(beforeCalls)).toEqual([])
  } finally {
    release()
  }

  await vi.waitFor(() => {
    expect(rig.of('read-result').some((m) => m.id === 101)).toBe(true)
  }, { timeout: 5_000 })

  expect(rig.of('read-error')).toEqual([])
  const calls = state.readCalls.slice(beforeCalls)
  expect(calls).toHaveLength(1)
  expect(calls[0]!.entryPaused).toBe(false)
  expect((calls[0]!.options as { deadlineMs?: unknown }).deadlineMs).toBeNull()
}, 60_000)

it('still refuses a read with torrent paused when pause follows resume', async () => {
  const handle = rig.of('added')[0]!.handle as number
  rig.send({ type: 'pause', handle })
  await vi.waitFor(() => expect(entry()?.paused).toBe(true), { timeout: 5_000 })

  const { blocked, release } = armHold()
  const beforeErrors = rig.of('read-error').length

  rig.send({ type: 'set-plan', handle, wanted: [0] })
  rig.send({ type: 'resume', handle })
  rig.send({ type: 'pause', handle })
  rig.send({ type: 'read', id: 102, handle, fileIndex: 0, offset: 0, len: 16, prioritize: true, viewer: 'dl:1' })

  try {
    await blocked
  } finally {
    release()
  }

  await vi.waitFor(() => {
    expect(rig.of('read-error').slice(beforeErrors).some((m) => m.id === 102)).toBe(true)
  }, { timeout: 5_000 })

  expect(rig.of('read-error').slice(beforeErrors)).toEqual([
    expect.objectContaining({ id: 102, error: { message: 'torrent paused' } }),
  ])
  expect(entry()?.paused).toBe(true)
}, 60_000)

it('honours cancel-read arriving while a read waits behind a queued resume', async () => {
  const handle = rig.of('added')[0]!.handle as number
  rig.send({ type: 'pause', handle })
  await vi.waitFor(() => expect(entry()?.paused).toBe(true), { timeout: 5_000 })

  const beforeCalls = state.readCalls.length
  const beforeResults = rig.of('read-result').length
  const beforeErrors = rig.of('read-error').length
  const { blocked, release } = armHold()

  rig.send({ type: 'set-plan', handle, wanted: [0] })
  rig.send({ type: 'resume', handle })
  rig.send({ type: 'read', id: 103, handle, fileIndex: 0, offset: 0, len: 16, prioritize: true, viewer: 'dl:1' })
  rig.send({ type: 'cancel-read', id: 103, handle })

  try {
    await blocked
    await new Promise((resolve) => setTimeout(resolve, 40))
  } finally {
    release()
  }

  await vi.waitFor(() => expect(entry()?.paused).toBe(false), { timeout: 5_000 })
  await new Promise((resolve) => setTimeout(resolve, 40))

  expect(state.readCalls.slice(beforeCalls)).toEqual([])
  expect(rig.of('read-result').slice(beforeResults).some((m) => m.id === 103)).toBe(false)
  expect(rig.of('read-error').slice(beforeErrors).some((m) => m.id === 103)).toBe(false)
}, 60_000)
