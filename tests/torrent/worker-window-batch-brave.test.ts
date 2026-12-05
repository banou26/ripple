import { describe, expect, it, vi } from 'vitest'

import { chunks, GiB, installBatch, MiB, usage } from '../utils/batch-rig'

/**
 * Two players on two files of one batch in stub's frame on Brave, which states a fixed 2 GiB in every context and
 * refuses no write past it (Brave 1.100.59, 12 GiB written, 2026-12-05). A stated figure is no ceiling until a write is
 * refused, so both download as on Chrome, past the 2 GiB, and nothing is called full.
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

const BATCH = 'a'.repeat(40)

const { rig, add, drops, full, grow, pass, refuseAt, watch, windowed } = installBatch(() => 2 * GiB)

describe('two players on two files of one batch, on Brave', () => {
  it('download both past the stated 2 GiB, and nothing is full until a write is refused', async () => {
    await import('../../src/torrent/worker')
    await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))
    const h = await add(BATCH, { sizes: [1400 * MiB, 1400 * MiB], chunks: [chunks(0, 10), []] })
    watch(h, 0, 'one')
    watch(h, 1, 'two')
    await pass()
    for (const held of [8, 15]) {
      grow(BATCH, 0, 22)
      grow(BATCH, 1, held)
      await pass()
    }
    // the second file still owes 440 MiB
    expect(usage()).toBeGreaterThan(2 * GiB + 300 * MiB)
    expect(windowed(h)).toBe(false)
    expect(drops(BATCH)).toEqual([])
    expect(full()).toEqual([])

    // THE CONTROL: the same numbers with a write refused there, which makes the room the usage at the refusal
    await refuseAt(usage())
    await vi.waitFor(() => expect(full().length).toBeGreaterThan(0), { timeout: 6_000 })
  }, 15_000)
})
