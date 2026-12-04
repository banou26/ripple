import { describe, expect, it, vi } from 'vitest'

import { chunks, GiB, installBatch, MiB, state } from '../utils/batch-rig'

/**
 * A batch in a Chrome private window: Chrome states usage + 10 GiB and refuses a write at a limit it never states
 * (3.81 GiB in Stub's frame, 2026-12-05), so the first refusal shows the ceiling, and from then on what a refused
 * write owes counts only for a file something still writes. One session, so the second case runs under the ceiling
 * the first one's refusal showed.
 */

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', async () => (await import('../utils/batch-rig')).engine())
vi.mock('../../src/torrent/hybrid-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/hybrid-storage')>()),
  createHybridStorage: (await import('../utils/batch-rig')).hybridStorage,
}))
vi.mock('../../src/torrent/chunked-storage', async () => ({ createChunkedStorage: (await import('../utils/batch-rig')).chunkedStorage }))
vi.mock('idb-keyval', async () => (await import('../utils/batch-rig')).keyval(false))

const FILM = 'a'.repeat(40)
const EPISODES = 'b'.repeat(40)

const { rig, add, drops, full, grow, pass, watch, windowed } = installBatch((used) => used + 10 * GiB)

describe('the file a player left in a batch, after a refused write on a ceiling that floats', () => {
  it('owes nothing for the film it was refused on, once the player is on the next file', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
    const h = await add(FILM, { sizes: [8 * GiB, GiB], chunks: [chunks(0, 58), []] })
    watch(h, 0)
    await pass()
    await vi.waitFor(() => expect(windowed(h), 'THE CONTROL: a film is not windowed while its writes land').toBe(false))
    state.refused.set(h, 0)
    await pass()
    await vi.waitFor(() => expect(windowed(h)).toBe(true))
    watch(h, 1)
    await pass()
    await vi.waitFor(() => expect(state.torrents.get(FILM)!.chunks[0]).toEqual([]))
    expect(drops(FILM).length).toBeGreaterThan(0)
    grow(FILM, 1, 16)
    await pass()
    await pass()
    expect(full()).toEqual([])
  })

  // a full verdict holds the pass in the orphan sweep for up to 4 s, so a broken case fails on its assertion
  it('owes nothing for an episode it was refused on, once the next ones fill the room again', async () => {
    const h = await add(EPISODES, { sizes: Array.from({ length: 4 }, () => 1400 * MiB), chunks: [chunks(0, 22), [], [], []] })
    watch(h, 0)
    state.refused.set(h, 0)
    await pass()
    watch(h, 1)
    grow(EPISODES, 1, 22)
    await pass()
    watch(h, 2)
    await pass()
    await vi.waitFor(() => expect(state.torrents.get(EPISODES)!.chunks.slice(0, 2)).toEqual([[], []]))
    grow(EPISODES, 2, 22)
    await pass()
    watch(h, 3)
    grow(EPISODES, 3, 14)
    await pass()
    await pass()
    expect(full()).toEqual([])
  }, 15_000)
})
