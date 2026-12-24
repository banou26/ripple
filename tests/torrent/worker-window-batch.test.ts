import { describe, expect, it, vi } from 'vitest'

import { C, chunks, GiB, installBatch, MiB, state } from '../utils/batch-rig'
import { sessions } from '../utils/worker-rig'
import { jumpingTime } from '../faster-time'

jumpingTime()

/**
 * A batch played in stub's frame with a fixed 2 GiB room: the same player moves to the next file of one temporary
 * torrent, and the file it left gives its room back once the next one needs it.
 *
 * The room is known once the browser refuses a write there, as Firefox does at its fixed quota. A stated 2 GiB alone
 * is no room: Brave states it and refuses nothing past it (`worker-window-batch-brave.test.ts`).
 */

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => (await import('../utils/batch-rig')).engine())
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: (await import('../utils/batch-rig')).hybridStorage,
}))
vi.mock('../../src/torrent/chunked-storage', async () => ({ createChunkedStorage: (await import('../utils/batch-rig')).chunkedStorage }))
vi.mock('idb-keyval', async () => (await import('../utils/batch-rig')).keyval())

const AMPLE = 'd'.repeat(40)
const WHOLE = 'a'.repeat(40)
const WINDOWED = 'b'.repeat(40)
const PACK = 'c'.repeat(40)
const BESIDE = 'e'.repeat(40)
const BUSY = 'f'.repeat(40)
const SPARE = '1'.repeat(40)
const COLD = '2'.repeat(40)
const TABS = '3'.repeat(40)
const PREPARED = '4'.repeat(40)
const READ = '5'.repeat(40)
const HANDED = '6'.repeat(40)
const REFUSED = '7'.repeat(40)
const HELD = '8'.repeat(40)
const SAVED = '9'.repeat(40)
const WAITING = '0'.repeat(40)
const MOVED = 'ab'.repeat(20)
const QUEUED = 'cd'.repeat(20)
const QUEUED_COLD = 'ef'.repeat(20)

const { rig, add, drops, full, grow, pass, refuseAt, tick, watch, windowed } = installBatch(() => 2 * GiB)

