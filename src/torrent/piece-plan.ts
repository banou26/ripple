import { PRIORITY } from 'libtorrent-wasm'

export type PlanFile = { offset: number, size: number }

export type PiecePlan = {
  files: PlanFile[]
  pieceLength: number
  numPieces: number
  /** `undefined` means all of them. */
  wanted?: number[]
  firstLast?: boolean
  windowBytes?: number
}

/** Enough for a header at one end and, at the other, Matroska's Cues or the moov an MP4 can keep there. */
export const DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024

const pieceRange = (file: PlanFile, pieceLength: number, numPieces: number): [number, number] => [
  Math.max(0, Math.floor(file.offset / pieceLength)),
  Math.min(numPieces - 1, Math.floor((file.offset + Math.max(0, file.size - 1)) / pieceLength)),
]

/**
 * The priorities of a torrent nobody is watching. The file selection and first-and-last-first are one plan because
 * libtorrent's map is written whole: `prioritizePieces` replaces every entry, and `clearStreamWindow` resets them all.
 */
export const piecePlan = (
  { files, pieceLength, numPieces, wanted, firstLast, windowBytes = DEFAULT_WINDOW_BYTES }: PiecePlan,
): Uint8Array => {
  const all = wanted === undefined
  const want = new Set(wanted ?? [])
  const isWanted = (index: number) => all || want.has(index)

  // with no selection every piece stays wanted, one no file covers (a layout not read yet) included, or the torrent stops
  const prios = new Uint8Array(numPieces).fill(all ? PRIORITY.normal : PRIORITY.skip)

  if (!all) {
    // after the skip fill, so a piece that a wanted file shares with a skipped one stays wanted
    for (const [index, file] of files.entries()) {
      if (!isWanted(index) || file.size <= 0) continue
      const [p0, p1] = pieceRange(file, pieceLength, numPieces)
      for (let p = p0; p <= p1; p++) prios[p] = PRIORITY.normal
    }
  }

  if (firstLast) {
    const span = Math.max(1, Math.ceil(windowBytes / pieceLength))
    for (const [index, file] of files.entries()) {
      if (!isWanted(index) || file.size <= 0) continue
      const [p0, p1] = pieceRange(file, pieceLength, numPieces)
      for (let k = 0; k < span; k++) {
        const head = p0 + k
        const tail = p1 - k
        if (head <= p1) prios[head] = PRIORITY.top
        if (tail >= p0) prios[tail] = PRIORITY.top
      }
    }
  }

  return prios
}

export const planIsDefault = ({ wanted, firstLast }: Pick<PiecePlan, 'wanted' | 'firstLast'>): boolean =>
  wanted === undefined && !firstLast

/** `start` inclusive, `end` exclusive. */
export type PieceRange = { start: number, end: number }

/**
 * The pieces of file `index` that no file in `keep` reaches into, pads and empty files aside, or null when none are left.
 * The dock and the worker both count a file's deletion by it.
 */
export const ownPieces = (files: (PlanFile & { pad?: boolean })[], pieceLength: number, index: number, keep: ReadonlySet<number>): PieceRange | null => {
  const file = files[index]
  if (!file || file.size <= 0) return null
  const first = Math.floor(file.offset / pieceLength)
  const last = Math.floor((file.offset + file.size - 1) / pieceLength)
  const counts = (k: number) => keep.has(k) && !files[k]!.pad && files[k]!.size > 0
  // the files lie one after the other, so only the nearest ones reach into a piece of this one
  const shared = (piece: number) => {
    for (let k = index - 1; k >= 0 && files[k]!.offset + files[k]!.size > piece * pieceLength; k--) if (counts(k)) return true
    for (let k = index + 1; k < files.length && files[k]!.offset < (piece + 1) * pieceLength; k++) if (counts(k)) return true
    return false
  }
  const start = shared(first) ? first + 1 : first
  const end = shared(last) ? last : last + 1
  return start < end ? { start, end } : null
}

/** Where file `file`'s own pieces end inside it, when a kept file shares its last piece: the start of that piece. */
export const tailOf = (file: PlanFile, pieceLength: number, own: PieceRange): number | null =>
  own.end * pieceLength < file.offset + file.size ? own.end * pieceLength - file.offset : null
