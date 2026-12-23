import { describe, expect, it } from 'vitest'

import {
  ALLOWANCE_CHUNKS, LEAST_CHUNKS, chunkBytesFor, chunksReached, isWindowed, piecesOf, planWindow, shareRoom, shouldTrickle, windowShares,
} from '../../src/torrent/window-plan'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const C = 64 * MiB
// a 25 GiB remux with 16 MiB pieces, alone in its torrent, in the stub frame's 10 GiB on Firefox
const FILM = { offset: 0, size: 25 * GiB, pieceLength: 16 * MiB }
const ROOM = 10 * GiB
const LAST = 25 * GiB / C - 1
const BUDGET = ROOM / C - ALLOWANCE_CHUNKS
// a gigabyte ahead of the reader, and 128 MiB past it
const RUNWAY = 16
const SLACK = 2

const plan = (reader: number, held: number[] = [], file = FILM, room = ROOM, pinned = [] as { start: number, end: number }[]) =>
  planWindow({ file, chunkBytes: C, room, reader, held, pinned })

const chunks = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
const dropped = (p: ReturnType<typeof plan>, held: number[]) => held.filter((k) => !p!.keep.includes(k))

describe('the window over a file bigger than the room', () => {
  it('keeps the head and the tail, and gives the rest of the room to a stretch from the reader and the slack past it', () => {
    const p = plan(0)!
    expect(BUDGET).toBe(157)
    expect(p.want).toEqual([
      { start: 0, end: 4 },
      { start: 0, end: 154 * 4 },
      { start: 154 * 4, end: (154 + SLACK) * 4 },
      { start: LAST * 4, end: (LAST + 1) * 4 },
    ])
    expect(p.ahead).toEqual({ start: 0, end: 154 * 4 })
    expect(p.slack).toEqual({ start: 154 * 4, end: (154 + SLACK) * 4 })
    expect(p.keep).toEqual([...chunks(0, 156), LAST])
  })

  it('keeps all it holds while reading on, and stops the stretch where the room is full', () => {
    const held = [...chunks(0, 156), LAST]
    const p = plan(100 * C, held)!
    expect(p.ahead).toEqual({ start: 100 * 4, end: 154 * 4 })
    expect(dropped(p, held)).toEqual([])
  })

  it('gives up the oldest of what was watched once the runway needs its room', () => {
    const held = [...chunks(0, 156), LAST]
    const p = plan(140 * C, held)!
    expect(p.ahead).toEqual({ start: 140 * 4, end: (140 + RUNWAY) * 4 })
    // the slack past the runway is two chunks it does not hold yet
    expect(dropped(p, held)).toEqual([1, 2])
    expect(p.keep).toHaveLength(BUDGET)
  })

  it('keeps what was watched behind a seek forward until the new stretch needs the room, the farthest going first', () => {
    // read up to chunk 216, then a seek to just past it: the runway and its slack are 18 chunks it
    // does not hold, which is all that has to go
    const held = [0, ...chunks(64, 216), LAST]
    const p = plan(217 * C, held)!
    expect(dropped(p, held)).toEqual(chunks(64, 79))
    expect(p.ahead).toEqual({ start: 217 * 4, end: (217 + RUNWAY) * 4 })
    // THE CONTROL: a seek one chunk earlier, onto what is held, gives up the same, so there is no
    // cliff at the edge of what was watched
    expect(dropped(plan(216 * C, held), held)).toEqual(chunks(64, 79))
  })

  it('keeps what was watched ahead of a seek back, giving up its far end first', () => {
    const held = [0, ...chunks(164, 316), LAST]
    const p = plan(20 * C, held)!
    expect(dropped(p, held)).toEqual(chunks(301, 316))
    expect(p.ahead).toEqual({ start: 20 * 4, end: (20 + RUNWAY) * 4 })
  })

  it('leaves the slack before the last chunk at the end of the file, and wants everything once the reader is past it', () => {
    const end = plan(390 * C, chunks(244, 400))!
    expect(end.slack).toEqual({ start: (LAST - SLACK) * 4, end: LAST * 4 })
    expect(end.want).toContainEqual(end.slack)
    const past = plan(LAST * C - 10 * MiB, chunks(246, 400))!
    expect(past.ahead).toEqual({ start: (LAST - 1) * 4, end: (LAST + 1) * 4 })
    expect(past.slack).toEqual({ start: 0, end: 0 })
    expect(past.want).toContainEqual(past.ahead)
  })

  it('keeps what is behind the reader over what is as far ahead of it', () => {
    // a room of 24 chunks has one more than the runway, the ends and the slack need
    const held = [0, 40, 160, LAST]
    expect(dropped(plan(100 * C, held, FILM, 24 * C), held)).toEqual([160])
  })

  it('keeps what another reader is reading, and counts it against the room', () => {
    const pinned = [piecesOf(FILM, 300 * C, 300 * C + 8 * MiB)]
    const p = plan(0, [], FILM, ROOM, pinned)!
    expect(p.keep).toContain(300)
    expect(p.ahead.end).toBe(153 * 4)
    expect(p.keep).toHaveLength(BUDGET)
    // and a held chunk it reads stays however far it is from the reader
    const held = [...chunks(0, 156), 300, LAST]
    expect(dropped(plan(140 * C, held, FILM, ROOM, pinned), held)).not.toContain(300)
  })

  it('plans nothing for a file that fits, or for a room too small to hold a window', () => {
    expect(plan(0, [], { ...FILM, size: ROOM })).toBeNull()
    expect(plan(0, [], FILM, (LEAST_CHUNKS - 1) * C)).toBeNull()
    expect(plan(0, [], FILM, LEAST_CHUNKS * C)).not.toBeNull()
    expect(isWindowed(ROOM + 1, ROOM, C)).toBe(true)
  })
})

