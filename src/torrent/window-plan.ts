/*
 * What stays on disk of a watched cache file bigger than its room, in chunks of `chunked-storage.ts`: its first chunk
 * (the container header), its last (the index a demuxer reads on seeks), a stretch ahead of the reader, and as much of
 * what it already holds as fits. A file that fits its room has no window.
 */

const MIB = 1024 * 1024

/**
 * The size of a chunk file. OPFS charges a file its extent, so one file per film is charged in full once its index is
 * read, while a deleted chunk gives its room back at once (a truncated one not within 5 s: Chromium 149, 2026-10-19).
 * Small, since a window takes {@link LEAST_CHUNKS} of them and a private window of Chrome 159 has 5 to 7 % of the
 * memory to give, but some 512 to a torrent at most, as each one written stays open.
 */
export const chunkBytesFor = (torrentBytes: number): number =>
  (torrentBytes > 16 * 1024 * MIB ? 64 : torrentBytes > 8 * 1024 * MIB ? 32 : 16) * MIB

// room for the reader moving between two passes (2), and for a piece across a chunk edge (1)
export const ALLOWANCE_CHUNKS = 3

const ENDS_CHUNKS = 2
const LEAST_SLACK_CHUNKS = 2
const LEAST_RUNWAY_CHUNKS = 2
const MOST_SLACK_BYTES = 128 * MIB
const MOST_RUNWAY_BYTES = 1024 * MIB

/** With fewer chunks of room there is no window, and the file is refused as too big. */
export const LEAST_CHUNKS = ENDS_CHUNKS + ALLOWANCE_CHUNKS + LEAST_SLACK_CHUNKS + LEAST_RUNWAY_CHUNKS

/**
 * In chunks. `runway` is the least kept ahead of the reader. `slack` lies past the stretch and is held at a trickle, so a
 * wanted piece is always missing: with none, libtorrent finishes and drops its seeds, and a seek took 28 to 34 s instead
 * of 1.5 to 1.9 s (2026-10-19). 8 MiB was too little, filled by requests in flight. Never behind the reader, where the
 * sequential walk would download it first.
 */
export const windowShares = (room: number, chunkBytes: number): { slack: number, runway: number } => {
  const spare = Math.floor(room / chunkBytes) - ALLOWANCE_CHUNKS - ENDS_CHUNKS
  const slack = Math.max(LEAST_SLACK_CHUNKS, Math.min(Math.floor(spare / 4), Math.floor(MOST_SLACK_BYTES / chunkBytes)))
  return { slack, runway: Math.min(spare - slack, Math.floor(MOST_RUNWAY_BYTES / chunkBytes)) }
}

/** The download limit of a torrent whose window is full. */
export const TRICKLE_BYTES_PER_SECOND = 16 * 1024

/** `start` inclusive, `end` exclusive. */
export type Range = { start: number, end: number }

export type FileGeometry = { offset: number, size: number, pieceLength: number }

export type WindowPlan = {
  want: Range[]
  /** The stretch's pieces, all held before the trickle starts. */
  ahead: Range
  /** Empty near the end of the file. */
  slack: Range
  /** Chunks, ascending. Every other chunk of the file goes. */
  keep: number[]
}

const NONE: Range = { start: 0, end: 0 }

/** Those covering bytes `[from, to)` of the file. */
export const piecesOf = (file: FileGeometry, from: number, to: number): Range => {
  const end = Math.min(to, file.size)
  if (end <= from) return NONE
  return {
    start: Math.floor((file.offset + from) / file.pieceLength),
    end: Math.floor((file.offset + end - 1) / file.pieceLength) + 1,
  }
}

export const piecesOfChunk = (file: FileGeometry, chunkBytes: number, chunk: number): Range =>
  piecesOf(file, chunk * chunkBytes, (chunk + 1) * chunkBytes)

/**
 * The chunks the pieces reach into. Outside a pack's first file, pieces do not fall on chunk edges, so an end piece
 * reaches into the next chunk, which OPFS charges whole for those few bytes.
 */
