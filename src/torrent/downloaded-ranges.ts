import type { TorrentSnapshot } from './worker'

type Bitfield = NonNullable<TorrentSnapshot['bitfield']>
type Span = { offset: number, size: number }

// MSB-first in both engines
export const hasPiece = (bf: Bitfield, p: number): boolean => ((bf.pieces[p >> 3] ?? 0) & (0x80 >> (p & 7))) !== 0

const heldRanges = (bf: Bitfield, file: Span): [number, number][] => {
  const { pieceLength, numPieces } = bf
  if (pieceLength <= 0 || numPieces <= 0 || file.size <= 0) return []
  const p0 = Math.floor(file.offset / pieceLength)
  const p1 = Math.min(Math.floor((file.offset + file.size - 1) / pieceLength), numPieces - 1)
  const ranges: [number, number][] = []
  let start = -1
  for (let p = p0; p <= p1 + 1; p++) {
    if (p <= p1 && hasPiece(bf, p)) {
      if (start === -1) start = p
      continue
    }
    if (start === -1) continue
    const from = Math.max(start * pieceLength - file.offset, 0)
    const to = Math.min(p * pieceLength - file.offset, file.size)
    ranges.push([from, to])
    start = -1
  }
  return ranges
}

export const downloadedByteRanges = (
  snapshot: TorrentSnapshot | null,
  fileIndex: number,
): [number, number][] => {
  const bf = snapshot?.bitfield
  const file = snapshot?.files?.files[fileIndex]
  if (!bf || !file || file.size <= 0) return []
  return heldRanges(bf, file)
}

/** Counted in whole pieces. */
export const heldBytes = (bf: Bitfield, file: Span): number =>
  heldRanges(bf, file).reduce((sum, [from, to]) => sum + to - from, 0)

/** 0 for a multi-file torrent without a bitfield, so that its siblings' bytes never count as this file's. */
export const downloadedFileBytes = (snapshot: TorrentSnapshot | null, fileIndex: number): number => {
  if (!snapshot) return 0
  const files = snapshot.files?.files
  if (files) {
    const file = files[fileIndex]
    if (!file || file.size <= 0) return 0
    if (snapshot.bitfield) return heldBytes(snapshot.bitfield, file)
    return files.filter((f) => !f.pad).length > 1 ? 0 : (snapshot.status?.totalDone ?? 0)
  }
  return snapshot.status?.totalDone ?? 0
}

/** From 0 to 1, in whole pieces. An empty file has nothing to wait for. */
export const heldShare = (bf: Bitfield, file: Span): number =>
  file.size > 0 ? heldBytes(bf, file) / file.size : 1

export const holdsFile = (snapshot: TorrentSnapshot | null, fileIndex: number): boolean => {
  const file = snapshot?.files?.files[fileIndex]
  return !!file && !!snapshot?.bitfield && heldShare(snapshot.bitfield, file) >= 1
}

/**
 * Progress of a save over `indices`: the bytes written, and the pieces held past the write cursor. Counting the two apart
 * keeps it from going backwards when windowed storage drops pieces that were written.
 */
export const jobDownloadedBytes = (
  snapshot: TorrentSnapshot | null,
  indices: readonly number[],
  writtenBytes: number,
  totalBytes: number,
): number => {
  const written = Math.max(0, Math.min(totalBytes, writtenBytes))
  if (totalBytes <= 0 || !indices.length) return written
  const files = snapshot?.files?.files
  if (!files) return written
  const bf = snapshot.bitfield
  if (!bf) {
    // as in `downloadedFileBytes`: a sibling's bytes must not count
    if (files.filter((f) => !f.pad).length <= 1 && indices.length === 1) {
      return Math.max(written, Math.min(totalBytes, snapshot.status?.totalDone ?? 0))
    }
    return written
  }
  let remainingWritten = written
  let done = 0
  for (const index of indices) {
    const file = files[index]
    if (!file || file.size <= 0) continue
    const fileWritten = Math.min(file.size, remainingWritten)
    remainingWritten -= fileWritten
    done += fileWritten
    const tail = file.size - fileWritten
    if (tail > 0) done += heldBytes(bf, { offset: file.offset + fileWritten, size: tail })
  }
  return Math.min(totalBytes, Math.max(written, done))
}