// what Chrome 159 lets a private window write, 5 to 7 % of the machine's memory, less the margin a room leaves out
const PRIVATE = { '4 GB': 270e6 - 64 * MiB, '8 GB': 430e6 - 64 * MiB, '16 GB': 934e6 - 64 * MiB }

describe('the room a private window has', () => {
  it.each(Object.entries(PRIVATE))('plays a film through on a computer with %s, never past its room', (_memory, room) => {
    const film = { offset: 0, size: 1.6 * GiB, pieceLength: 4 * MiB }
    const chunkBytes = chunkBytesFor(film.size)
    const last = Math.ceil(film.size / chunkBytes) - 1
    let held: number[] = []
    for (let reader = 0; reader < film.size; reader += 8 * MiB) {
      const p = planWindow({ file: film, chunkBytes, room, reader, held })!
      const at = Math.floor(reader / chunkBytes)
      expect(p.keep.length * chunkBytes).toBeLessThanOrEqual(room - ALLOWANCE_CHUNKS * chunkBytes)
      expect(p.keep).toEqual(expect.arrayContaining([0, at, Math.min(at + 1, last), last]))
      // requests already under way fill a slack of 8 MiB, and the torrent then finishes and drops its seeds
      if (p.slack.end) expect((p.slack.end - p.slack.start) * film.pieceLength).toBeGreaterThanOrEqual(32 * MiB)
      held = p.keep
    }
  })

  it('is no window in chunks of 64 MiB on a computer with 8 GB, nor for a runway of a gigabyte on any of them', () => {
    expect(isWindowed(1.6 * GiB, PRIVATE['8 GB'], C)).toBe(false)
    for (const room of Object.values(PRIVATE)) expect(room).toBeLessThan(GiB)
  })
})

describe('the shares of a window', () => {
  it('are its whole room, up to a gigabyte ahead of the reader and 128 MiB past that', () => {
    for (const chunkBytes of [16 * MiB, 32 * MiB, C]) {
      for (let n = LEAST_CHUNKS; n < 1200; n++) {
        const { slack, runway } = windowShares(n * chunkBytes, chunkBytes)
        expect(slack).toBeGreaterThanOrEqual(2)
        expect(runway).toBeGreaterThanOrEqual(2)
        const all = 2 + ALLOWANCE_CHUNKS + slack + runway
        if (runway * chunkBytes < GiB) expect(all).toBe(n)
        else expect({ all: all <= n, runway: runway * chunkBytes, slack: slack * chunkBytes }).toEqual({ all: true, runway: GiB, slack: 128 * MiB })
      }
    }
  })
})

describe('the chunks of a new torrent', () => {
  it('are small for a film, and at most some 512 up to 32 GiB', () => {
    expect([1, 8 * GiB, 8 * GiB + 1, 16 * GiB, 16 * GiB + 1, 100 * GiB].map((size) => chunkBytesFor(size) / MiB)).toEqual([16, 16, 32, 32, 64, 64])
    for (let size = GiB; size <= 32 * GiB; size += GiB) expect(size / chunkBytesFor(size)).toBeLessThanOrEqual(512)
  })
})

describe('pieces that do not fall on chunk edges', () => {
  // the same film 3 MiB into its torrent, so every chunk edge is mid-piece
  const film = { ...FILM, offset: 3 * MiB }

  it('keeps a chunk a wanted piece reaches into', () => {
    // THE CONTROL: aligned, the slack's last piece ends on the chunk edge
    expect(chunksReached(FILM, C, [plan(0)!.slack])).toEqual(new Set([154, 155]))
    const p = plan(0, [], film)!
    // its first piece starts in the chunk before it and its last ends in the chunk after
    const reached = chunksReached(film, C, [p.slack])
    expect(reached.size).toBe(SLACK + 2)
    for (const k of reached) expect(p.keep).toContain(k)
  })

  it('takes the chunks pieces spill into out of the stretch, so the window still fits its room', () => {
    expect(plan(0, [], film)!.ahead.end).toBeLessThan(plan(0)!.ahead.end)
    expect(plan(0, [], film)!.keep.length).toBeLessThanOrEqual(BUDGET)
    expect(plan(200 * C, chunks(0, LAST + 1), film)!.keep).toHaveLength(BUDGET)
  })
})

describe('the room watched cache files share', () => {
  it('splits it evenly between two films bigger than it', () => {
    expect(shareRoom([25 * GiB, 25 * GiB], 10 * GiB)).toEqual([5 * GiB, 5 * GiB])
  })

  it('gives a file that fits its size and the rest of the room to the other', () => {
    expect(shareRoom([25 * GiB, GiB], 10 * GiB)).toEqual([9 * GiB, GiB])
    // alone, a film has all of it
    expect(shareRoom([25 * GiB], 10 * GiB)).toEqual([10 * GiB])
  })
})

describe('the trickle', () => {
  it('holds the torrent once all ahead is held or the room is short, and only then', () => {
    expect(shouldTrickle(true, 10 * GiB, C)).toBe(true)
    expect(shouldTrickle(false, C - 1, C)).toBe(true)
    // a full window leaves the allowance, three chunks, and that is not short
    expect(shouldTrickle(false, 3 * C, C)).toBe(false)
    expect(shouldTrickle(false, C, C)).toBe(false)
  })
})