export const chunksReached = (file: FileGeometry, chunkBytes: number, pieces: Iterable<Range>): Set<number> => {
  const out = new Set<number>()
  for (const { start, end } of pieces) {
    const from = Math.max(0, start * file.pieceLength - file.offset)
    const to = Math.min(file.size, end * file.pieceLength - file.offset)
    for (let k = Math.floor(from / chunkBytes); from < to && k <= Math.floor((to - 1) / chunkBytes); k++) out.add(k)
  }
  return out
}

/** The room of each file out of `pool`: one that fits an even share gets its size, and the others split the rest. */
export const shareRoom = (sizes: number[], pool: number): number[] => {
  const rooms: number[] = []
  let left = pool
  const order = sizes.map((size, i) => ({ size, i })).sort((a, b) => a.size - b.size)
  order.forEach(({ size, i }, n) => {
    const room = Math.min(size, left / (order.length - n))
    rooms[i] = room
    left -= room
  })
  return rooms
}

export const isWindowed = (size: number, room: number, chunkBytes: number): boolean =>
  size > room && Math.floor(room / chunkBytes) >= LEAST_CHUNKS

/** Whether a window in `room` has all it can use ahead of the reader. */
export const isAmple = (room: number, chunkBytes: number): boolean =>
  windowShares(room, chunkBytes).runway * chunkBytes >= MOST_RUNWAY_BYTES

/**
 * The window for one reader, or null for the whole-file plan. The stretch covers at least the runway, then grows over
 * what is held, and over what is missing only while the room also has space for everything held. When the room is short,
 * the held chunks farthest from the reader go first, the one ahead on a tie. `pinned` is pieces being read now (another
 * viewer, a read in flight), kept and counted against the room.
 */
export const planWindow = ({ file, chunkBytes, room, reader, held, pinned = [] }: {
  file: FileGeometry, chunkBytes: number, room: number, reader: number, held: Iterable<number>, pinned?: Range[],
}): WindowPlan | null => {
  if (!isWindowed(file.size, room, chunkBytes)) return null
  const last = Math.ceil(file.size / chunkBytes) - 1
  const r = Math.floor(Math.min(Math.max(reader, 0), file.size - 1) / chunkBytes)
  const budget = Math.floor(room / chunkBytes) - ALLOWANCE_CHUNKS
  const share = windowShares(room, chunkBytes)
  const has = new Set(held)
  const head = piecesOf(file, 0, chunkBytes)
  // past the stretch come the slack and the last chunk
  const aheadRoom = Math.max(0, last - share.slack - r)
  const shape = (e: number) => {
    if (!aheadRoom) {
      const rest = piecesOf(file, r * chunkBytes, file.size)
      return { want: [head, rest], ahead: rest, slack: NONE }
    }
    const ahead = piecesOf(file, r * chunkBytes, e * chunkBytes)
    const slack = piecesOf(file, e * chunkBytes, (e + share.slack) * chunkBytes)
    return { want: [head, ahead, slack, piecesOf(file, last * chunkBytes, file.size)], ahead, slack }
  }
  const needs = (e: number) => chunksReached(file, chunkBytes, [...shape(e).want, ...pinned])
  let e = r + Math.min(share.runway, aheadRoom)
  let need = needs(e)
  while (e < r + aheadRoom) {
    const next = needs(e + 1)
    if (next.size > budget) break
    const grows = [...next].some((k) => !need.has(k) && !has.has(k))
    if (grows && new Set([...next, ...has]).size > budget) break
    e++
    need = next
  }
  const keep = new Set([...need, ...has])
  const spare = [...has].filter((k) => !need.has(k)).sort((a, b) => Math.abs(b - r) - Math.abs(a - r) || b - a)
  for (const k of spare) {
    if (keep.size <= budget) break
    keep.delete(k)
  }
  return { ...shape(e), keep: [...keep].sort((a, b) => a - b) }
}

/**
 * A full window leaves the allowance free, so less than a chunk left means it ran two chunks past its room, and what is
 * left is for the requests in flight.
 */
export const shouldTrickle = (aheadHeld: boolean, roomLeftBytes: number, chunkBytes: number): boolean =>
  aheadHeld || roomLeftBytes < chunkBytes
