import { intl } from '../i18n'

/**
 * How long a downloading torrent with peers connected has to have missing wanted pieces before
 * surfaces warn that it cannot finish.
 *
 * Gives initial peer connections, bitfields, and peer exchange time to settle so a leecher
 * connecting ahead of a seeder does not flash a false warning.
 */
export const UNAVAILABLE_AFTER_MS = 60_000

/** Whether a torrent has gone long enough with peers missing needed pieces for a surface to warn. */
export const unavailableFound = (snapshot: { unavailableSince?: number } | null | undefined, now = Date.now()): boolean =>
  snapshot?.unavailableSince !== undefined && now - snapshot.unavailableSince >= UNAVAILABLE_AFTER_MS

/** Warning shown when connected peers do not hold every needed piece. */
export const unavailableLine = (): string =>
  intl.formatMessage({
    id: 'Peers do not have all the pieces. This torrent cannot finish.',
    defaultMessage: 'Peers do not have all the pieces. This torrent cannot finish.',
  })
