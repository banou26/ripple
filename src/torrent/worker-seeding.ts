import { CHECKING_STATES } from './recovery'
import { DEMO_SAVE_PATH } from './constants'
import { DEFAULT_SEEDING_POLICY, hasSeedingLimit, shouldStopSeeding } from './seeding-policy'
import type { SeedingPolicy } from './seeding-policy'
import { session, handles, infoHashByHandle, savePathByHandle, recovery, ephemeralHandles } from './worker-state'
import {
  isUserPaused, isCacheIdle, isSeedStopped, isForced, hasSeedBypass, setStopReason, clearStopReason, setCtrlFlag,
  hasAnySeedStopped, wantPause, wantStart, COMPLETE_STATES, run,
} from './worker-control'
import { patchList } from './worker-list'
import { totalsOf } from './worker-entry'
import { persistResume } from './worker-resume'
import { waitedOnMissing, activeViewers, activeWantedHeld, hasStreamWindow } from './worker-viewing'

export let seedingPolicy: SeedingPolicy = DEFAULT_SEEDING_POLICY
export const setSeedingPolicy = (next: SeedingPolicy) => { seedingPolicy = next }

export const policyWantsStop = (h: number): boolean => {
  if (!hasSeedingLimit(seedingPolicy) || !session) return false
  const st = session.status(h)
  if (!st || !COMPLETE_STATES.has(st.state)) return false
  return shouldStopSeeding(seedingPolicy, { ...totalsOf(h), held: st.totalDone })
}

const stopForSeedingPolicy = (h: number) => {
  setCtrlFlag(h, 'watchedPastQueue', false)
  setStopReason(h, 'seed-policy')
  setCtrlFlag(h, 'seedBypass', false)
  wantPause(h)
  session?.pauseTorrent(h)
  void persistResume(h)
  const ih = infoHashByHandle.get(h)
  if (ih) void patchList(ih, { seedStopped: true, seedBypass: false }).catch(() => {})
}

export const resumeFromPolicy = (h: number) => {
  wantStart(h)
  run(h)
  recovery.hold(h, Date.now())
  const ih = infoHashByHandle.get(h)
  if (ih) void patchList(ih, { seedStopped: false }).catch(() => {})
}

export const applySeedingPolicy = () => {
  if (!session) return
  if (!hasSeedingLimit(seedingPolicy) && !hasAnySeedStopped()) return
  for (const h of handles) {
    if (savePathByHandle.get(h) === DEMO_SAVE_PATH) continue
    // parked in cache-idle, which a policy edit must never wake
    if (isCacheIdle(h) || isUserPaused(h)) continue
    if (isForced(h) || hasSeedBypass(h)) {
      if (clearStopReason(h, 'seed-policy')) resumeFromPolicy(h)
      continue
    }
    const st = session.status(h)
    if (!st || CHECKING_STATES.has(st.state)) continue
    if (!COMPLETE_STATES.has(st.state)) {
      if (clearStopReason(h, 'seed-policy')) resumeFromPolicy(h)
      continue
    }
    const files = session.files(h) ?? null
    const active = activeViewers(h)
    if (ephemeralHandles.has(h) && hasStreamWindow(h, files, active)) continue
    if (policyWantsStop(h)) {
      if (waitedOnMissing(h) || (active.length > 0 && (!files || !activeWantedHeld(h, files, active)))) continue
      if (!isSeedStopped(h)) stopForSeedingPolicy(h)
    } else if (clearStopReason(h, 'seed-policy')) {
      resumeFromPolicy(h)
    }
  }
}
