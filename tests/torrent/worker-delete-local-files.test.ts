import type { Persisted } from '../../src/torrent/library'

import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

import { isSessionScoped } from '../../src/torrent/engine-protocol'
import { installWorkerGlobals, sessions } from '../utils/worker-rig'

const state = vi.hoisted(() => {
  const encoder = new TextEncoder()
  const str = (value: string) => `${encoder.encode(value).length}:${value}`
  const pubInfo = `d6:lengthi11e4:name${str('Public.File')}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}e`
  const privInfo = `d6:lengthi11e4:name${str('Private.File')}12:piece lengthi16384e6:pieces20:${'p'.repeat(20)}7:privatei1ee`
  return {
    encoder,
    pubInfo,
    privInfo,
    blob: (infoDict: string) => encoder.encode(`d4:info${infoDict}e`),
    store: new Map<string, unknown>(),
    saveResult: new Map<number, Uint8Array>(),
    isPriv: new Set<number>(),
    unreported: new Set<number>(),
  }
})

const hashOf = (infoDict: string) => createHash('sha1').update(infoDict).digest('hex')
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 100 * 1024 * 1024 }) })

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => {
  const { DOWNLOADING, fakeSession } = await import('../utils/worker-rig')
  let next = 1
  const handles = new Map<string, number>()
  return {
    createSession: async () => fakeSession({
      addMagnet: (magnet: string) => {
        const h = next++
        handles.set(magnet, h)
        return h
      },
      addTorrentFile: () => next++,
      addTorrentWithResume: () => next++,
      isPrivate: (h: number) => state.isPriv.has(h),
      status: () => ({ ...DOWNLOADING, state: 4 }),
      popAlerts: () => [],
      files: () => null,
      saveResumeData: async (h: number) => state.saveResult.get(h) ?? new Uint8Array(),
    }),
    PRIORITY: { skip: 0, normal: 4, top: 7 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: () => ({ usageOf: async () => 0, usageOfStorage: async () => 0, refusedFile: () => undefined }),
}))
vi.mock('idb-keyval', () => ({
  get: async (key: string) => state.store.get(key),
  set: async (key: string, value: unknown) => { state.store.set(key, value) },
  del: async (key: string) => { state.store.delete(key) },
  update: async (key: string, fn: (prev: unknown) => unknown) => { state.store.set(key, fn(state.store.get(key))) },
}))

let seq = 0
const add = async (options: { hash?: string, savePath?: string, ephemeral?: boolean, private?: boolean } = {}) => {
  const hash = options.hash ?? (++seq).toString(16).padStart(40, '0')
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${hash}`, ...options, savePath: options.savePath?.replace('<hash>', hash) })
  await vi.waitFor(() => expect(rig.of('added').some((m) => String(m.magnet).endsWith(hash))).toBe(true))
  return { h: rig.of('added').find((m) => String(m.magnet).endsWith(hash))!.handle as number, hash }
}
const list = () => (state.store.get('ripple:torrents') as Persisted[] | undefined) ?? []
const entry = (hash: string) => list().find((e) => e.infoHash === hash)

describe('deleting local files while keeping the library entry', () => {
  it('marks delete-local-files as session-scoped so stale handles never survive an engine handover', () => {
    expect(isSessionScoped('delete-local-files')).toBe(true)
  })

  it('deletes OPFS files and resume data while keeping the row in the library as missing with .torrent intact', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

    const hash = hashOf(state.pubInfo)
    const { h } = await add({ hash, savePath: `/cache/${hash}`, ephemeral: true })
    state.store.set(`ripple:resume:${hash}`, state.blob(state.pubInfo))
    rig.send({ type: 'set-plan', handle: h, wanted: [0], firstLast: true })
    await vi.waitFor(() => expect(entry(hash)?.wantedFiles).toEqual([0]))

    rig.send({ type: 'delete-local-files', handle: h })
    await vi.waitFor(() => expect(entry(hash)?.started).toBe(false))

    expect(sessions.at(-1)!.removed).toContain(h)
    expect(state.store.has(`ripple:resume:${hash}`)).toBe(false)
    expect(state.store.get(`ripple:torrent:${hash}`)).toBeInstanceOf(Uint8Array)
    expect(state.store.get('ripple:removed')).toBeUndefined()
    expect(entry(hash)).toMatchObject({
      started: false,
      paused: false,
      ephemeral: false,
      savePath: `/dl/${hash}`,
      resumed: false,
      forced: false,
      seedStopped: false,
      seedBypass: false,
    })
    expect(entry(hash)?.wantedFiles).toBeUndefined()
  })

  it('never touches torrents stored in a granted folder or created from source files', async () => {
    const folder = await add({ savePath: '/native/<hash>' })
    const source = await add({ savePath: '/source/<hash>' })
    const beforeRemoved = [...sessions.at(-1)!.removed]

    for (const { h } of [folder, source]) rig.send({ type: 'delete-local-files', handle: h })
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(sessions.at(-1)!.removed).toEqual(beforeRemoved)
    expect(entry(folder.hash)?.started).toBe(true)
    expect(entry(source.hash)?.started).toBe(true)
  })

  it('preserves a private torrent metadata file from resume data, or refuses without dropping its bytes', async () => {
    const privHash = hashOf(state.privInfo)
    const kept = await add({ hash: privHash, savePath: `/dl/${privHash}` })
    state.isPriv.add(kept.h)
    state.saveResult.set(kept.h, state.blob(state.privInfo))

    rig.send({ type: 'delete-local-files', handle: kept.h })
    await vi.waitFor(() => expect(entry(privHash)?.started).toBe(false))
    expect(state.store.get(`ripple:torrent:${privHash}`)).toBeInstanceOf(Uint8Array)

    const missing = await add()
    state.isPriv.add(missing.h)
    const beforeFailed = rig.of('add-failed').length
    rig.send({ type: 'delete-local-files', handle: missing.h })
    await vi.waitFor(() => expect(rig.of('add-failed').length).toBeGreaterThan(beforeFailed))
    expect(entry(missing.hash)?.started).toBe(true)
    expect(sessions.at(-1)!.removed).not.toContain(missing.h)
  })
})
