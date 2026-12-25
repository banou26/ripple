import { hasWebLocks } from '../torrent/engine-protocol'

const WORK = 'ripple:page-work'
const ADD = 'ripple:page-work:add'

const running = { [WORK]: 0, [ADD]: 0 }

const hold = async <T>(lock: keyof typeof running, work: () => Promise<T>): Promise<T> => {
  running[lock]++
  let settle = () => {}
  const settled = new Promise<void>((resolve) => { settle = resolve })
  if (hasWebLocks()) void navigator.locks.request(lock, { mode: 'shared' }, () => settled).catch(() => {})
  try {
    return await work()
  } finally {
    running[lock]--
    settle()
  }
}

const held = async (...locks: (keyof typeof running)[]): Promise<boolean> => {
  if (locks.some((lock) => running[lock] > 0)) return true
  if (!hasWebLocks()) return false
  const { held = [] } = await navigator.locks.query().catch(() => ({ held: [] }))
  return held.some(({ name }) => locks.some((lock) => lock === name))
}

/**
 * Runs work that an update would throw away: a save to disk, creating a torrent, moving files. While any runs, in this
 * page or another Ripple page of the origin, the update gate neither reloads nor takes a new worker over, and a change of
 * the VPN waits. `work` runs synchronously up to its first await, so a picker it opens there keeps the click's activation.
 */
export const pageWork = <T>(work: () => Promise<T>): Promise<T> => hold(WORK, work)

export const pageWorkHere = (): boolean => running[WORK] > 0 || running[ADD] > 0

export const pageWorkRunning = (): Promise<boolean> => held(WORK, ADD)

/** Page work that a new engine would end, which leaves out an add: the engine before it stores that first. */
export const pageWorkNeedsEngine = (): Promise<boolean> => held(WORK)

/**
 * The engine stores an entry only once libtorrent reports the infohash, polled every 250 ms for up to 10 s (worker.ts),
 * and a reload before that loses the torrent: in Firefox 146 one 0.33 s after a create, in Chromium 155 and Firefox 157
 * one up to 300 ms after a .torrent add, while one at 600 ms kept it.
 */
export const ENGINE_STORE_MS = 12_000

export const holdWhileStored = () => { void hold(ADD, () => new Promise<void>((resolve) => setTimeout(resolve, ENGINE_STORE_MS))) }

/** Whether an engine may still be storing an add. */
export const addRunning = (): Promise<boolean> => held(ADD)
