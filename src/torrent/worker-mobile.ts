import type { Session } from 'libtorrent-wasm'
import { handles } from './worker-state'
import { COMPLETE_STATES, hasSeedBypass, isOverMobile, isStoppedOnPurpose, setStopReason, wake, wantPause } from './worker-control'
import { activeViewers, waitedOnMissing } from './worker-viewing'

export let waiting = false
/** Whether the device is on mobile data and its person wants torrents to wait for Wi-Fi, as the page says. */
export const setWaiting = (on: boolean) => { waiting = on }

/**
 * What uses mobile data all the same: the search for a file list, what somebody watches, saves or reads, and what the
 * person started there. That start is over with the download, as sharing goes on without an end: a finished torrent
 * shares only when it was started finished, which sets `seedBypass`.
 */
const goesOn = (live: Session, h: number): boolean =>
  !live.files(h) || activeViewers(h).length > 0 || waitedOnMissing(h)
  || (isOverMobile(h) && (hasSeedBypass(h) || !COMPLETE_STATES.has(live.status(h)?.state ?? -1)))

/** Stops each torrent that has to wait for Wi-Fi, and runs again each that no longer has to. */
export const tendMobileData = (live: Session) => {
  for (const h of handles) {
    if (!waiting || goesOn(live, h)) wake(h, 'mobile-data')
    else if (!isStoppedOnPurpose(h)) { setStopReason(h, 'mobile-data'); wantPause(h) }
  }
}
