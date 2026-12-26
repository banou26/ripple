import { TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import { CHECKING_STATES, pauseLanded } from './recovery'
import { session, byHandle, handleSet, recovery } from './worker-state'

type StopReason = 'user' | 'cache-idle' | 'seed-policy' | 'mobile-data'
type HandleControl = {
  stop?: StopReason
  userStarted?: boolean
  forced?: boolean
  /** Somebody watches it, or waits for the list of its files. */
  watchedPastQueue?: boolean
  seedBypass?: boolean
  /** The person started it on mobile data, where the others wait for Wi-Fi. */
  overMobile?: boolean
}
export const handleControl = byHandle<HandleControl>()
const ctrl = (h: number): HandleControl => {
  let state = handleControl.get(h)
  if (!state) { state = {}; handleControl.set(h, state) }
  return state
}
export const stopReasonOf = (h: number): StopReason | undefined => handleControl.get(h)?.stop
export const isUserPaused = (h: number) => stopReasonOf(h) === 'user'
export const isCacheIdle = (h: number) => stopReasonOf(h) === 'cache-idle'
export const isSeedStopped = (h: number) => stopReasonOf(h) === 'seed-policy'
export const isStoppedOnPurpose = (h: number) => stopReasonOf(h) !== undefined
export const isForced = (h: number) => handleControl.get(h)?.forced === true
export const isUserStarted = (h: number) => handleControl.get(h)?.userStarted === true
const isWatchedPastQueue = (h: number) => handleControl.get(h)?.watchedPastQueue === true
export const hasSeedBypass = (h: number) => handleControl.get(h)?.seedBypass === true
export const isOverMobile = (h: number) => handleControl.get(h)?.overMobile === true
export const setStopReason = (h: number, reason: StopReason) => { ctrl(h).stop = reason }
export const clearStopReason = (h: number, reason?: StopReason): boolean => {
  const state = handleControl.get(h)
  if (!state?.stop || (reason && state.stop !== reason)) return false
  delete state.stop
  return true
}
export const setCtrlFlag = (h: number, key: 'userStarted' | 'forced' | 'watchedPastQueue' | 'seedBypass' | 'overMobile', on: boolean): boolean => {
  if (on) {
    const state = ctrl(h)
    if (state[key]) return false
    state[key] = true
    return true
  }
  const state = handleControl.get(h)
  if (!state?.[key]) return false
  delete state[key]
  return true
}
export const hasAnySeedStopped = () => {
  for (const state of handleControl.values()) if (state.stop === 'seed-policy') return true
  return false
}
// What Ripple wants the engine's pause flag to be, for torrents whose state it has to see first. A pause waits for the
// torrent's check to end, as it would stop it. A start waits for the state the restore brought back: a resume blob
// restores libtorrent's own `paused`, and only the library entry says what the person chose.
export const wantPaused = handleSet()
export const wantStarted = handleSet()
export const wantPause = (h: number) => { wantStarted.delete(h); wantPaused.add(h) }
export const wantStart = (h: number) => { wantPaused.delete(h); wantStarted.add(h) }

/** Asks the engine again for every pause and start it has not taken yet. */
export const settlePauses = (live: Session) => {
  for (const h of wantPaused) {
    const st = live.status(h)
    // a pause would stop the check, and a torrent restored with no blob knows what it holds only once checked
    if (!st || CHECKING_STATES.has(st.state)) continue
    // Queued is not paused: libtorrent's queue parks a torrent as `paused` with `autoManaged` still set, and starts
    // it again itself. Taken for the pause it would drop the want, and the torrent would go back to downloading on
    // its own.
    if (pauseLanded(st)) wantPaused.delete(h)
    else live.pauseTorrent(h)
  }
  for (const h of wantStarted) {
    // stopped on purpose since, asked here rather than withdrawn at every place that pauses
    if (isStoppedOnPurpose(h)) { wantStarted.delete(h); continue }
    const st = live.status(h)
    // a check waiting its turn reports itself paused until libtorrent's queue starts it
    if (!st || CHECKING_STATES.has(st.state)) continue
    if (!st.paused) { wantStarted.delete(h); continue }
    // Paused with auto-management off and no error is how a blob written while parked comes back, and only that is
    // corrected. A queued torrent is started by libtorrent's own queue, and one with an error by `recovery`, on a
    // growing backoff.
    if (st.autoManaged || st.errorCode) { wantStarted.delete(h); continue }
    live.resumeTorrent(h)
  }
}

export const COMPLETE_STATES = new Set([4, 5])

export const skipsQueue = (h: number) => isForced(h) || isWatchedPastQueue(h)
// `resumeTorrent` turns auto-management back on, which hands the torrent straight back to the queue
export const run = (h: number) => {
  if (skipsQueue(h)) session?.setFlags(h, 0, TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged)
  else session?.resumeTorrent(h)
}

export const wake = (h: number, stopped: StopReason = 'cache-idle') => {
  if (!clearStopReason(h, stopped)) return
  wantStart(h)
  run(h)
  recovery.hold(h, Date.now())
}

// Held adds, in upload mode until the pass above parks them. Without it libtorrent asks a webseed for 16 MiB ranges
// within about 50 ms of the metadata: 1 to 7 MB sent before that pass (swarm rig, 2026-11-14).
export const holdingUpload = handleSet()
// After the park's pause and before its save: out of upload mode a running torrent asks for pieces at once, and a blob
// saved in it brings the torrent back stuck.
export const releaseHold = (h: number) => {
  if (holdingUpload.delete(h)) session?.setFlags(h, 0, TORRENT_FLAG.uploadMode)
}
