import { hasWebLocks } from '../torrent/engine-protocol'

const LOCK = 'ripple:page-work'

let running = 0

/**
 * Runs work that an update would throw away: a save to disk, creating a torrent, moving files. While any runs, in this
 * page or another Ripple page of the origin, the update gate neither reloads nor takes a new worker over, and a change of
 * the VPN waits. `work` runs synchronously up to its first await, so a picker it opens there keeps the click's activation.
 */
export const pageWork = async <T>(work: () => Promise<T>): Promise<T> => {
  running++
  let settle = () => {}
  const settled = new Promise<void>((resolve) => { settle = resolve })
  if (hasWebLocks()) void navigator.locks.request(LOCK, { mode: 'shared' }, () => settled).catch(() => {})
  try {
    return await work()
  } finally {
    running--
    settle()
  }
}

export const pageWorkHere = (): boolean => running > 0

export const pageWorkRunning = async (): Promise<boolean> => {
  if (pageWorkHere()) return true
  if (!hasWebLocks()) return false
  const { held = [] } = await navigator.locks.query().catch(() => ({ held: [] }))
  return held.some((lock) => lock.name === LOCK)
}

/**
 * The engine stores an entry only once libtorrent reports the infohash, polled every 250 ms for up to 10 s (worker.ts),
 * and a reload before that loses the torrent: in Firefox 146 one 0.33 s after a create, in Chromium 155 and Firefox 157
 * one up to 300 ms after a .torrent add, while one at 600 ms kept it.
 */
export const ENGINE_STORE_MS = 12_000

export const holdWhileStored = () => { void pageWork(() => new Promise<void>((resolve) => setTimeout(resolve, ENGINE_STORE_MS))) }
