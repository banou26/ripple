/** Free space kept in hand beyond what the torrents being watched still have to write. */
export const MIN_FREE_BYTES = 1_000_000_000

/**
 * The least free space kept beyond what the watched files owe, when {@link MIN_FREE_BYTES} cannot be: Firefox holds a
 * partitioned frame to 10 GiB, where a 9.9 GiB film fits with 108 MiB to spare (Firefox 157, 2026-10-19).
 */
export const MARGIN_BYTES = 64 * 1024 * 1024

/**
 * The room kept downloads leave for a temporary film to play in: a window with a gigabyte ahead of the reader in the
 * largest chunks (`window-plan.ts`), and the margin its room leaves out.
 */
export const RESERVE_BYTES = 1.5 * 1024 ** 3 + MARGIN_BYTES

/** {@link RESERVE_BYTES}, or half of a budget under twice it, so a small device's library still downloads. */
export const keptReserve = (limitBytes: number): number =>
  (limitBytes > 0 ? Math.min(RESERVE_BYTES, Math.floor(limitBytes / 2)) : 0)

/** Ceiling on cold cache, so a busy embedding page cannot quietly fill a large disk. */
export const MAX_CACHE_BYTES = 20_000_000_000

export const CACHE_SHARE = 0.25

/** A share of a small budget, since a fixed 1 GB is most of a 3.3 GB Chromium origin. */
export const evictionFloor = (limitBytes: number): number => {
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return 0
  return Math.min(MIN_FREE_BYTES, Math.floor(limitBytes * 0.1))
}

/**
 * How much cold cache to keep when there is no space pressure. Never under `largestBytes`: a smaller budget evicts an
 * item and then downloads it again.
 */
export const cacheBudget = (limitBytes: number, largestBytes: number): number => {
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return Math.max(0, largestBytes)
  return Math.max(Math.min(CACHE_SHARE * limitBytes, MAX_CACHE_BYTES), Math.max(0, largestBytes))
}

/**
 * Whether a file someone is watching cannot finish, by the numbers or by a write the browser refused.
 *
 * The numbers alone cannot say it on Chromium, whose quota floats 10 GiB above what is used: it accepted a 40 GiB extent
 * (Chromium 149, in a frame). Firefox's is fixed, and a write past it returns a short count, which
 * `@banou/ponyfill` turns into the `QuotaExceededError` Chromium throws. A refused file counts with the same
 * {@link MARGIN_BYTES} as in {@link planEviction}, so one the plan cannot make room for is always called full.
 */
export const isOriginFull = ({ usedBytes, limitBytes, pendingBytes, refusedBytes, candidates }: Verdict): boolean => {
  // an origin whose quota the browser will not report is not an origin that is known to be full
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return false
  if (!Number.isFinite(usedBytes) || usedBytes < 0) return false
  const free = limitBytes - usedBytes
  const cache = coldBytes(candidates)
  if (free < Math.min(pendingBytes, MARGIN_BYTES) && pendingBytes > free + cache) return true
  return refusedBytes > 0 && refusedBytes + MARGIN_BYTES > free + cache
}

const coldBytes = (candidates: EvictionCandidate[]) => candidates.reduce((sum, c) => sum + Math.max(0, c.bytesOnDisk), 0)

/** Gecko only, whose stated quota is a real fixed ceiling. Firefox on iOS is WebKit and says `FxiOS/`. */
export const isFirefox = (userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : ''): boolean =>
  /\bFirefox\//.test(userAgent ?? '')

/**
 * What kept downloads may still grow browser storage by. Unbounded unless the ceiling is `known`: from the start on
 * Firefox, elsewhere once the browser has refused a write.
 */
export const keptRoom = (
  { usedBytes, limitBytes, candidates }: Pick<Budget, 'usedBytes' | 'limitBytes' | 'candidates'>,
  known: boolean | undefined,
): number => {
  if (!known || !(limitBytes > 0) || !(usedBytes >= 0)) return Infinity
  return limitBytes - usedBytes + coldBytes(candidates) - keptReserve(limitBytes)
}

/** `'kept'`: only downloads the person keeps are out of room, and a temporary one still has its {@link keptReserve}. */
export type StorageFull = boolean | 'kept'

/** A torrent not known to be temporary or kept is not stopped by `'kept'`. */
export const stopsTorrent = (full: StorageFull, ephemeral: boolean | undefined): boolean =>
  full === true || (full === 'kept' && ephemeral === false)

export type EvictionCandidate = {
  infoHash: string
  usedAt: number
  /**
   * Measured, never libtorrent's `totalDone`: OPFS charges a file's extent, and 4 bytes written 512 MiB into a file cost
   * 536,871,080 (Chromium). A video's tail is written within seconds of opening, so it costs its full size.
   */
  bytesOnDisk: number
}

export type Budget = {
  usedBytes: number
  limitBytes: number
  /**
   * What the watched files still have to grow by: size less extent. Not their missing pieces, which cost nothing once the
   * file's tail is written (Firefox 157).
   */
  pendingBytes: number
  /** Never one with a viewer or an in-flight read, one the user added by hand, or one at the shared save path. */
  candidates: EvictionCandidate[]
}

export type Verdict = Budget & {
  /**
   * What the watched torrents' files that were refused a write still owe, with {@link keptReserve} on top for a torrent
   * the person keeps. Not always part of `pendingBytes`: a download page holds one file of a pack and writes the others.
   */
  refusedBytes: number
}

const byAge = (a: EvictionCandidate, b: EvictionCandidate) =>
  a.usedAt - b.usedAt || (a.infoHash < b.infoHash ? -1 : a.infoHash > b.infoHash ? 1 : 0)

/**
 * Which torrents to give up, oldest use first: the longer of what space pressure and the cap on cold cache ask for. When
 * giving up everything still leaves a watched file no room, pressure asks for nothing: the write is refused either way.
 */
export const planEviction = ({ usedBytes, limitBytes, pendingBytes, candidates }: Budget): string[] => {
  // an origin whose quota the browser will not report is not an origin that is known to be full
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return []
  if (!Number.isFinite(usedBytes) || usedBytes < 0) return []

  const ordered = candidates.filter((c) => c.bytesOnDisk > 0).sort(byAge)
  if (!ordered.length) return []

  // freed[k] is what giving up the first k candidates returns
  const freed: number[] = [0]
  for (const c of ordered) freed.push(freed[freed.length - 1]! + c.bytesOnDisk)

  /** -1 when `ok` never holds. */
  const fewest = (ok: (k: number) => boolean): number => {
    for (let k = 0; k <= ordered.length; k++) if (ok(k)) return k
    return -1
  }

  const owed = Math.max(0, pendingBytes)
  const free = limitBytes - usedBytes

  const forFloor = fewest((k) => free + freed[k]! >= owed + evictionFloor(limitBytes))
  const forMargin = fewest((k) => free + freed[k]! >= owed + MARGIN_BYTES)
  const pressure = forFloor >= 0 ? forFloor : Math.max(0, forMargin)

  const cold = freed[ordered.length]!
  const largest = ordered.reduce((most, c) => Math.max(most, c.bytesOnDisk), 0)
  const budget = cacheBudget(limitBytes, largest)
  const size = fewest((k) => cold - freed[k]! <= budget)

  return ordered.slice(0, Math.max(pressure, size < 0 ? ordered.length : size)).map((c) => c.infoHash)
}
