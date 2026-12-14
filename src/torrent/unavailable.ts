import { intl } from '../i18n'
import { hasPiece } from './downloaded-ranges'

/**
 * How long a downloading torrent with peers connected has to have missing wanted pieces before
 * surfaces warn that it cannot finish.
 *
 * Gives initial peer connections, bitfields, and peer exchange time to settle so a leecher
 * connecting ahead of a seeder does not flash a false warning.
 */
export const UNAVAILABLE_AFTER_MS = 60_000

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

/** Whether a torrent has gone long enough with peers missing needed pieces for a surface to warn. */
export const unavailableFound = (snapshot: { unavailableSince?: number } | null | undefined, now = Date.now()): boolean =>
  snapshot?.unavailableSince !== undefined && now - snapshot.unavailableSince >= UNAVAILABLE_AFTER_MS

/** Warning shown when connected peers do not hold every needed piece. */
export const unavailableLine = (): string =>
  intl.formatMessage({
    id: 'Peers do not have all the pieces. This torrent cannot finish.',
    defaultMessage: 'Peers do not have all the pieces. This torrent cannot finish.',
  })