describe('the file a player left in a batch, on a fixed ceiling', () => {
  it('stays while the next one has room besides it', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
    await refuseAt(2 * GiB)
    const h = await add(AMPLE, { sizes: [320 * MiB, 1400 * MiB], chunks: [chunks(0, 5), []] })
    watch(h, 0)
    await pass()
    watch(h, 1)
    grow(AMPLE, 1, 10)
    await pass()
    await pass()
    expect(drops(AMPLE)).toEqual([])
    expect(full()).toEqual([])
  })

  it('stays while the next one plays through a window without its room', async () => {
    const h = await add(BESIDE, { sizes: [128 * MiB, 3 * GiB], chunks: [chunks(0, 2), []] })
    watch(h, 0)
    await pass()
    watch(h, 1)
    grow(BESIDE, 1, 4)
    await pass()
    await vi.waitFor(() => expect(windowed(h)).toBe(true))
    await pass()
    expect(drops(BESIDE)).toEqual([])
    expect(full()).toEqual([])
  })

  it('goes once the next one needs its room, after its pieces are forgotten and saved, and the origin is never full', async () => {
    const h = await add(WHOLE, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    // the drop waits on the save, so the next episode grows past the stated 2 GiB with the first still there
    let land = () => {}
    state.saving = new Promise<void>((resolve) => { land = resolve })
    watch(h, 1)
    await pass()
    grow(WHOLE, 1, 10)
    await pass()
    expect(full(), 'called full before the drop landed').toEqual([])
    expect(state.events).toContainEqual(['forget', h, 0])
    expect(drops(WHOLE)).toEqual([])
    land()
    state.saving = Promise.resolve()
    // all but its last chunk, whose last piece is also the next episode's first
    await vi.waitFor(() => expect(drops(WHOLE)).toEqual(chunks(0, 21).map((k) => [0, k])))
    expect(state.torrents.get(WHOLE)!.chunks[0]).toEqual([21])
    expect(state.events).not.toContainEqual(['forget', h, 84])
    const forgot = state.events.findIndex(([what, of, piece]) => what === 'forget' && of === h && piece === 0)
    const saved = state.events.findIndex(([what, of], i) => i > forgot && what === 'save' && of === h)
    const again = state.events.findIndex(([what, of, piece], i) => i > saved && what === 'forget' && of === h && piece === 0)
    const dropped = state.events.findIndex(([what, of, , chunk]) => what === 'drop' && of === WHOLE && chunk === 0)
    expect([forgot, saved, again].every((i) => i >= 0) && forgot < saved && saved < again && again < dropped).toBe(true)
    await pass()
    expect(full()).toEqual([])
  })

  it('goes for a next one bigger than the room once the one before held a window', async () => {
    const h = await add(WINDOWED, { sizes: [3 * GiB, 3 * GiB], chunks: [[...chunks(0, 26), 47], []] })
    watch(h, 0)
    await pass()
    await vi.waitFor(() => expect(windowed(h)).toBe(true))
    expect(drops(WINDOWED)).toEqual([])
    watch(h, 1)
    for (const held of [2, 4]) {
      grow(WINDOWED, 1, held)
      await pass()
    }
    expect(full(), 'called full').toEqual([])
    await vi.waitFor(() => expect(drops(WINDOWED)).toEqual([...chunks(0, 26), 47].map((k) => [0, k])))
    grow(WINDOWED, 1, 10)
    await pass()
    expect(windowed(h)).toBe(true)
    expect(full()).toEqual([])
  })

  it('never goes from a pack a download page holds or keeps a plan for', async () => {
    const h = await add(PACK, { sizes: [64 * MiB, 640 * MiB, 1400 * MiB], chunks: [[], chunks(0, 10), chunks(0, 2)] })
    rig.send({ type: 'watch', viewer: 'page', handle: h, fileIndex: 0, fromOffset: 0, held: true })
    rig.send({ type: 'set-plan', handle: h, wanted: [1] })
    watch(h, 2)
    await pass()
    grow(PACK, 2, 4)
    await pass()
    expect(drops(PACK)).toEqual([])
    // and with the page closed, its plan is still a download wanting the file
    rig.send({ type: 'unwatch', viewer: 'page' })
    grow(PACK, 2, 6)
    await pass()
    await pass()
    expect(drops(PACK)).toEqual([])
  })

  // a download page adds its magnet as temporary and holds it, and a save claims in bulk
  it('never goes from a torrent a download page holds, with no plan', async () => {
    const h = await add(HELD, { sizes: [64 * MiB, 1400 * MiB, 1400 * MiB], chunks: [[], chunks(0, 22), []] })
    rig.send({ type: 'watch', viewer: 'page', handle: h, fileIndex: 0, fromOffset: 0, held: true })
    watch(h, 2)
    grow(HELD, 2, 4)
    await pass()
    await pass()
    expect(drops(HELD)).toEqual([])
    rig.send({ type: 'unwatch', viewer: 'page' })
  })

  it('never goes from a torrent a save claims in bulk', async () => {
    const h = await add(SAVED, { sizes: [1400 * MiB, 1400 * MiB, 64 * MiB], chunks: [chunks(0, 22), [], []] })
    rig.send({ type: 'watch', viewer: 'save', handle: h, fileIndex: 2, fromOffset: 0, bulk: true })
    watch(h, 1)
    grow(SAVED, 1, 4)
    await pass()
    await pass()
    expect(drops(SAVED)).toEqual([])
    rig.send({ type: 'unwatch', viewer: 'save' })
  })

  it('tries again within a second when a piece of it was still downloading, not at the next pass', async () => {
    const h = await add(BUSY, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    state.busy = true
    watch(h, 1)
    await pass()
    expect(state.events).toContainEqual(['forget', h, 0])
    expect(drops(BUSY)).toEqual([])
    state.busy = false
    await vi.waitFor(() => expect(drops(BUSY)).toEqual(chunks(0, 21).map((k) => [0, k])), { timeout: 1_500 })
  })

  // the next one's window counts the cold cache as room, and only what the drop does not give back is owed of it
  it('gives up, in the same pass, the cold cache the next one\'s window was sized into', async () => {
    const cold = await add(COLD, { sizes: [128 * MiB], chunks: [chunks(0, 2)] })
    const h = await add(SPARE, { sizes: [1400 * MiB, 3 * GiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    expect(sessions[0]!.removed, 'THE CONTROL: the cache is in its grace').not.toContain(cold)
    // past its grace, with no pass in between
    vi.setSystemTime(Date.now() + 16_000)
    watch(h, 1)
    await pass()
    await vi.waitFor(() => expect(sessions[0]!.removed).toContain(cold), { timeout: 1_000 })
    await vi.waitFor(() => expect(windowed(h)).toBe(true))
    expect(full()).toEqual([])
  })

  // Stub's move lets go of the claim and claims the next file, which runs a pass of its own, so the test's pass queues
  // right behind the one whose drop gives the room
  it('sizes the next one\'s window into what the one before gave, in the pass queued behind the drop', async () => {
    const cold = await add(QUEUED_COLD, { sizes: [128 * MiB], chunks: [chunks(0, 2)] })
    const h = await add(QUEUED, { sizes: [1400 * MiB, 3 * GiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    await tick()
    // past its grace, with no pass in between
    vi.setSystemTime(Date.now() + 16_000)
    rig.send({ type: 'unwatch', viewer: 'player' })
    watch(h, 1)
    await pass()
    await vi.waitFor(() => expect(sessions[0]!.removed).toContain(cold), { timeout: 1_000 })
    await vi.waitFor(() => expect(drops(QUEUED)).toEqual(chunks(0, 21).map((k) => [0, k])))
    await vi.waitFor(() => expect(windowed(h)).toBe(true))
    expect(full()).toEqual([])
  }, 20_000)

  it('never goes from a file another player is on', async () => {
    const h = await add(TABS, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), []] })
    watch(h, 0, 'tab')
    await pass()
    watch(h, 1)
    grow(TABS, 1, 4)
    await pass()
    await pass()
    expect(drops(TABS)).toEqual([])
  })

  it('goes, and leaves the next one Stub prepares where it is', async () => {
    const h = await add(PREPARED, { sizes: [1400 * MiB, 1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), [], [0, 21]] })
    watch(h, 0)
    await pass()
    watch(h, 2, 'next', true)
    watch(h, 1)
    await pass()
    await vi.waitFor(() => expect(drops(PREPARED)).toEqual(chunks(0, 21).map((k) => [0, k])))
    await pass()
    expect(drops(PREPARED)).toEqual(chunks(0, 21).map((k) => [0, k]))
    expect(state.torrents.get(PREPARED)!.chunks[2]).toEqual([0, 21])
  })

  // a player lets go of its claim and claims the next file, while the one Stub prepares keeps the torrent claimed
  it('goes at the move, not at the next 10 s pass, beside the next one Stub prepares', async () => {
    const h = await add(MOVED, { sizes: [1400 * MiB, 1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), [0, 21], []] })
    watch(h, 0)
    await pass()
    watch(h, 1, 'next', true)
    await tick()
    rig.send({ type: 'unwatch', viewer: 'player' })
    watch(h, 1)
    await vi.waitFor(() => expect(drops(MOVED)).toEqual(chunks(0, 21).map((k) => [0, k])), { timeout: 2_000 })
  }, 15_000)

  it('keeps the chunk a read still waits on', async () => {
    const h = await add(READ, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    rig.send({ type: 'read', id: 'late', viewer: 'player', handle: h, fileIndex: 0, offset: 10 * C, len: MiB })
    watch(h, 1)
    await pass()
    await vi.waitFor(() => expect(drops(READ)).toEqual(chunks(0, 21).filter((k) => k !== 10).map((k) => [0, k])))
    await pass()
    expect(state.torrents.get(READ)!.chunks[0]).toEqual([10, 21])
  })

  it('keeps what a handover to Ripple\'s tab started while the drop was saving', async () => {
    const h = await add(HANDED, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), []] })
    watch(h, 0)
    await pass()
    let land = () => {}
    state.saving = new Promise<void>((resolve) => { land = resolve })
    watch(h, 1)
    await pass()
    expect(state.events).toContainEqual(['forget', h, 0])
    const from = state.events.length
    rig.send({ type: 'export-start', id: 'hand', infoHash: HANDED })
    // the handover has its lease once it asks for its own save
    await vi.waitFor(() => expect(state.events.slice(from)).toContainEqual(['saving', h]))
    land()
    state.saving = Promise.resolve()
    await vi.waitFor(() => expect(rig.of('answer').some((m) => m.id === 'hand')).toBe(true))
    await pass()
    expect(drops(HANDED)).toEqual([])
    rig.send({ type: 'export-end', infoHash: HANDED })
    await pass()
    await vi.waitFor(() => expect(drops(HANDED)).toEqual(chunks(0, 21).map((k) => [0, k])))
  })

  // a full verdict holds the pass in the orphan sweep for up to 4 s, so a broken case fails on its assertion
  it('owes nothing for a refused write of an episode it left', async () => {
    const h = await add(REFUSED, { sizes: [1400 * MiB, 1400 * MiB, 1400 * MiB], chunks: [chunks(0, 22), [], []] })
    watch(h, 0)
    await pass()
    // the next one's write is refused before the one before has given its room back
    watch(h, 1)
    state.refused.set(h, 1)
    await pass()
    await vi.waitFor(() => expect(drops(REFUSED)).toEqual(chunks(0, 21).map((k) => [0, k])))
    grow(REFUSED, 1, 22)
    await pass()
    watch(h, 2)
    await pass()
    await vi.waitFor(() => expect(state.torrents.get(REFUSED)!.chunks[1]).toEqual([]))
    grow(REFUSED, 2, 10)
    await pass()
    await pass()
    expect(full()).toEqual([])
  }, 15_000)

  it('still owes a refused write of a file a download page holds the torrent for', async () => {
    const h = await add(WAITING, { sizes: [64 * MiB, 3 * GiB, 320 * MiB], chunks: [[], chunks(0, 4), []] })
    rig.send({ type: 'watch', viewer: 'page', handle: h, fileIndex: 0, fromOffset: 0, held: true })
    state.refused.set(h, 1)
    watch(h, 2)
    await pass()
    await pass()
    expect(full(), 'a download page whose write was refused would wait with no line').not.toEqual([])
    rig.send({ type: 'unwatch', viewer: 'page' })
  }, 15_000)
})
