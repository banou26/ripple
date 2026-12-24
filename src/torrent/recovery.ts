export type RecoveryReason = 'stopped' | 'stalled'

export type RecoveryState = {
  reason: RecoveryReason
  attempt: number
  retryAt: number
  message?: string
}

export type ObservedStatus = {
  paused: boolean
  state: number
  totalDone: number
  downloadRate: number
  numPeers: number
  queued: boolean
  error: string
}

export type RecoveryAction = { handle: number, reason: RecoveryReason }

const RETRY_DELAYS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]
const STALL_MS = 120_000
const ACTION_GRACE_MS = 10_000
const HEALTHY_MS = 60_000
// downloading metadata (2) or downloading (3): only these can be stalled
export const ACTIVE_STATES = new Set([2, 3])
/**
 * Checking files (1) and resume data (7). libtorrent checks one torrent at a time: one waiting its turn reads paused with
 * `autoManaged` still set, and a pause stops a check where it is.
 */
export const CHECKING_STATES = new Set([1, 7])

/**
 * Whether the pause is Ripple's own, which clears auto-management first. A check waiting its turn and a torrent parked by
 * libtorrent's queue read paused with `autoManaged` still set, and the queue starts those again by itself.
 */
export const pauseLanded = (status: { paused: boolean, autoManaged: boolean } | null | undefined): boolean =>
  !!status && status.paused && !status.autoManaged

type Entry = RecoveryState & {
  healthySince: number | null
  graceUntil: number
}

export type RecoveryTracker = {
  observe: (handle: number, status: ObservedStatus | null, userPaused: boolean, now: number) => void
  hold: (handle: number, now: number, ms?: number) => void
  due: (now: number) => RecoveryAction[]
  retryNow: (now: number) => void
  retry: (handle: number, now: number) => void
  state: (handle: number) => RecoveryState | null
  forget: (handle: number) => void
  retain: (handles: Set<number>) => void
}

/** While `stalls` says no, a torrent with no peers is never read as stalled: only one that stopped is retried. */
export const createRecoveryTracker = (stalls = () => true): RecoveryTracker => {
  const entries = new Map<number, Entry>()
  const progress = new Map<number, { totalDone: number, at: number }>()
  const messages = new Map<number, string>()
  const held = new Map<number, number>()

  const delayFor = (attempt: number) => RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]!

  const forget = (handle: number) => {
    entries.delete(handle)
    progress.delete(handle)
    messages.delete(handle)
    held.delete(handle)
  }

  return {
    // a status is up to a tick behind the command that caused it, so a torrent just resumed still reads paused
    hold: (handle, now, ms = ACTION_GRACE_MS) => held.set(handle, now + ms),

    observe: (handle, status, userPaused, now) => {
      if (userPaused) { forget(handle); return }
      if (!status) return

      const until = held.get(handle)
      if (until !== undefined) {
        if (now < until) return
        held.delete(handle)
      }

      const seen = progress.get(handle)
      if (!seen || status.totalDone > seen.totalDone) progress.set(handle, { totalDone: status.totalDone, at: now })
      const since = progress.get(handle)!.at

      // a check that could not read a file is paused with the error, and only a resume starts it again
      if (CHECKING_STATES.has(status.state) && !(status.paused && status.error)) return

      const entry = entries.get(handle)
      // before the grace check, so an error that arrives during a retry is kept
      if (status.error) {
        messages.set(handle, status.error)
        if (entry) entry.message = status.error
      }
      if (entry && now < entry.graceUntil) return

      // parked by the queue, which is no failure, and no proof of health that would forget a real one
      if (status.paused && status.queued) return

      const failure: RecoveryReason | null =
        status.paused
          ? 'stopped'
          // no peers either: a magnet fetching metadata holds totalDone at 0, and the kick disconnects every peer
          : stalls() && ACTIVE_STATES.has(status.state) && status.numPeers === 0 && status.downloadRate === 0 && now - since >= STALL_MS
            ? 'stalled'
            : null

      if (!failure) {
        if (!entry) return
        entry.healthySince ??= now
        if (now - entry.healthySince >= HEALTHY_MS) forget(handle)
        return
      }

      if (!entry) {
        entries.set(handle, {
          reason: failure,
          attempt: 0,
          retryAt: now + delayFor(0),
          message: messages.get(handle),
          healthySince: null,
          graceUntil: 0,
        })
        return
      }
      entry.reason = failure
      if (entry.healthySince !== null) {
        entry.healthySince = null
        entry.retryAt = now + delayFor(entry.attempt)
      }
    },

    due: (now) => {
      const actions: RecoveryAction[] = []
      for (const [handle, entry] of entries) {
        if (entry.healthySince !== null || now < entry.retryAt) continue
        entry.attempt++
        entry.retryAt = now + delayFor(entry.attempt)
        entry.graceUntil = now + ACTION_GRACE_MS
        actions.push({ handle, reason: entry.reason })
      }
      return actions
    },

    retryNow: (now) => {
      for (const entry of entries.values()) {
        if (entry.healthySince !== null) continue
        entry.attempt = 0
        entry.retryAt = now
      }
    },

    retry: (handle, now) => {
      const entry = entries.get(handle)
      if (!entry) return
      entry.attempt = 0
      entry.retryAt = now
      entry.healthySince = null
      entry.graceUntil = 0
      held.delete(handle)
    },

    state: (handle) => {
      const entry = entries.get(handle)
      if (!entry || entry.healthySince !== null) return null
      return { reason: entry.reason, attempt: entry.attempt, retryAt: entry.retryAt, message: entry.message }
    },

    forget,

    retain: (handles) => {
      for (const map of [entries, progress, messages, held]) {
        for (const handle of [...map.keys()]) if (!handles.has(handle)) forget(handle)
      }
    },
  }
}
