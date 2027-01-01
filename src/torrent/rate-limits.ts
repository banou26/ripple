import type { IntlShape } from 'react-intl'

import { writeSpeed } from '../utils/bytes'

/**
 * Bytes per second. 0 is explicitly unlimited, where a torrent's own limit may also be `undefined`, never set: the two
 * must not be collapsed in storage. libtorrent holds a torrent to the smaller of its own limit and the session's.
 */
export type RateLimits = {
  down: number
  up: number
}

export type RateDirection = 'down' | 'up'

export const RATE_LIMITS_KEY = 'ripple:rate-limits'

export const UNLIMITED = 0

export const NO_LIMITS: RateLimits = { down: UNLIMITED, up: UNLIMITED }

/**
 * Below this, BitTorrent protocol overhead, ACKs and peer reciprocation compete for the same
 * token bucket (libtorrent counts IP and uTP overhead against rate limits by default), which
 * can keep torrents from contacting peers or downloading (observed at 100 kB/s upload).
 */
export const LOW_LIMIT = 250_000

/** Strict, since the wasm layer floors and clamps what it is given: the number shown would not be the one in force. */
export const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const isLowLimit = (limit: number | undefined): boolean =>
  isLimit(limit) && limit > UNLIMITED && limit < LOW_LIMIT

export const normalizeLimits = (raw: unknown): RateLimits => {
  const source = (raw ?? {}) as Partial<RateLimits>
  return {
    down: isLimit(source.down) ? source.down : UNLIMITED,
    up: isLimit(source.up) ? source.up : UNLIMITED,
  }
}

/** 0 is unlimited, so it loses the comparison instead of winning it as the smallest number. */
export const effectiveLimit = (global: number, own: number | undefined): number => {
  if (!isLimit(global) || global === UNLIMITED) return isLimit(own) ? own : UNLIMITED
  if (!isLimit(own) || own === UNLIMITED) return global
  return Math.min(global, own)
}

/** Decimal like the speeds shown beside it, where qBittorrent's field is KiB/s. */
export const BYTES_PER_KB = 1000

/** Null for anything unusable, and for an empty field: zero means unlimited, which a half-typed field must not say. */
export const parseLimit = (text: string): number | null => {
  const trimmed = text.trim()
  if (trimmed === '') return null
  // Number() rather than parseFloat, which happily reads "12abc" as 12
  const kb = Number(trimmed)
  if (!Number.isFinite(kb) || kb < 0) return null
  const bytes = Math.round(kb * BYTES_PER_KB)
  return Number.isSafeInteger(bytes) ? bytes : null
}

export const limitInputValue = (limit: number | undefined): string =>
  isLimit(limit) && limit > UNLIMITED ? String(limit / BYTES_PER_KB) : ''

// the text below takes the page's intl rather than importing it, since the engine worker imports this file and must not
// load react-intl

export const formatLimit = (limit: number | undefined, intl: IntlShape): string => {
  if (!isLimit(limit) || limit === UNLIMITED) return intl.formatMessage({ id: 'Unlimited', defaultMessage: 'Unlimited' })
  if (limit >= 1_000_000) {
    const mb = limit / 1_000_000
    return writeSpeed(mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10, 'megabyte')
  }
  return writeSpeed(Math.round(limit / BYTES_PER_KB), 'kilobyte')
}

export const limitLabel = (own: number | undefined, global: number, intl: IntlShape): string => {
  const mine = isLimit(own) ? own : undefined
  if (mine === undefined) {
    return global === UNLIMITED
      ? formatLimit(UNLIMITED, intl)
      : intl.formatMessage({ id: 'Unlimited, {total} in total', defaultMessage: 'Unlimited, {total} in total' }, { total: formatLimit(global, intl) })
  }
  const effective = effectiveLimit(global, mine)
  if (effective !== mine) {
    return intl.formatMessage({ id: '{limit}, held to {total} in total', defaultMessage: '{limit}, held to {total} in total' }, {
      limit: formatLimit(mine, intl),
      total: formatLimit(effective, intl),
    })
  }
  return formatLimit(mine, intl)
}

/** Null unless the session limit is the one that binds: libtorrent takes a higher own limit and ignores it. */
export const limitNote = (own: number | undefined, global: number, intl: IntlShape): string | null => {
  if (!isLimit(own) || own === UNLIMITED) return null
  if (global === UNLIMITED || own <= global) return null
  return intl.formatMessage({ id: 'Capped at {total} by the total limit.', defaultMessage: 'Capped at {total} by the total limit.' }, { total: formatLimit(global, intl) })
}

export const lowLimitWarning = (
  limit: number | undefined,
  direction: RateDirection,
  intl: IntlShape,
): string | null => {
  if (!isLowLimit(limit)) return null
  return direction === 'up'
    ? intl.formatMessage({
      id: 'A very low upload limit can prevent Ripple from contacting peers properly and stop downloads.',
      defaultMessage: 'A very low upload limit can prevent Ripple from contacting peers properly and stop downloads.',
    })
    : intl.formatMessage({
      id: 'A very low download limit can prevent Ripple from contacting peers properly and stop downloads.',
      defaultMessage: 'A very low download limit can prevent Ripple from contacting peers properly and stop downloads.',
    })
}
