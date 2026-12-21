import { hasPiece } from './downloaded-ranges'

export type AvailabilityCheck = {
  status: {
    state: number
    paused: boolean
    hasMetadata?: boolean
    numPeers: number
    numSeeds?: number
    availability?: number
  } | null
  files: {
    pieceLength: number
    numPieces: number
    files: readonly { offset: number, size: number, pad?: boolean }[]
  } | null
  bitfield: {
    pieces: Uint8Array
    numPieces: number
    pieceLength: number
    length: number
  } | null
  pieceAvailability?: Uint16Array | null
  wanted?: readonly number[]
}

/**
 * Whether a downloading torrent with connected peers is missing at least one wanted piece across
 * local storage and every connected peer combined.
 */
export const hasMissingWantedPiece = (
  { status: st, files, bitfield, pieceAvailability, wanted }: AvailabilityCheck,
): boolean => {
  if (!st || st.paused || st.state !== 3 || !st.hasMetadata || st.numPeers <= 0 || (st.numSeeds ?? 0) > 0) {
    return false
  }
  // libtorrent sets distributed_copies to -1 without a piece picker, and >= 1 whenever every piece
  // exists on us or a connected peer.
  if (typeof st.availability !== 'number' || Number.isNaN(st.availability) || st.availability < 0 || st.availability >= 1) {
    return false
  }
  if (files && files.pieceLength > 0 && files.numPieces > 0 && bitfield && pieceAvailability?.length) {
    const targets = wanted !== undefined
      ? wanted.map((index) => files.files[index]).filter((file): file is { offset: number, size: number, pad?: boolean } =>
        file !== undefined && !file.pad && file.size > 0)
      : files.files.filter((file) => !file.pad && file.size > 0)
    for (const file of targets) {
      const p0 = Math.max(0, Math.floor(file.offset / files.pieceLength))
      const p1 = Math.min(files.numPieces - 1, pieceAvailability.length - 1, Math.floor((file.offset + file.size - 1) / files.pieceLength))
      for (let p = p0; p <= p1; p++) {
        if (!hasPiece(bitfield, p) && pieceAvailability[p] === 0) return true
      }
    }
    return false
  }
  return wanted === undefined
}
