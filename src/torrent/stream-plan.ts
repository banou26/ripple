/** One in-flight demuxer read: must match the `bufferSize` of @banou/media-player, 2.5 MB by default. */
export const READ_SIZE = 2_500_000

/** Past this the in-order walk is starved, however few pieces it is. */
export const MAX_WINDOW_BYTES = 8 * 1024 * 1024

export const FALLBACK_WINDOW_PIECES = 12

/**
 * How many pieces at the playhead get top priority and a deadline. libtorrent picks those in shuffled order and the rest
 * in index order, so the band is barely wider than one read. A fixed count cannot be: 12 pieces are 3 MiB at 256 KiB and
 * 48 MiB at 4 MiB.
 */
export const windowPiecesFor = (pieceLength: number): number => {
  if (!Number.isFinite(pieceLength) || pieceLength <= 0) return FALLBACK_WINDOW_PIECES
  // capped in bytes: a cap on the count left the band smaller than one read on small-piece torrents
  const need = Math.ceil(READ_SIZE / pieceLength) + 1
  const cap = Math.max(2, Math.floor(MAX_WINDOW_BYTES / pieceLength))
  return Math.min(Math.max(need, 2), cap)
}

export const windowBytes = (pieceLength: number): number =>
  windowPiecesFor(pieceLength) * Math.max(0, pieceLength)

/** How far from the plan a read is a seek. Smaller than the window, so a deadline always covers a playhead that moves on. */
export const anchorStep = (pieceLength: number): number =>
  Math.max(1, Math.floor(windowBytes(pieceLength) / 2))

/** It has to describe real time, or libtorrent never sees the window as late and the time-critical rescue never fires. */
export const deadlineStepMsFor = (pieceLength: number, bytesPerSecond: number): number =>
  Math.min(2000, Math.max(50, Math.round((pieceLength / Math.max(bytesPerSecond, 250_000)) * 1000)))

/** The watched file's place in the torrent. `p1` is its last piece. */
export type FileSpan = { fileOffset: number, pieceLength: number, p1: number }

/**
 * A read that ends in the file's last piece is the demuxer loading its index, not the playhead. Testing its start alone
 * lets a 2.5 MB read at the end through for every piece size below READ_SIZE. The window has nothing before its first
 * piece, so a read that waits there is a seek however near it is: its pieces came last, at one a second (2026-12-26).
 */
export const shouldReanchor = (
  span: FileSpan,
  fromOffset: number,
  offset: number,
  len: number = READ_SIZE,
  here = false,
): boolean => {
  const pieceAt = (at: number) => Math.floor((span.fileOffset + at) / span.pieceLength)
  if (pieceAt(offset + Math.max(0, len - 1)) >= span.p1) return false
  return (!here && pieceAt(offset) < pieceAt(fromOffset)) || Math.abs(offset - fromOffset) >= anchorStep(span.pieceLength)
}
