import { get } from 'idb-keyval'
import { TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import type { Persisted } from './library'
import type { Totals } from './uptime'
import { NO_TOTALS, accumulate, sessionTotals, worthWriting } from './uptime'
import { TRICKLE_BYTES_PER_SECOND } from './window-plan'
import { isLimit } from './rate-limits'
import type { RateLimits } from './rate-limits'
import { DEFAULT_NETWORK_SETTINGS, normalizeNetworkSettings, type NetworkSettings } from './network-settings'
import { session, handles, byHandle, handleSet, infoHashByHandle, initialWebSeedsByHandle, webSeedsVersion, magnetByHandle, post, planByHandle } from './worker-state'
import { addedTrackersKey, addedWebSeedsKey, loadList, patchEntries, removedWebSeedsKey } from './worker-list'
import { magnetExtras } from './torrent-export'

/**
 * The session-wide ceilings in force, and the only record of them: the engine's getters would deadlock this thread. The
 * worker reads them from IndexedDB itself, so an engine started in any tab has them.
 */
export let sessionLimits: RateLimits = { down: 0, up: 0 }
export const setSessionLimits = (live: Session, next: RateLimits) => {
  sessionLimits = next
  live.setRateLimits({ download: next.down, upload: next.up })
}

export let networkSettings: NetworkSettings = DEFAULT_NETWORK_SETTINGS

export const applyDiscoveryFlags = (h: number) => {
  const dhtFlag = TORRENT_FLAG.disableDht ?? 0
  const pexFlag = TORRENT_FLAG.disablePex ?? 0
  const discoveryMask = dhtFlag | pexFlag
  if (!discoveryMask) return
  const own = switchesByHandle.get(h) ?? 0
  const flags = (networkSettings.disableDht || Boolean(own & dhtFlag) ? dhtFlag : 0)
    | (networkSettings.disablePex || Boolean(own & pexFlag) ? pexFlag : 0)
  session?.setFlags(h, flags, discoveryMask)
}

export const setNetworkSettings = (live: Session | null, next: NetworkSettings) => {
  networkSettings = normalizeNetworkSettings(next)
  if (!live) return
  // libtorrent-wasm 0.3.39 adds live setDhtEnabled; older builds only honor enableDht at createSession.
  const setDht = Reflect.get(live, 'setDhtEnabled')
  if (typeof setDht === 'function') (setDht as (on: boolean) => void).call(live, !networkSettings.disableDht)
  for (const h of handles) applyDiscoveryFlags(h)
}

// kept because the engine's limits are write-only and a trickle or prepare cap sits on top of them
const limitsByHandle = byHandle<{ down?: number, up?: number }>()
export const switchesByHandle = byHandle<number>()
export const PREPARE_BYTES_PER_SECOND = 128 * 1024
export const prepareCap = byHandle<number>()
export const trickling = handleSet()

/** How often counters that changed alone may arm a whole-library cloud upload. */
const COUNTER_BROADCAST_MS = 5 * 60_000
let lastCounterBroadcast = 0

const uptimeAtAdd = byHandle<Totals>()
/** The lifetime totals last written, and what the engine read then: a total is the first plus what came since. */
export const totalsStored = byHandle<Totals>()
export const totalsAtWrite = byHandle<Totals>()

export const readingOf = (st: {
  activeSeconds: number, seedingSeconds: number, allTimeDownload: number, allTimeUpload: number, wasted: number,
}): Totals => ({
  activeSeconds: st.activeSeconds,
  seedingSeconds: st.seedingSeconds,
  downloaded: st.allTimeDownload,
  uploaded: st.allTimeUpload,
  wasted: st.wasted,
})

export const startTotals = (live: Session) => {
  // Here rather than at the add, as a status exists only once a pump has reported on the torrent. Totals are a delta
  // from this, so a counter a resume blob restored is not counted twice.
  for (const h of handles) {
    if (uptimeAtAdd.has(h)) continue
    const st = live.status(h)
    if (!st) continue
    uptimeAtAdd.set(h, readingOf(st))
    totalsAtWrite.set(h, readingOf(st))
  }
}

export const storedTotals = (e: Partial<Persisted> | undefined): Totals => ({
  activeSeconds: e?.activeSeconds ?? 0,
  seedingSeconds: e?.seedingSeconds ?? 0,
  downloaded: e?.downloaded ?? 0,
  uploaded: e?.uploaded ?? 0,
  wasted: e?.wasted ?? 0,
})

export const totalsOf = (h: number): Totals => {
  const now = session?.status(h)
  const atWrite = totalsAtWrite.get(h)
  if (!now || !atWrite) return totalsStored.get(h) ?? NO_TOTALS
  return accumulate(totalsStored.get(h), atWrite, readingOf(now))
}

// none before the first reading: the engine's own figure may hold earlier sessions, restored from a resume blob
export const sessionUptimeOf = (h: number) => {
  const now = session?.status(h)
  const atAdd = uptimeAtAdd.get(h)
  return now && atAdd ? sessionTotals(atAdd, readingOf(now)) : NO_TOTALS
}

export const writeTotals = (live: Session) => {
  // The total is written and the base moved together: without the second the same seconds count again, without the
  // first they are lost. Quiet, as every `list` broadcast arms a cloud write.
  let wroteCounters = false
  const patches = new Map<string, Totals>()
  for (const h of handles) {
    const st = live.status(h)
    const ih = infoHashByHandle.get(h)
    const atWrite = totalsAtWrite.get(h)
    if (!st || !ih || !atWrite) continue
    wroteCounters = true
    const reading = readingOf(st)
    const totals = accumulate(totalsStored.get(h), atWrite, reading)
    if (!worthWriting(totalsStored.get(h), totals)) continue
    totalsStored.set(h, totals)
    totalsAtWrite.set(h, reading)
    patches.set(ih, totals)
  }
  if (patches.size) void patchEntries(patches, true).catch(() => {})

  // One loud broadcast every few minutes, as the cloud hook learns the list only from a `list` message and the writes
  // above are quiet. With every torrent paused too: the pass it arms also brings an open page what the account's
  // other devices changed, and the next few pictures and .torrent files.
  if (wroteCounters && Date.now() - lastCounterBroadcast >= COUNTER_BROADCAST_MS) {
    lastCounterBroadcast = Date.now()
    void loadList().then((list) => post({ type: 'list', list })).catch(() => {})
  }
}

// field by field, as a spread would put an explicit `undefined` over the ceiling not being changed
export const wantLimits = (h: number, limits: { down?: number, up?: number }) => {
  const merged = { ...limitsByHandle.get(h) }
  if (isLimit(limits.down)) merged.down = limits.down
  if (isLimit(limits.up)) merged.up = limits.up
  if (!isLimit(merged.down) && !isLimit(merged.up)) return
  limitsByHandle.set(h, merged)
  applyLimits(h)
}

// 0 is unlimited, so under no ceiling of the viewer's a trickle or prepare cap wins alone
export const downloadLimitOf = (h: number): number | undefined => {
  const own = limitsByHandle.get(h)?.down
  const cap = trickling.has(h) ? TRICKLE_BYTES_PER_SECOND : prepareCap.get(h)
  return cap !== undefined ? Math.min(own || cap, cap) : own
}

const applyLimits = (h: number) => {
  const limits = limitsByHandle.get(h)
  if (!session || !limits) return
  const down = downloadLimitOf(h)
  if (isLimit(down)) session.setDownloadLimit(h, down)
  if (isLimit(limits.up)) session.setUploadLimit(h, limits.up)
}

export const setSwitches = (h: number, flags: number, mask: number) => {
  const dhtFlag = TORRENT_FLAG.disableDht ?? 0
  const pexFlag = TORRENT_FLAG.disablePex ?? 0
  const kept = mask & (TORRENT_FLAG.sequentialDownload | dhtFlag | pexFlag | TORRENT_FLAG.superSeeding)
  if (kept) switchesByHandle.set(h, ((switchesByHandle.get(h) ?? 0) & ~kept) | (flags & kept))
  let effectiveFlags = flags
  let effectiveMask = mask
  if (networkSettings.disableDht && dhtFlag) {
    effectiveFlags |= dhtFlag
    effectiveMask |= dhtFlag
  }
  if (networkSettings.disablePex && pexFlag) {
    effectiveFlags |= pexFlag
    effectiveMask |= pexFlag
  }
  session?.setFlags(h, effectiveFlags, effectiveMask)
}

/** The engine forgets with the torrent what its entry holds, and a saved state brings back only a part. */
export const applyEntry = (h: number, e: Partial<Persisted> | undefined) => {
  totalsStored.set(h, storedTotals(e))
  // written to the engine by the pass over needsPriorityReset, which clears the window first
  planByHandle.set(h, { wanted: e?.wantedFiles, firstLast: e?.firstLast })
  wantLimits(h, { down: e?.downloadLimit, up: e?.uploadLimit })
  if (e?.switches) setSwitches(h, e.switches, e.switches)
  if (networkSettings.disableDht || networkSettings.disablePex) applyDiscoveryFlags(h)
  if (e?.infoHash) void get<string[]>(addedTrackersKey(e.infoHash)).then((urls) => {
    if (urls?.length && handles.includes(h)) session?.addTrackers(h, urls)
  }).catch(() => {})
  if (e?.infoHash) {
    const ih = e.infoHash
    const version = webSeedsVersion.get(h) ?? 0
    void Promise.all([
      get<string[]>(addedWebSeedsKey(ih)).catch(() => undefined),
      get<string[]>(removedWebSeedsKey(ih)).catch(() => undefined),
    ]).then(([added, removed]) => {
      if (!handles.includes(h) || infoHashByHandle.get(h) !== ih || !session) return
      if ((webSeedsVersion.get(h) ?? 0) !== version) return
      const dropped = new Set(removed ?? [])
      const base = [...(initialWebSeedsByHandle.get(h) ?? []), ...magnetExtras(magnetByHandle.get(h) ?? '').webSeeds, ...(added ?? [])]
      const merged = [...new Set(base)].filter((url) => !dropped.has(url))
      initialWebSeedsByHandle.set(h, merged)
      const addUrlSeeds = Reflect.get(session, 'addUrlSeeds')
      const removeUrlSeed = Reflect.get(session, 'removeUrlSeed')
      if (typeof addUrlSeeds === 'function' && added?.length) {
        const keep = added.filter((url) => !dropped.has(url))
        if (keep.length) (addUrlSeeds as (handle: number, urls: string[]) => string[]).call(session, h, keep)
      }
      if (typeof removeUrlSeed === 'function' && dropped.size) {
        for (const url of dropped) (removeUrlSeed as (handle: number, url: string) => boolean).call(session, h, url)
      }
    }).catch(() => {})
  }
}
