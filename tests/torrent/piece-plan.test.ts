import { describe, expect, it } from 'vitest'

import { PRIORITY } from 'libtorrent-wasm'

import { DEFAULT_WINDOW_BYTES, ownPieces, piecePlan, planIsDefault, tailOf } from '../../src/torrent/piece-plan'

/**
 * The priority map for a torrent nobody is watching.
 *
 * libtorrent's map is written whole, so the two settings that shape it have to be expressed in one
 * pass: a pass that knows about the file selection and not about first-and-last-first silently
 * undoes the other. That is also why this exists at all. `clearStreamWindow` fills every piece with
 * normal, and it runs for any torrent with no viewers, including on restore, so a selection that
 * lives only in libtorrent's head is gone after a reload.
 *
 * The case worth staring at is the boundary piece. A piece straddling a wanted file and a skipped
 * one has to be fetched, because there is no way to ask for half a piece, and refusing it would
 * stall the file somebody actually asked for.
 */

const PIECE = 1000
// three files, one per 10 pieces, laid out end to end
const files = [
  { offset: 0, size: 10_000 },
  { offset: 10_000, size: 10_000 },
  { offset: 20_000, size: 10_000 },
]
const base = { files, pieceLength: PIECE, numPieces: 30 }

const counts = (map: Uint8Array) => {
  const out: Record<number, number> = {}
  for (const value of map) out[value] = (out[value] ?? 0) + 1
  return out
}

describe('with nothing chosen at all', () => {
  it('is the ordinary map, every piece normal', () => {
    const map = piecePlan(base)
    expect(map).toHaveLength(30)
    expect(counts(map)).toEqual({ [PRIORITY.normal]: 30 })
  })

  it('says so, so the engine need not be told', () => {
    expect(planIsDefault({})).toBe(true)
    expect(planIsDefault({ wanted: [0] })).toBe(false)
    expect(planIsDefault({ firstLast: true })).toBe(false)
  })

  /**
   * An empty selection is NOT the same as no selection, and conflating them is the dangerous
   * direction: `undefined` means "everything", `[]` means "nothing", and answering "everything" for
   * `[]` downloads a torrent the person deselected entirely.
   */
  it('treats no selection and an empty selection as different things', () => {
    expect(counts(piecePlan({ ...base, wanted: undefined }))).toEqual({ [PRIORITY.normal]: 30 })
    expect(counts(piecePlan({ ...base, wanted: [] }))).toEqual({ [PRIORITY.skip]: 30 })
  })
})

describe('honouring a file selection', () => {
  it('skips the pieces of files nobody asked for', () => {
    const map = piecePlan({ ...base, wanted: [1] })
    expect(map.slice(0, 10).every((p) => p === PRIORITY.skip)).toBe(true)
    expect(map.slice(10, 20).every((p) => p === PRIORITY.normal)).toBe(true)
    expect(map.slice(20).every((p) => p === PRIORITY.skip)).toBe(true)
  })

  /** the one that stalls a download if it is got wrong */
  it('keeps a piece that straddles a wanted file and a skipped one', () => {
    // a wanted file starting halfway through piece 5, so piece 5 belongs to both
    const straddling = [{ offset: 0, size: 5_500 }, { offset: 5_500, size: 4_500 }]
    const map = piecePlan({ files: straddling, pieceLength: PIECE, numPieces: 10, wanted: [1] })
    expect(map[5]).toBe(PRIORITY.normal)
    expect(map[4]).toBe(PRIORITY.skip)
    expect(map[6]).toBe(PRIORITY.normal)
  })

  it('ignores a zero length file, which covers no piece of its own', () => {
    const withEmpty = [{ offset: 0, size: 0 }, { offset: 0, size: 10_000 }]
    const map = piecePlan({ files: withEmpty, pieceLength: PIECE, numPieces: 10, wanted: [0] })
    expect(counts(map)).toEqual({ [PRIORITY.skip]: 10 })
  })

  it('ignores an index naming a file that is not there', () => {
    expect(counts(piecePlan({ ...base, wanted: [0, 99] }))).toEqual({ [PRIORITY.normal]: 10, [PRIORITY.skip]: 20 })
  })
})

describe('first and last pieces first', () => {
  it('tops the head and the tail of each file and leaves the middle alone', () => {
    // a 2000 byte window over 1000 byte pieces is two pieces at each end
    const map = piecePlan({ ...base, firstLast: true, windowBytes: 2000 })
    for (const start of [0, 10, 20]) {
      expect(map[start], `head of the file at ${start}`).toBe(PRIORITY.top)
      expect(map[start + 1]).toBe(PRIORITY.top)
      expect(map[start + 5], 'the middle').toBe(PRIORITY.normal)
      expect(map[start + 8]).toBe(PRIORITY.top)
      expect(map[start + 9], `tail of the file at ${start}`).toBe(PRIORITY.top)
    }
  })

  it('never lifts a file nobody asked for', () => {
    const map = piecePlan({ ...base, wanted: [1], firstLast: true, windowBytes: 2000 })
    expect(map.slice(0, 10).every((p) => p === PRIORITY.skip)).toBe(true)
    expect(map[10]).toBe(PRIORITY.top)
    expect(map[19]).toBe(PRIORITY.top)
    expect(map[15]).toBe(PRIORITY.normal)
    expect(map.slice(20).every((p) => p === PRIORITY.skip)).toBe(true)
  })

  it('copes with a file smaller than the window, without running off either end', () => {
    const tiny = [{ offset: 0, size: 900 }]
    const map = piecePlan({ files: tiny, pieceLength: PIECE, numPieces: 1, firstLast: true })
    expect([...map]).toEqual([PRIORITY.top])
  })

  it('never writes outside the map, whatever the window', () => {
    for (const windowBytes of [1, 1000, DEFAULT_WINDOW_BYTES, 1e9]) {
      const map = piecePlan({ ...base, firstLast: true, windowBytes })
      expect(map).toHaveLength(30)
      expect([...map].every((p) => p >= 0 && p <= PRIORITY.top)).toBe(true)
    }
  })

  it('tops every piece of a file the window swallows whole', () => {
    const map = piecePlan({ ...base, firstLast: true, windowBytes: 1e9 })
    expect(counts(map)).toEqual({ [PRIORITY.top]: 30 })
  })

  it('uses at least one piece per end even for a window smaller than a piece', () => {
    const map = piecePlan({ ...base, firstLast: true, windowBytes: 1 })
    expect(map[0]).toBe(PRIORITY.top)
    expect(map[9]).toBe(PRIORITY.top)
    expect(map[5]).toBe(PRIORITY.normal)
  })
})

