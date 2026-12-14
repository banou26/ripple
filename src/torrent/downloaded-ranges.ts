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

/** Bytes of a file on disk, counted in whole pieces. */
export const heldBytes = (bf: Bitfield, file: Span): number =>
  heldRanges(bf, file).reduce((sum, [from, to]) => sum + to - from, 0)

/**
 * Bytes held on disk for `fileIndex`, counted from whole held pieces (`bitfield`).
 *
 * Falls back to `status.totalDone` before metadata lands or for single-file torrents lacking a bitfield yet, and
 * returns `0` for multi-file torrents without a bitfield so bytes in sibling episodes never inflate this file's readout.
 */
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

/** How much of a file is on disk, from 0 to 1, counted in whole pieces. An empty file has nothing to wait for. */
export const heldShare = (bf: Bitfield, file: Span): number =>
  file.size > 0 ? heldBytes(bf, file) / file.size : 1

/**
 * Bytes downloaded overall for a running save over `indices`, combining what has already been written
 * sequentially (`writtenBytes`) with pieces already held on disk beyond the write cursor.
 *
 * Walking each file's unwritten tail keeps the two byte ranges disjoint: non-sequential pieces ahead of a
 * stalled chunk count immediately, and windowed storage forgetting earlier pieces after they were streamed
 * never drops progress backwards.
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
    // Same single-file fallback as `downloadedFileBytes`: multi-file torrents without a bitfield must not
    // let sibling files inflate a subset's progress.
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

export const downloadedFractions = (
  snapshot: TorrentSnapshot | null,
  fileIndex: number,
): [number, number][] => {
  const file = snapshot?.files?.files[fileIndex]
  if (!file || file.size <= 0) return []
  return downloadedByteRanges(snapshot, fileIndex).map(([from, to]) => [from / file.size, to / file.size])
}
