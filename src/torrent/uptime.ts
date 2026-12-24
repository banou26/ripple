import { unitLocale } from '../i18n/languages'
import { numberFormat } from '../utils/bytes'

export type Uptime = {
  activeSeconds: number
  /** Seconds with every chosen file here. */
  seedingSeconds: number
}

/**
 * Counted across every session, in the library entry. libtorrent keeps the same counters in its resume data, but a
 * finished torrent's is written once and a created torrent has none, so after a reload they start over.
 */
export type Totals = Uptime & {
  downloaded: number
  uploaded: number
  /** Bytes that failed their hash or were already held. */
  wasted: number
}

export const TOTAL_KEYS = ['activeSeconds', 'seedingSeconds', 'downloaded', 'uploaded', 'wasted'] as const

export const NO_TOTALS: Totals = {
  activeSeconds: 0, seedingSeconds: 0, downloaded: 0, uploaded: 0, wasted: 0,
}

const clamp = (n: number | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0

/**
 * This session's part, as a delta against the engine's reading when the torrent was added. Never that reading itself,
 * which resume data may have started at a time already counted. Floored at 0, since a recheck resets libtorrent's timers.
 * Nor the engine's own session bytes, which run ahead of the total and start over on a resume (libtorrent-wasm 0.3.36).
 */
export const sessionTotals = (atAdd: Partial<Totals>, now: Partial<Totals>): Totals =>
  Object.fromEntries(TOTAL_KEYS.map((key) =>
    [key, Math.max(0, clamp(now[key]) - clamp(atAdd[key]))])) as Totals

/** Rebase `atAdd` after storing the result, or this session is counted twice. */
export const accumulate = (stored: Partial<Totals> | undefined, atAdd: Partial<Totals>, now: Partial<Totals>): Totals => {
  const session = sessionTotals(atAdd, now)
  return Object.fromEntries(TOTAL_KEYS.map((key) =>
    [key, clamp(stored?.[key]) + session[key]])) as Totals
}

/**
 * Two devices' totals, the highest of each. A maximum can be merged in any order and any number of times without moving
 * a number back. A sum would count the shared part again on every sync.
 */
export const mergeTotals = (a: Partial<Totals> | undefined, b: Partial<Totals> | undefined): Totals =>
  Object.fromEntries(TOTAL_KEYS.map((key) =>
    [key, Math.max(clamp(a?.[key]), clamp(b?.[key]))])) as Totals

// Each write is an IndexedDB transaction over the whole library, and the screen reads memory, so this is only how many
// seconds a tab closed without warning may lose.
export const WRITE_EVERY_SECONDS = 30

export const worthWriting = (stored: Uptime | undefined, next: Uptime): boolean =>
  next.activeSeconds - clamp(stored?.activeSeconds) >= WRITE_EVERY_SECONDS
  || next.seedingSeconds - clamp(stored?.seedingSeconds) >= WRITE_EVERY_SECONDS

const DURATION_UNIT = { days: 'day', hours: 'hour', minutes: 'minute', seconds: 'second' } as const

// One NumberFormat per unit, not Intl.DurationFormat, which writes English's 1000 days `1,000d` and throws on a fraction
// or a NaN, where a row should still render.
export const writeDuration = (parts: Partial<Record<keyof typeof DURATION_UNIT, number>>): string =>
  Object.entries(parts)
    .map(([unit, count]) => numberFormat(unitLocale(), {
      unit: DURATION_UNIT[unit],
      style: 'unit',
      unitDisplay: 'narrow',
      useGrouping: false,
      minimumIntegerDigits: unit === 'seconds' && parts.minutes !== undefined ? 2 : 1,
    }).format(count))
    .join(' ')

/** `3d 4h`, `2h 5m`, `45s`: the two largest units at most, and no zero one. */
export const formatDuration = (totalSeconds: number): string => {
  const seconds = clamp(totalSeconds)
  if (seconds < 60) return writeDuration({ seconds })
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  if (days > 0) return writeDuration(hours > 0 ? { days, hours } : { days })
  if (hours > 0) return writeDuration(minutes > 0 ? { hours, minutes } : { hours })
  return writeDuration({ minutes })
}

/** `7m 05s`, `2h 5m`: with its seconds, since it counts down. */
export const fmtEta = (s: number | undefined): string => {
  if (s === undefined) return '-'
  if (s < 60) return writeDuration({ seconds: s })
  if (s < 3600) return writeDuration({ minutes: Math.floor(s / 60), seconds: s % 60 })
  return writeDuration({ hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60) })
}