// a of 2.5 pieces, b of 3 and c of 2.5: b shares piece 2 with a and piece 5 with c
describe('the pieces a file holds alone', () => {
  const L = 1024
  const abc = [{ offset: 0, size: 2.5 * L }, { offset: 2.5 * L, size: 3 * L }, { offset: 5.5 * L, size: 2.5 * L }]

  it('are a middle file\'s inner pieces while both neighbours are kept, its tail at its last piece', () => {
    expect(ownPieces(abc, L, 1, new Set([0, 2]))).toEqual({ start: 3, end: 5 })
    expect(tailOf(abc[1]!, L, { start: 3, end: 5 })).toBe(2.5 * L)
  })

  it('take in a shared piece once its other file is left out', () => {
    expect(ownPieces(abc, L, 1, new Set([0]))).toEqual({ start: 3, end: 6 })
    expect(tailOf(abc[1]!, L, { start: 3, end: 6 })).toBeNull()
    expect(ownPieces(abc, L, 1, new Set())).toEqual({ start: 2, end: 6 })
  })

  it('never count a pad or an empty file as kept', () => {
    const padded = [{ offset: 0, size: 2.5 * L }, { offset: 2.5 * L, size: 0.5 * L, pad: true }, { offset: 3 * L, size: 2 * L }, { offset: 5 * L, size: 0 }]
    expect(ownPieces(padded, L, 0, new Set([1, 2, 3]))).toEqual({ start: 0, end: 3 })
  })

  it('are none for a small file inside a piece it shares', () => {
    const small = [{ offset: 0, size: 0.4 * L }, { offset: 0.4 * L, size: 0.2 * L }, { offset: 0.6 * L, size: 2 * L }]
    expect(ownPieces(small, L, 1, new Set([0, 2]))).toBeNull()
    expect(ownPieces(small, L, 1, new Set())).toEqual({ start: 0, end: 1 })
  })

  it('are the first and the last file\'s own ends', () => {
    expect(ownPieces(abc, L, 0, new Set([1, 2]))).toEqual({ start: 0, end: 2 })
    expect(ownPieces(abc, L, 2, new Set([0, 1]))).toEqual({ start: 6, end: 8 })
  })

  it('are none for an empty file', () => {
    expect(ownPieces([{ offset: 0, size: L }, { offset: L, size: 0 }], L, 1, new Set())).toBeNull()
  })

  it('are what a look at every file finds, in any mix of small, big, empty, padded and left out files', () => {
    // a made-up number between 0 and 1, the same in every run
    let seed = 7
    const next = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
    for (let torrent = 0; torrent < 300; torrent++) {
      let offset = 0
      const mixed = Array.from({ length: 1 + Math.floor(next() * 12) }, () => {
        const size = next() < 0.2 ? 0 : Math.floor(next() * (next() < 0.5 ? 0.6 : 4) * L)
        const file = { offset, size, pad: next() < 0.15 }
        offset += size
        return file
      })
      const keep = new Set(mixed.flatMap((_, i) => (next() < 0.5 ? [i] : [])))
      for (const [i, file] of mixed.entries()) {
        const others = mixed.filter((other, k) => k !== i && keep.has(k) && !other.pad && other.size > 0)
        const free = Array.from({ length: Math.ceil(offset / L) }, (_, piece) => piece).filter((piece) =>
          file.size > 0 && file.offset < (piece + 1) * L && file.offset + file.size > piece * L
          && !others.some((other) => other.offset < (piece + 1) * L && other.offset + other.size > piece * L))
        expect(ownPieces(mixed, L, i, keep)).toEqual(free.length ? { start: free[0], end: free.at(-1)! + 1 } : null)
      }
    }
  })

  it('are found without a look through the whole torrent, which the dock asks for each row it draws', () => {
    let looks = 0
    const many = new Proxy(Array.from({ length: 20_000 }, (_, i) => ({ offset: i * 0.3 * L, size: 0.3 * L })), {
      get: (list, key, self) => { if (typeof key === 'string' && /^\d+$/.test(key)) looks++; return Reflect.get(list, key, self) },
    })
    expect(ownPieces(many, L, 10_000, new Set([1, 19_999]))).toEqual({ start: 3000, end: 3001 })
    expect(looks).toBeLessThan(100)
  })
})
