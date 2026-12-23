import './node-shims'

import { lookup } from '@fkn/lib/dns'
import { get, set, del, update } from 'idb-keyval'
import { createSession, offlineHost, PRIORITY, TORRENT_FLAG } from 'libtorrent-wasm'
import type { Reachability, Session, TorrentFiles, TorrentStatus, TrackerInfo } from 'libtorrent-wasm'

import type { ObservedStatus, RecoveryState } from './recovery'
import type { Admit, MeasurableStorage } from './opfs-storage'
import type { EvictionCandidate, StorageFull, Verdict } from './storage-budget'
import type { FileGeometry, Range, WindowPlan } from './window-plan'
import type { Persisted, Removal, SaveLocation } from './library'
import type { Film, Places } from './moved-files'

import { hexInfoHash, magnetInfoHash, sameInfoHash } from './magnet'
import { pickVideoFile } from './pick-video'
import { READ_SIZE, deadlineStepMsFor, shouldReanchor, windowBytes, windowPiecesFor } from './stream-plan'
import { createResilientStorage, createSyncAccessHandle } from './opfs-storage'
import { createChunkedStorage } from './chunked-storage'
import { ACTIVE_STATES, CHECKING_STATES, pauseLanded, createRecoveryTracker } from './recovery'
import { hasMissingWantedPiece } from './missing-pieces'
import { NO_INBOUND, countInbound } from './inbound'
import type { Totals, Uptime } from './uptime'

import { NO_TOTALS, TOTAL_KEYS, accumulate, mergeTotals, sessionTotals, worthWriting } from './uptime'
import { MARGIN_BYTES, isFirefox, isOriginFull, keptReserve, keptRoom, planEviction } from './storage-budget'
import { TRICKLE_BYTES_PER_SECOND, chunksReached, isAmple, isWindowed, piecesOf, piecesOfChunk, planWindow, shareRoom, shouldTrickle } from './window-plan'
// aliased, as `storage` in this module is the engine's backend
import { storage as originStorage } from '@banou/ponyfill'
import { sweepProbes, sweepSaveRoot } from './opfs-sweep'
import { ASKS } from './engine-protocol'
import { DEMO_SAVE_PATH } from './constants'
import { CACHE_ROOT, LIST_KEY, REMOVED_KEY, SHARED_ROOT, SYNCED_FILE_CAP, applyRemovals, cacheSavePathFor, copiedKey, isCacheSavePath, keptChoice, mergeEntry, mergeRemovals, ownsItsDirectory, placesKey, resumeKey, savePathFor, staysEphemeral, syncedMetadata, thumbnailKey, torrentKey, writtenKey } from './library'
import { createHybridStorage, isGrantedSavePath, isNativeSavePath, isSourceSavePath, nativeSavePathFor, sourceSavePathFor } from './hybrid-storage'
import { hasPiece } from './downloaded-ranges'
import { findFilms, isGone } from './moved-files'
import { ownPieces, piecePlan, planIsDefault, tailOf } from './piece-plan'
import { buildTorrentFile, infoFromResume, magnetExtras, resumeHasPrivateInfo } from './torrent-export'
import { isPrivateTorrent, readTorrentFile } from './torrent-file'
import { currentLocation, savePathIn } from './save-location'
import { RATE_LIMITS_KEY, isLimit, normalizeLimits } from './rate-limits'
import type { RateLimits } from './rate-limits'
import {
  DEFAULT_SEEDING_POLICY, SEEDING_POLICY_KEY, hasSeedingLimit, normalizeSeedingPolicy, sameSeedingPolicy,
  shouldStopSeeding,
} from './seeding-policy'
import type { SeedingPolicy } from './seeding-policy'
import type { SourceRef } from './walk-source'
import type { Said } from '../i18n/said'
import type { EngineTransport } from './vpn-config'
import type { PeerInfo } from './plugin-peers'
import type { WebrtcPeers } from './webrtc-peers'

import { pluginPeers } from './plugin-peers'
import { WEBRTC_PEERS } from './vpn-config'
import { fileFrom } from './walk-source'
import { directPeers, relayPeers } from './webrtc-peers'
import { FKN_SERVERS, relaySockets } from './relay-sockets'

import { forPage } from '../i18n/said'

// the message channel is shared with @fkn/lib's socket relay, so a type missing here is dropped in silence
const OWN = new Set(['add-magnet', 'add-torrent-file', 'create-source', 'reserve-storage', 'start-source', 'read', 'cancel-read', 'remove', 'relocate', 'set-location', 'set-folders', 'set-folder', 'find-files', 'set-plan', 'delete-file', 'delete-local-files', 'remove-missing', 'watch', 'unwatch', 'unwatch-owner', 'pause', 'resume', 'force-start', 'recheck', 'import-list', 'clear-list', 'start', 'start-many', 'retry', 'retry-now', 'flush-resume', 'inspect', 'torrent-detail', 'set-flags', 'reannounce', 'add-trackers', 'queue-move', 'set-limits', 'set-session-limits', 'set-seeding-policy', 'set-temporary', 'export-start', 'export-chunk', 'export-end', 'import-start', 'import', 'read-magnet', 'serve', 'close-sockets'])

export type TorrentSnapshot = {
  handle: number
  /** Across sessions, unlike the counters on `status`. */
  uptime: Uptime
  /** Of `totals`, this session's part. An engine of an older build, in another tab, sends the seconds alone. */
  sessionUptime: Totals
  totals: Totals
  magnet: string
  files: TorrentFiles | null
  status: TorrentStatus | null
  bitfield: { numPieces: number, pieceLength: number, length: number, pieces: Uint8Array } | null
  recovery: RecoveryState | null
  /** `recovery`'s message is the browser refusing a write for want of room, which to the engine is any I/O error. */
  refused?: boolean
  userPaused: boolean
  /** The watched file is bigger than the room here, so only a window of it is kept as it plays. */
  windowed: boolean
  /** Bigger than the room there would be with every other temporary film gone too, so it is never whole here. */
  tooBig?: boolean
  ephemeral: boolean
  /**
   * Completed downloads, the highest any tracker reports, or -1 when none has. Asked for only while the torrent has a
   * viewer, and a UDP tracker never sends it.
   */
  swarmDownloads: number
  /** Since when it downloads with nobody connected, as `Date.now()` of the engine. Absent while it is not looking. */
  noPeersSince?: number
  /** Since when it downloads from peers that together lack a wanted piece, as `Date.now()` of the engine. */
  unavailableSince?: number
}

/**
 * The peers and trackers of the one torrent named with `inspect`. Not part of {@link TorrentSnapshot}, as those of a
 * whole library are over a thousand rows on the message channel twice a second.
 */
export type TorrentDetail = {
  handle: number
  peers: PeerInfo[]
  trackers: TrackerInfo[]
  /** Bytes it takes in browser storage, absent before the first measure and for a torrent in a folder. */
  storageBytes?: number
  /**
   * How many connected peers have each piece, seeds included, one entry a piece. Absent before the file list, and
   * while libtorrent keeps no count: for a torrent that has every piece, or one checking its files. Transferred.
   */
  availability?: Uint16Array
}

/** The handle a created torrent is read from. The page writes and reads it, and this worker only deletes it. */
const sourceKey = (ih: string) => 'ripple:source:' + ih
/**
 * The trackers the person added to a torrent, as a move deletes the resume data that carries them and a created torrent
 * has none. Never in the synced list: a tracker url can carry a private passkey.
 */
const addedTrackersKey = (ih: string) => 'ripple:trackers:' + ih
export type { Persisted }
export type { Reachability }
export type { PeerInfo, TrackerInfo }

/** The page names the worker `direct` when the VPN is off: no relay behind the engine, every peer a WebRTC one. */
const transport: EngineTransport = WEBRTC_PEERS && self.name === 'direct' ? 'direct' : 'relay'
const relay = transport === 'relay' ? relaySockets() : null

let session: Session | null = null
let webrtc: WebrtcPeers | null = null
const plugins = pluginPeers()
let storage: MeasurableStorage | null = null
// What kept downloads may grow browser storage by, as the last budget pass measured it, against every write's growth
// since: one write into a sparse file can take gigabytes. A temporary torrent's is never refused.
let kept = { room: Infinity, grownAt: 0 }
let grown = 0
const admit: Admit = (id, growth) => {
  const refused = grown - kept.grownAt + growth > kept.room
    && handles.some((h) => !ephemeralHandles.has(h) && session?.files(h)?.storageIndex === id)
  if (!refused) grown += growth
  return !refused
}
// a build-time knob, for the end to end test of a file bigger than the room
const cache = createChunkedStorage(Number(import.meta.env.VITE_RIPPLE_CHUNK_BYTES) || undefined, admit)
/**
 * The folders the person granted, the one new films go to first. A page that holds permitted handles pushes them in, as
 * a grant belongs to a realm and lapses with a reload, so none is an ordinary state.
 */
let folders: readonly FileSystemDirectoryHandle[] = []
/** While the browser has yet to allow a folder or a found file again: a file in none of `folders` may be there. */
let waiting = true
/** The files found elsewhere than at their path in a folder, by the torrent's save path. */
const placesByPath = new Map<string, Places>()
/** When each file was last written as its pieces were checked (`writtenKey`), by save path, for one made here too. */
const writtenByPath = new Map<string, Record<number, number>>()
/**
 * The files each created torrent is served from, by save path, in the torrent's order with `null` at every pad file:
 * libtorrent reads by that index, so a dense array would serve another file's bytes from the first pad on, with no
 * error. The page keeps the durable copy, as regaining a lapsed grant needs a gesture.
 */
const sourceHandles = new Map<string, (SourceRef | null)[]>()
let readyPosted = false
const handles: number[] = []
const magnetByHandle = new Map<number, string>()
const infoHashByHandle = new Map<number, string>()
const savePathByHandle = new Map<number, string>()
// what the blob last written for each handle was taken from, so a torrent with nothing new is not written again
const resumeSaved = new Map<number, string>()
// the pieces held as well as the bytes fetched, since a film played through a window drops some as it gains others
const savedFrom = (st: TorrentStatus) => [st.paused, st.allTimeDownload, st.totalDone].join()
type StopReason = 'user' | 'cache-idle' | 'seed-policy'
type HandleControl = {
  stop?: StopReason
  userStarted?: boolean
  forced?: boolean
  watchedPastQueue?: boolean
  seedBypass?: boolean
}
const handleControl = new Map<number, HandleControl>()
const ctrl = (h: number): HandleControl => {
  let state = handleControl.get(h)
  if (!state) { state = {}; handleControl.set(h, state) }
  return state
}
const stopReasonOf = (h: number): StopReason | undefined => handleControl.get(h)?.stop
const isUserPaused = (h: number) => stopReasonOf(h) === 'user'
const isCacheIdle = (h: number) => stopReasonOf(h) === 'cache-idle'
const isSeedStopped = (h: number) => stopReasonOf(h) === 'seed-policy'
const isStoppedOnPurpose = (h: number) => stopReasonOf(h) !== undefined
const isForced = (h: number) => handleControl.get(h)?.forced === true
const isUserStarted = (h: number) => handleControl.get(h)?.userStarted === true
const isWatchedPastQueue = (h: number) => handleControl.get(h)?.watchedPastQueue === true
const hasSeedBypass = (h: number) => handleControl.get(h)?.seedBypass === true
const setStopReason = (h: number, reason: StopReason) => { ctrl(h).stop = reason }
const clearStopReason = (h: number, reason?: StopReason): boolean => {
  const state = handleControl.get(h)
  if (!state?.stop || (reason && state.stop !== reason)) return false
  delete state.stop
  return true
}
const setCtrlFlag = (h: number, key: 'userStarted' | 'forced' | 'watchedPastQueue' | 'seedBypass', on: boolean): boolean => {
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
const clearAllSeedBypass = () => {
  for (const state of handleControl.values()) delete state.seedBypass
}
const hasAnySeedStopped = () => {
  for (const state of handleControl.values()) if (state.stop === 'seed-policy') return true
  return false
}
// What Ripple wants the engine's pause flag to be, for torrents whose state it has to see first. A pause waits for the
// torrent's check to end, as it would stop it. A start waits for the state the restore brought back: a resume blob
// restores libtorrent's own `paused`, and only the library entry says what the person chose.
const wantPaused = new Set<number>()
const wantStarted = new Set<number>()
const wantPause = (h: number) => { wantStarted.delete(h); wantPaused.add(h) }
const wantStart = (h: number) => { wantPaused.delete(h); wantStarted.add(h) }
const resumeRetry = new Map<number, { tries: number, at: number }>()
const noPeersSince = new Map<number, number>()
const unavailableSince = new Map<number, number>()
// with no relay, a torrent that finds no WebRTC peer is ordinary, and kicking it only tells its trackers stopped
const recovery = createRecoveryTracker(transport === 'relay')

// the engine's -1 (empty input) and -2 (unparseable) come back as the top of the unsigned range
const addFailed = (handle: number) => handle >= 0xFFFFFF00
const NOT_ADDED = -2 >>> 0

/** For every magnet, typed, stored or synced. One naming two torrents gets the engine's own -2, not the last one. */
const addMagnet = (live: Session, magnet: string, savePath: string): number =>
  magnetInfoHash(magnet) ? live.addMagnet(magnet, savePath) : NOT_ADDED

const post = (msg: any, transfer?: Transferable[]) => (self as any).postMessage(msg, transfer ?? [])

const snapshot = (): TorrentSnapshot[] =>
  handles.map((h) => {
    const bf = session!.bitfield(h)
    const totals = totalsOf(h)
    const files = session!.files(h)
    const stopped = recovery.state(h)
    return {
      handle: h,
      magnet: magnetByHandle.get(h) ?? '',
      files,
      status: session!.status(h),
      bitfield: bf ? { numPieces: bf.numPieces, pieceLength: bf.pieceLength, length: bf.length, pieces: bf.pieces } : null,
      recovery: stopped,
      userPaused: isUserPaused(h),
      windowed: windows.has(h),
      ephemeral: ephemeralHandles.has(h),
      ...(tooBig.has(h) ? { tooBig: true } : {}),
      ...(stopped?.message && files && storage?.refusedFile(files.storageIndex) !== undefined ? { refused: true } : {}),
      ...(noPeersSince.has(h) ? { noPeersSince: noPeersSince.get(h) } : {}),
      ...(unavailableSince.has(h) ? { unavailableSince: unavailableSince.get(h) } : {}),
      swarmDownloads: Math.max(-1, ...(session?.lastTrackers(h).map((t) => t.downloaded) ?? [])),
      uptime: totals,
      sessionUptime: sessionUptimeOf(h),
      totals,
    }
  })

// none before the first reading: the engine's own figure may hold earlier sessions, restored from a resume blob
const sessionUptimeOf = (h: number) => {
  const now = session?.status(h)
  const atAdd = uptimeAtAdd.get(h)
  return now && atAdd ? sessionTotals(atAdd, readingOf(now)) : NO_TOTALS
}

const loadList = async (): Promise<Persisted[]> => (await get(LIST_KEY)) ?? []

// Chrome keeps a value over 64 KB, which the list is from about 150 torrents on, in a file of its own, and can lose it
// in a power cut. Every read then fails for good and an `update` never ends, but it can be written anew (Chromium 149).
const LIST_COPY_KEY = `${LIST_KEY}:copy`
const LIST_COPY_MS = 10 * 60_000
let copyDue = 0

const firstList = async (): Promise<Persisted[]> => {
  try { return await loadList() } catch (err) {
    const copy = await get<Persisted[]>(LIST_COPY_KEY)
    if (!copy) throw err
    await set(LIST_KEY, copy)
    return copy
  }
}

// update() keeps each read-modify-write in one IDB transaction, so interleaved async handlers can't drop entries
const changeList = async (change: (list: Persisted[]) => Persisted[]): Promise<Persisted[]> => {
  let list: Persisted[] = []
  await update<Persisted[]>(LIST_KEY, (prev) => (list = change(prev ?? [])))
  if (Date.now() >= copyDue) {
    copyDue = Date.now() + LIST_COPY_MS
    void set(LIST_COPY_KEY, list).catch(() => {})
  }
  return list
}

// `over` lands after the merge, for a save path the merge would keep
const upsertList = async (entry: Persisted, over?: Partial<Persisted>) => {
  // after its last removal, which a clock that was ahead can have dated later than now
  const removal = (await get<Removal[]>(REMOVED_KEY).catch(() => undefined))?.find((r) => r.infoHash === entry.infoHash)
  const added = { ...entry, addedAt: Math.max(entry.addedAt, (removal?.removedAt ?? 0) + 1) }
  const list = await changeList((list) => {
    const i = list.findIndex((e) => e.infoHash === entry.infoHash)
    const merged = { ...mergeEntry(i >= 0 ? list[i] : null, added), ...over }
    if (i >= 0) list[i] = merged; else list.push(merged)
    return list
  })
  post({ type: 'list', list })
}

// `quiet` skips the broadcast, as every `list` message arms a debounced cloud backup write
const patchEntries = async (patches: ReadonlyMap<string, Partial<Persisted>>, quiet = false) => {
  const list = await changeList((list) => list.map((e) => ({ ...e, ...patches.get(e.infoHash) })))
  if (!quiet) post({ type: 'list', list })
}
const patchList = (ih: string, patch: Partial<Persisted>, quiet = false) => patchEntries(new Map([[ih, patch]]), quiet)

/** Every pump goes through here. Only who sent wrong bytes is heard, as other failures arrive on the status. */
const pumpAlerts = (live: Session) => plugins.hear(live.popAlerts())

/**
 * Store the list in the order of the engine's queue: no saved state holds a torrent's place in it, and the restart adds
 * the list from first to last, each at the queue's end.
 */
const keepQueueOrder = async (live: Session) => {
  // a move shows only in the statuses asked for after it
  for (const h of handles) live.postStatus(h)
  live.tick()
  pumpAlerts(live)
  const places = new Map([...infoHashByHandle].map(([h, ih]) => [ih, live.status(h)?.queuePosition ?? -1]))
  const last = handles.length
  // a finished torrent's place is -1, and it goes last with those not on this device
  const placeOf = (e: Persisted) => { const at = places.get(e.infoHash) ?? -1; return at < 0 ? last : at }
  await changeList((list) => list.sort((a, b) => placeOf(a) - placeOf(b)))
}

const touchUsed = (h: number) => {
  const ih = infoHashByHandle.get(h)
  if (ih) void patchList(ih, { lastUsedAt: Date.now() }, true).catch(() => {})
}
const keepPlaces = async (ih: string, places: Places) => {
  placesByPath.set(nativeSavePathFor(ih), places)
  await set(placesKey(ih), places).catch(() => {})
}
const forgetPlaces = async (ih: string) => {
  placesByPath.delete(nativeSavePathFor(ih))
  writtenByPath.delete(nativeSavePathFor(ih))
  await del(placesKey(ih)).catch(() => {})
  await del(writtenKey(ih)).catch(() => {})
}
const forgetStored = async (ih: string) => {
  await del(resumeKey(ih)).catch(() => {})
  await del(torrentKey(ih)).catch(() => {})
  await del(sourceKey(ih)).catch(() => {})
  await del(addedTrackersKey(ih)).catch(() => {})
  // the page drops it on a Remove too, but a row taken by another device's removal has no page action
  await del(thumbnailKey(ih)).catch(() => {})
  await del(copiedKey(ih)).catch(() => {})
  await forgetPlaces(ih)
}
const removeFromList = async (ih: string) => {
  // the list's copy must lose it now too
  copyDue = 0
  let addedAt = 0
  const list = await changeList((list) => {
    addedAt = list.find((e) => e.infoHash === ih)?.addedAt ?? 0
    return list.filter((e) => e.infoHash !== ih)
  })
  // for the cloud backup, whose next write would put the entry back. Not dated before the add, which a clock that was
  // ahead can have dated later than now
  await update<Removal[]>(REMOVED_KEY, (prev) => mergeRemovals(prev, [{ infoHash: ih, removedAt: Math.max(Date.now(), addedAt) }]))
  await forgetStored(ih)
  post({ type: 'list', list })
}

// temporary torrents: their bytes are a cache, the only ones the budget pass ever deletes
const ephemeralHandles = new Set<number>()
const COMPLETE_STATES = new Set([4, 5])
let seedingPolicy: SeedingPolicy = DEFAULT_SEEDING_POLICY
const skipsQueue = (h: number) => isForced(h) || isWatchedPastQueue(h)
// `resumeTorrent` turns auto-management back on, which hands the torrent straight back to the queue
const run = (h: number) => {
  if (skipsQueue(h)) session?.setFlags(h, 0, TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged)
  else session?.resumeTorrent(h)
}
// When a torrent last served a read without a viewer, as the library's save, zip and folder mirror do: a viewer check
// alone would have it evicted mid-copy. A read under a viewer is held by that viewer's claim.
const lastReadAt = new Map<number, number>()
// Parked torrents a read woke, which nothing else parks again. The pump does once no read waits and none without a
// viewer has come for PARK_AFTER_READ_MS: a save asks for its next chunk at once, or for a failed one within 3 s.
const wokenByRead = new Set<number>()
const PARK_AFTER_READ_MS = 5_000
const needsRootEntry = new Set<number>()


let inspecting: number | null = null
let trackersPolledAt = 0
const TRACKER_POLL_MS = 5_000
// measured on that poll, as a measure reads every file with no handle open
let inspectedBytes: { handle: number, bytes: number | null } | null = null
// for every watched torrent, whose download count the player shows: `inspect` has one subject per engine
let swarmPolledAt = 0

// Slower than the 500 ms pass, as it asks every torrent: thirty with forty peers each are over a thousand records
// across the wasm boundary. The last answer holds between polls.
const PEER_POLL_MS = 2_000
let peersPolledAt = 0
let inboundNow = NO_INBOUND
let dhtNodes = 0
let dhtReadAt = 0

// a pack of many thousand files takes longer to measure than the poll
const measuring = new Set<number>()

const measureInspected = async (handle: number) => {
  if (measuring.has(handle)) return
  measuring.add(handle)
  try {
    const id = session?.files(handle)?.storageIndex
    const bytes = id === undefined || !storage ? null : await storage.usageOfStorage(id)
    if (handle === inspecting) inspectedBytes = { handle, bytes }
  } finally {
    measuring.delete(handle)
  }
}

/**
 * Asks without waiting and reads the last answer: peers() and trackers() are answered by the next alert pump, and the
 * synchronous getters under them would deadlock on this thread, which is the one that ticks.
 */
const inspectDetail = (now: number): TorrentDetail | null => {
  const handle = inspecting
  if (handle == null || !handles.includes(handle)) return null
  void session!.peers(handle)
  if (now - trackersPolledAt >= TRACKER_POLL_MS) {
    trackersPolledAt = now
    void session!.trackers(handle)
    void measureInspected(handle).catch(() => {})
  }
  const own = session!.lastTrackers(handle)
  const availability = session?.pieceAvailability(handle)
  return {
    handle,
    peers: plugins.mark(session!.lastPeers(handle)),
    // the WebSocket trackers WebRTC peers are found through are no trackers of libtorrent's, so its list lacks them
    trackers: [...(relay ? own : own.map(notContacted)), ...webrtc?.trackers(handle) ?? []],
    storageBytes: inspectedBytes?.handle === handle ? inspectedBytes.bytes ?? undefined : undefined,
    ...(availability?.length ? { availability } : {}),
  }
}

// with no relay each ask of libtorrent's own trackers fails at once on the offline host, which says nothing about them
const notContacted = (tracker: TrackerInfo): TrackerInfo => ({ ...tracker, message: '', fails: -1, updating: false, nextAnnounceIn: -1 })

// Every state message is built here: the page reads a missing `detail` as none, which empties an open panel. The limits
// ride it so that every tab shows those in force, as idb-keyval has no change notification.
const postState = () => {
  const detail = inspectDetail(Date.now())
  post({
    type: 'state', torrents: snapshot(), transport, reachable: session!.reachable(), inboundNow, dhtNodes,
    detail, rateLimits: { ...sessionLimits },
  }, detail?.availability ? [detail.availability.buffer] : [])
}

/** Only once a torrent is to run: behind the relay it takes a 1 MB file, a socket and a connection. */
const findWebrtcPeers = () => {
  if (!WEBRTC_PEERS || webrtc || closing || !session || !(reading.size || handles.some((h) => !isStoppedOnPurpose(h)))) return
  webrtc = relay ? relayPeers(session, relay) : directPeers(session, post)
}

const rootEntriesOf = (h: number): string[] => {
  const files = session?.files(h)
  if (!files) return []
  const names = files.files.map((f) => f.path.split('/').filter(Boolean)[0]).filter(Boolean) as string[]
  return [...new Set(names)]
}

const track = (h: number, magnet: string, ih: string | null, savePath: string, ephemeral = false) => {
  if (!handles.includes(h)) { handles.push(h); writtenByPath.delete(savePath) }
  magnetByHandle.set(h, magnet)
  if (ih) { infoHashByHandle.set(h, ih); needsRootEntry.add(h) }
  savePathByHandle.set(h, savePath)
  if (ephemeral) ephemeralHandles.add(h); else ephemeralHandles.delete(h)
}
const untrack = (h: number) => {
  const i = handles.indexOf(h); if (i >= 0) handles.splice(i, 1)
  magnetByHandle.delete(h); infoHashByHandle.delete(h); savePathByHandle.delete(h); resumeSaved.delete(h)
  handleControl.delete(h); recovery.forget(h); resumeInFlight.delete(h); readsByHandle.delete(h)
  wantPaused.delete(h); wantStarted.delete(h); resumeRetry.delete(h)
  viewers.delete(h); newlyWatched.delete(h); pendingViewing.delete(h); needsPriorityReset.delete(h); planByHandle.delete(h)
  limitsByHandle.delete(h); switchesByHandle.delete(h)
  uptimeAtAdd.delete(h); totalsAtWrite.delete(h); totalsStored.delete(h)
  ephemeralHandles.delete(h); lastReadAt.delete(h); wokenByRead.delete(h); needsRootEntry.delete(h); holdingUpload.delete(h)
  headFirst.delete(h)
  prepareCap.delete(h)
  windows.delete(h); roomByHandle.delete(h); tooBig.delete(h); giving.delete(h); trickling.delete(h); dropsRunning.delete(h); dropsAgain.delete(h)
  deleting.delete(h); deletesRunning.delete(h); deletesAgain.delete(h)
  exporting.delete(h); noPeersSince.delete(h); unavailableSince.delete(h); folderUnchecked.delete(h); lost.delete(h); nextLook.delete(h)
  resumingCommands.delete(h)
}

const handleOf = (ih: string | null | undefined): number | undefined =>
  handles.find((h) => sameInfoHash(infoHashByHandle.get(h), ih))

const wake = (h: number, stopped: StopReason = 'cache-idle') => {
  if (!clearStopReason(h, stopped)) return
  wantStart(h)
  session?.resumeTorrent(h)
  recovery.hold(h, Date.now())
}

// Priorities ride in resume data, so a torrent saved while one file streamed comes back with the others skipped. The
// pump writes its own once the layout lands, unless a viewer has planned a window by then.
const needsPriorityReset = new Set<number>()
// Held adds, in upload mode until the pass above parks them. Without it libtorrent asks a webseed for 16 MiB ranges
// within about 50 ms of the metadata: 1 to 7 MB sent before that pass (swarm rig, 2026-11-14).
const holdingUpload = new Set<number>()
// After the park's pause and before its save: out of upload mode a running torrent asks for pieces at once, and a blob
// saved in it brings the torrent back stuck.
const releaseHold = (h: number) => {
  if (holdingUpload.delete(h)) session?.setFlags(h, 0, TORRENT_FLAG.uploadMode)
}
// Folder torrents whose files are to be looked for: restored, checked again, or with a read that found no file. The
// engine trusts a saved state without asking the storage (`no_verify_files`): with its files deleted, a torrent came
// back seeding at progress 1 (libtorrent-wasm 0.3.28), and a running one stays at 100% while each peer's request is
// refused (0.3.37).
const folderUnchecked = new Set<number>()
/** Those with a read that found no file, checked whole again even when it is back: another may have taken its name. */
const lost = new Set<number>()
/**
 * When a read may have a torrent looked for again that was left as it was, as a folder refused to be read. A peer asks
 * many times a second, and each look goes through every file of the other folders.
 */
const nextLook = new Map<number, number>()
const LOOK_AGAIN_MS = 10 * 60_000

/**
 * What each torrent downloads when nobody is watching it. Kept here and in the list entry, as the engine's copy does
 * not survive: `applyViewing` clears the priorities of any torrent with no viewer, on a restore too.
 */
const planByHandle = new Map<number, { wanted?: number[], firstLast?: boolean }>()

/**
 * The session-wide ceilings in force, and the only record of them: the engine's getters would deadlock this thread. The
 * worker reads them from IndexedDB itself, so an engine started in any tab has them.
 */
let sessionLimits: RateLimits = { down: 0, up: 0 }

// kept because the engine's limits are write-only and a trickle or prepare cap sits on top of them
const limitsByHandle = new Map<number, { down?: number, up?: number }>()
const switchesByHandle = new Map<number, number>()
const PREPARE_BYTES_PER_SECOND = 128 * 1024
const prepareCap = new Map<number, number>()

/** How often counters that changed alone may arm a whole-library cloud upload. */
const COUNTER_BROADCAST_MS = 5 * 60_000
let lastCounterBroadcast = 0

const uptimeAtAdd = new Map<number, Totals>()
/** The lifetime totals last written, and what the engine read then: a total is the first plus what came since. */
const totalsStored = new Map<number, Totals>()
const totalsAtWrite = new Map<number, Totals>()

const readingOf = (st: {
  activeSeconds: number, seedingSeconds: number, allTimeDownload: number, allTimeUpload: number, wasted: number,
}): Totals => ({
  activeSeconds: st.activeSeconds,
  seedingSeconds: st.seedingSeconds,
  downloaded: st.allTimeDownload,
  uploaded: st.allTimeUpload,
  wasted: st.wasted,
})

const storedTotals = (e: Partial<Persisted> | undefined): Totals => ({
  activeSeconds: e?.activeSeconds ?? 0,
  seedingSeconds: e?.seedingSeconds ?? 0,
  downloaded: e?.downloaded ?? 0,
  uploaded: e?.uploaded ?? 0,
  wasted: e?.wasted ?? 0,
})

const totalsOf = (h: number): Totals => {
  const now = session?.status(h)
  const atWrite = totalsAtWrite.get(h)
  if (!now || !atWrite) return totalsStored.get(h) ?? NO_TOTALS
  return accumulate(totalsStored.get(h), atWrite, readingOf(now))
}

// field by field, as a spread would put an explicit `undefined` over the ceiling not being changed
const wantLimits = (h: number, limits: { down?: number, up?: number }) => {
  const merged = { ...limitsByHandle.get(h) }
  if (isLimit(limits.down)) merged.down = limits.down
  if (isLimit(limits.up)) merged.up = limits.up
  if (!isLimit(merged.down) && !isLimit(merged.up)) return
  limitsByHandle.set(h, merged)
  applyLimits(h)
}

// 0 is unlimited, so under no ceiling of the viewer's a trickle or prepare cap wins alone
const downloadLimitOf = (h: number): number | undefined => {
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

const setSwitches = (h: number, flags: number, mask: number) => {
  session?.setFlags(h, flags, mask)
  const kept = mask & (TORRENT_FLAG.sequentialDownload | TORRENT_FLAG.disableDht | TORRENT_FLAG.disablePex | TORRENT_FLAG.superSeeding)
  if (kept) switchesByHandle.set(h, ((switchesByHandle.get(h) ?? 0) & ~kept) | (flags & kept))
}

/** The engine forgets with the torrent what its entry holds, and a saved state brings back only a part. */
const applyEntry = (h: number, e: Partial<Persisted> | undefined) => {
  totalsStored.set(h, storedTotals(e))
  // written to the engine by the pass over needsPriorityReset, which clears the window first
  planByHandle.set(h, { wanted: e?.wantedFiles, firstLast: e?.firstLast })
  wantLimits(h, { down: e?.downloadLimit, up: e?.uploadLimit })
  if (e?.switches) setSwitches(h, e.switches, e.switches)
  if (e?.infoHash) void get<string[]>(addedTrackersKey(e.infoHash)).then((urls) => {
    if (urls?.length && handles.includes(h)) session?.addTrackers(h, urls)
  }).catch(() => {})
}

// short, so a plan that starved a read is rewritten quickly; the longest read, (18 + 20) attempts, stays under the
// caller's 240 s in client.ts
const READ_ATTEMPT_MS = 6_000
const READ_ATTEMPTS = 18
// attempts that end while the engine's sockets are being reopened, not counted in READ_ATTEMPTS
const READ_RECONNECTING_ATTEMPTS = 20
const healing = (s: Session) => s.reachable().listeners?.some((l) => l.healing) === true
// how many of a stalled read's missing pieces are taken back from their peers per attempt, a bound for small pieces
const CANCEL_PER_STALL = 16

// why a read failed, which the download page shows the viewer after "The download stopped:"
const TORRENT_REMOVED = forPage.formatMessage({ id: 'torrent removed', defaultMessage: 'torrent removed' })
const TORRENT_PAUSED = forPage.formatMessage({ id: 'torrent paused', defaultMessage: 'torrent paused' })

const readsByHandle = new Map<number, Map<number, { fileIndex: number, offset: number, len: number, viewer?: string }>>()
// a player that closes cancels none of its reads, so a read whose viewer has left waits for nobody
const waitedOn = (h: number) => [...readsByHandle.get(h)?.values() ?? []].some((r) => !r.viewer || viewers.get(h)?.has(r.viewer))
const waitedOnMissing = (h: number) => [...readsByHandle.get(h)?.values() ?? []]
  .some((r) => (!r.viewer || viewers.get(h)?.has(r.viewer)) && !hasBytes(h, r.fileIndex, r.offset, r.len))
const failReads = (h: number, error: Said) => {
  const ids = readsByHandle.get(h)
  if (!ids?.size) return
  for (const id of ids.keys()) post({ type: 'read-error', id, error })
  ids.clear()
}

/**
 * A magnet has no directory in OPFS until its first write, and the restore reads a resume blob with none behind it as
 * storage the browser cleared (`opfsHasData`), which stops the torrent.
 */
const ensureSavePath = async (savePath: string | undefined) => {
  if (!savePath || isGrantedSavePath(savePath)) return
  let dir = await navigator.storage.getDirectory()
  for (const segment of savePath.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(segment, { create: true })
}

/**
 * Keeps a .torrent for a torrent added by magnet, so a move, a Download on another device and Save .torrent need no
 * peer. Never over one already kept, which may have trackers a rebuild cannot know.
 */
const keepTorrentFile = async (ih: string, resume: Uint8Array, magnet: string) => {
  if ((await get(torrentKey(ih)))?.byteLength) return
  const info = infoFromResume(resume)
  if (!info) return
  const bytes = buildTorrentFile(info, magnetExtras(magnet))
  // in one transaction, so a .torrent add's own file written since the read above stays
  await update<Uint8Array>(torrentKey(ih), (prev) => (prev?.byteLength ? prev : bytes))
}

/**
 * The magnets a page asks a person about, by hex infohash. A `reader` is a torrent that only fetches metadata: it is in
 * the session and in none of the maps above, so no list, state, save or budget has it.
 */
type Reading = { until: number, file?: Promise<Uint8Array | null>, reader?: number }
const reading = new Map<string, Reading>()
// longer than the page waits for one answer, as it asks again for as long as its question is open
const READ_LEASE_MS = 130_000

/** Before every add: the engine holds one torrent per hash, so it would get the reader, which asks for no piece. */
const dropReader = (live: Session, ih: string | null | undefined) => {
  const read = ih ? reading.get(hexInfoHash(ih)) : undefined
  if (read?.reader === undefined) return
  // deletes no files: a reader writes none, and the player may be copying the same film to its path
  live.removeTorrent(read.reader)
  delete read.reader
}

const fetchFile = async (live: Session, magnet: string, ih: string, read: Reading): Promise<Uint8Array | null> => {
  try {
    while (Date.now() < read.until) {
      const h = handleOf(ih) ?? read.reader
      if (h !== undefined) {
        const info = live.files(h) && await live.saveResumeData(h).then(infoFromResume, () => null)
        if (info) return buildTorrentFile(info, magnetExtras(magnetByHandle.get(h) || magnet))
      // a .torrent just added has no hash here yet, and may be this one
      } else if (handles.every((x) => infoHashByHandle.has(x))) {
        const added = addMagnet(live, magnet, cacheSavePathFor(ih))
        if (addFailed(added)) return null
        read.reader = added
        // out of the engine's queue too, which would hold it behind the downloads that run
        live.setFlags(added, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode | TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged)
      }
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error('nobody has sent its files yet')
  } finally {
    dropReader(live, ih)
    reading.delete(ih)
  }
}

/** The .torrent of a magnet, null for one the engine refuses. A torrent that runs is only looked at, never changed. */
const readMagnet = (live: Session, magnet: string, ih: string): Promise<Uint8Array | null> => {
  const read: Reading = reading.get(ih) ?? { until: 0 }
  read.until = Date.now() + READ_LEASE_MS
  reading.set(ih, read)
  return read.file ??= fetchFile(live, magnet, ih, read)
}

type ResumeResult = 'saved' | 'full' | 'failed'
// Firefox closes the IndexedDB connection after a QuotaExceededError abort, so the next write, before idb-keyval drops
// its handle in `onclose`, throws InvalidStateError
const isIdbFull = (err: unknown) => {
  const name = (err as { name?: string })?.name
  return name === 'QuotaExceededError' || name === 'InvalidStateError'
}
const withIdbRetry = async <T>(op: () => Promise<T>): Promise<T> => {
  try {
    return await op()
  } catch (err) {
    if ((err as { name?: string })?.name !== 'InvalidStateError') throw err
    await new Promise((resolve) => setTimeout(resolve, 50))
    return op()
  }
}
const isPrivateEntry = (h: number, entry?: Pick<Persisted, 'private'>, sess = session) =>
  entry?.private === true || sess?.isPrivate?.(h) === true

const clearResumeIfSafe = async (h: number): Promise<boolean> => {
  const ih = infoHashByHandle.get(h)
  if (!ih) return false
  try {
    if (!(await withIdbRetry(() => get(resumeKey(ih))))?.byteLength) return true
    // Keep the only metadata copy of a private torrent when no .torrent file is stored yet.
    const isPriv = session?.isPrivate?.(h) === true
      || isPrivateEntry(h, (await withIdbRetry(() => loadList())).find((e) => e.infoHash === ih))
    if (isPriv && !(await withIdbRetry(() => get(torrentKey(ih))))?.byteLength) return false
    await withIdbRetry(() => del(resumeKey(ih)))
    resumeSaved.delete(h)
    return true
  } catch {
    return false
  }
}
const finishFullDrop = async (h: number, before: number | undefined) => {
  if (before !== undefined) await settleAfterDelete(before)
  if ((await persistResume(h)) !== 'saved') await clearResumeIfSafe(h)
}

// saveResumeData gives up after 8 s, longer than the loops that call this, so a second must not stack on the first
const resumeInFlight = new Map<number, Promise<ResumeResult>>()
const persistResume = async (h: number): Promise<ResumeResult> => {
  const ih = infoHashByHandle.get(h)
  if (!ih || !session || resumeInFlight.has(h)) return 'failed'
  // a created torrent gets no blob: it holds every byte already, and a blob would only matter after its files moved
  if (isSourceSavePath(savePathByHandle.get(h))) return 'failed'
  // Nor a torrent mid-check: libtorrent writes only the pieces checked so far, and the restore trusts the blob without
  // hashing (`no_verify_files`), so the rest would download again. The blob from before the check stays.
  const st = session.status(h)
  // Nor one the engine has not reported on, which may not have started its check: a save asked with the add of a
  // .torrent whose files were on disk held none of its 16 pieces (libtorrent-wasm, node, 2026-11-15).
  if (!st || CHECKING_STATES.has(st.state)) return 'failed'
  // nor a held add, as a page closing before the park flushes it: nothing would clear its upload mode on the next load
  if (holdingUpload.has(h)) return 'failed'
  const from = savedFrom(st)
  const saving = (async (): Promise<ResumeResult> => {
    try {
      const blob = await session.saveResumeData(h)
      // given up meanwhile, and its blob would restore a have-set the disk cannot back
      if (!handles.includes(h)) return 'failed'
      await ensureSavePath(savePathByHandle.get(h))
      if (!handles.includes(h)) return 'failed'
      const written = writtenByPath.get(savePathByHandle.get(h) ?? '')
      await withIdbRetry(() => set(resumeKey(ih), blob))
      if (written) await withIdbRetry(() => set(writtenKey(ih), written))
      if (!handles.includes(h)) {
        await withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
        await withIdbRetry(() => del(writtenKey(ih))).catch(() => {})
        return 'failed'
      }
      resumeSaved.set(h, from)
      await keepTorrentFile(ih, blob, magnetByHandle.get(h) ?? '').catch(() => {})
      return 'saved'
    } catch (err) {
      if (!handles.includes(h)) return 'failed'
      if (isIdbFull(err)) {
        console.warn('[worker] saving resume data skipped: storage full', String(err))
        return 'full'
      }
      console.error('[worker] saving resume data failed', String(err))
      return 'failed'
    }
  })().finally(() => resumeInFlight.delete(h))
  resumeInFlight.set(h, saving)
  return saving
}
// for a change to be saved: a save under way was asked before it, and a second is refused while that one runs
const saveChanged = async (h: number) => { await resumeInFlight.get(h); await persistResume(h) }

const filePieceRange = (h: number, fileIndex: number) => {
  const files = session?.files(h)
  const file = files?.files[fileIndex]
  if (!files || !file || file.size <= 0) return null
  const p0 = Math.floor(file.offset / files.pieceLength)
  const p1 = Math.floor((file.offset + file.size - 1) / files.pieceLength)
  return { file, pieceLength: files.pieceLength, p0, p1 }
}

/**
 * `held` claims the torrent without wanting its bytes: an open download page, whose torrent must not be evicted.
 * `bulk` is a save or a zip, which wants throughput and gets no piece deadlines: with them libtorrent asks several
 * peers for one block and discards the losers, 879 MB of a 1446 MB torrent against 8 MB without (2026-09-02).
 * `prepare` marks the file a page expects to play next: only its head and last `READ_SIZE` are wanted. On a torrent of
 * its own it starts at once, under `prepareCap` while players still download; in a playing one it waits for them.
 * `needs` names the files a save has yet to read, in its order, so those it has written may give up their room. A bulk
 * claim without it keeps the whole torrent.
 * `index` is where a player's read of the index at the end of its file starts, until its playhead moves.
 */
type Viewer = { fileIndex: number, fromOffset: number, index?: number, held?: boolean, bulk?: boolean, prepare?: boolean, needs?: number[] }
const viewers = new Map<number, Map<string, Viewer>>()
let preparing = false
const playerHeld = (h: number, v: Viewer): boolean => {
  const w = windows.get(h)
  if (w && w.fileIndex === v.fileIndex) return allHeld(h, w.ahead)
  return hasBytes(h, v.fileIndex, v.fromOffset, Infinity)
}
const playersHeld = () => [...viewers].every(([h, watching]) => [...watching.values()]
  .every((v) => v.held || v.bulk || v.prepare || playerHeld(h, v)))
const preparedHandles = () => [...viewers].filter(([, watching]) => [...watching.values()].some((v) => v.prepare)).map(([h]) => h)
const separatePrepare = (h: number) => {
  const watching = viewers.get(h)
  if (!watching?.size) return false
  let hasPrepare = false
  for (const v of watching.values()) {
    if (v.prepare) hasPrepare = true
    else if (!v.held) return false
  }
  return hasPrepare
}
const syncPrepareLimits = () => {
  if (!session) return
  const desired = new Map<number, number>()
  if (!preparing) {
    for (const h of preparedHandles()) {
      if (separatePrepare(h)) desired.set(h, PREPARE_BYTES_PER_SECOND)
    }
  }
  for (const h of new Set([...prepareCap.keys(), ...desired.keys()])) {
    const next = desired.get(h)
    if (prepareCap.get(h) === next) continue
    if (next === undefined) prepareCap.delete(h)
    else prepareCap.set(h, next)
    if (handles.includes(h)) session.setDownloadLimit(h, downloadLimitOf(h) ?? 0)
  }
}
const resolveAutoViewers = (h: number, files: TorrentFiles) => {
  const watching = viewers.get(h)
  if (!watching) return
  let picked: number | undefined
  for (const v of watching.values()) {
    if (v.fileIndex >= 0) continue
    picked ??= pickVideoFile(files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
    v.fileIndex = picked
  }
}
// torrents owed a budget pass with the layout known: one a first viewer claims, so the cache goes before the tail write
// planned beside the head, and one a new player joins while files it left could give room
const newlyWatched = new Set<number>()
// watched before the layout was known, so planned again from the pump
const pendingViewing = new Set<number>()

// over each watched cache file bigger than its room (`window-plan.ts`); absent, the whole file is wanted
type Windowed = WindowPlan & { fileIndex: number, file: FileGeometry, chunkBytes: number }
const windows = new Map<number, Windowed>()
const roomByHandle = new Map<number, number>()
const tooBig = new Set<number>()
// torrents whose unwatched files the last pass gave up, for a watched file short of room
const giving = new Set<number>()
const trickling = new Set<number>()
/**
 * The usage a pass read after the browser first refused a temporary film's write: the real ceiling for this session. No
 * stated figure is one before that: Brave states a fixed 2 GiB and refuses nothing past it, and Chrome with
 * StaticStorageQuota a headroom that never moves (2026-12-05). Never taken under the usage, as writes can still land.
 */
let refusedCeiling: number | undefined
const bounded = () => refusedCeiling !== undefined
// whether kept downloads are held short of the reserve: from the start on Firefox, whose stated quota is a real limit
const keptBounded = () => bounded() || isFirefox()
// the last estimate, and the cache's own count when it was read, for the room left between passes
let lastMeasured: { space: Space, footprint: number } | null = null

/**
 * The pieces something reads now, every viewer's head and every waiting read. A window plans around one reader, and
 * these keep the others from losing their chunks and requests.
 */
const pinnedOf = (h: number, fileIndex: number, file: FileGeometry): Range[] => [
  ...activeViewers(h).filter((v) => v.fileIndex === fileIndex)
    .map((v) => piecesOf(file, v.fromOffset, v.fromOffset + windowBytes(file.pieceLength))),
  ...[...readsByHandle.get(h)?.values() ?? []].filter((r) => r.fileIndex === fileIndex && (!r.viewer || viewers.get(h)?.has(r.viewer)))
    .map((r) => piecesOf(file, r.offset, r.offset + r.len)),
]

const windowFor = (h: number, files: TorrentFiles, active: Viewer[]): Windowed | null => {
  const room = roomByHandle.get(h)
  const [first] = active
  if (room === undefined || !first || !bounded() || !ephemeralHandles.has(h)) return null
  // one window per torrent, so players on two of its files get the whole-file plan
  if (active.some((v) => v.fileIndex !== first.fileIndex)) return null
  const entry = files.files[first.fileIndex]
  const savePath = savePathByHandle.get(h)
  if (!entry || savePath === undefined) return null
  const file = { offset: entry.offset, size: entry.size, pieceLength: files.pieceLength }
  const chunkBytes = cache.chunkBytesOf(savePath)
  const held = cache.chunksOf(savePath, first.fileIndex)
  const plan = planWindow({ file, chunkBytes, room, reader: first.fromOffset, held, pinned: pinnedOf(h, first.fileIndex, file) })
  return plan && { ...plan, fileIndex: first.fileIndex, file, chunkBytes }
}

// what the engine is told: a window that keeps other chunks downloads the same pieces
const samePlan = (a: Windowed, b: Windowed) =>
  a.fileIndex === b.fileIndex && JSON.stringify(a.want) === JSON.stringify(b.want)

const allHeld = (h: number, range: Range) => {
  const bf = session?.bitfield(h)
  if (!bf) return false
  for (let p = range.start; p < range.end; p++) if (!hasPiece(bf, p)) return false
  return true
}

// above the margin, which a window's room leaves out
const roomLeft = () => lastMeasured
  ? lastMeasured.space.limitBytes - lastMeasured.space.usedBytes - (cache.footprint() - lastMeasured.footprint) - MARGIN_BYTES
  : Infinity

/**
 * Cache torrents the player is handing to Ripple's own tab: how many handovers run, as two tabs can take one at once,
 * and until when. Meanwhile the window gives back no chunk it offered. A lease each chunk read renews, so that a page
 * gone mid-copy lets it lapse.
 */
const EXPORT_LEASE_MS = 30_000
const exporting = new Map<number, { running: number, until: number }>()
const exported = (h: number) => (exporting.get(h)?.until ?? 0) > Date.now()

// never while a read waits: its piece would come at the trickle's rate, and the stall rescue takes the requests back
// every attempt, so it would never arrive
const trickle = (h: number) => {
  const w = windows.get(h)
  const on = !!w && !waitedOn(h) && shouldTrickle(allHeld(h, w.ahead), roomLeft(), w.chunkBytes)
  if (on === trickling.has(h)) return
  if (on) trickling.add(h); else trickling.delete(h)
  session?.setDownloadLimit(h, downloadLimitOf(h) ?? 0)
}

/**
 * Forgets the slack again before it is all held: a torrent with no wanted piece missing drops its seeds, and a seek
 * then waits for peers (28 to 34 s, 2026-10-19). At half, as at 14 MB/s the last pieces of a 64 MiB slack came in
 * between two passes. Not on a torrent that holds every piece (state 5): a seek there waits on no peer, and since
 * libtorrent-wasm 0.3.36 a seed forgets pieces too and would fetch them again.
 */
const keepSlackMissing = (h: number) => {
  const w = windows.get(h)
  const bf = session?.bitfield(h)
  if (!w || !bf || w.slack.end <= w.slack.start || exported(h) || session?.status(h)?.state === 5) return
  const held: number[] = []
  for (let p = w.slack.start; p < w.slack.end; p++) if (hasPiece(bf, p)) held.push(p)
  if (held.length * 2 >= w.slack.end - w.slack.start) session?.forgetPieces(h, held)
}

const claimsOn = (h: number) => [...viewers.get(h)?.values() ?? []]

const claimedFiles = (h: number) => new Set(claimsOn(h).flatMap((v) => [v.fileIndex, ...v.needs ?? []]))

// a cache torrent only the claimed files are written of: a held claim, a bulk one that names no files, or a stored plan
// no save is at, is a download page still wanting the others
const onlyViewed = (h: number) => isCacheSavePath(savePathByHandle.get(h)) && ephemeralHandles.has(h)
  && claimsOn(h).every((v) => !v.held && (!v.bulk || v.needs))
  && (claimsOn(h).some((v) => v.needs) || planIsDefault(planByHandle.get(h) ?? {}))

/**
 * The chunks of a watched cache torrent's files that no claim is on, as an episode left for the next one. A chunk with
 * a piece that reaches into a claimed file or a read in flight stays.
 */
const leftBehind = (h: number) => {
  const files = session?.files(h)
  const savePath = savePathByHandle.get(h)
  if (!files || savePath === undefined || !onlyViewed(h) || !claimsOn(h).some((v) => !v.prepare) || !bounded() || exported(h)) return []
  const claimed = claimedFiles(h)
  const chunkBytes = cache.chunkBytesOf(savePath)
  const geometry = ({ offset, size }: { offset: number, size: number }) => ({ offset, size, pieceLength: files.pieceLength })
  const guarded = files.files.flatMap((f, i) => (claimed.has(i) ? [piecesOf(geometry(f), 0, f.size)] : pinnedOf(h, i, geometry(f))))
  return files.files.flatMap((f, i) => (f.pad || claimed.has(i) ? [] : cache.chunksOf(savePath, i)
    .map((chunk) => ({ chunk, fileIndex: i, pieces: piecesOfChunk(geometry(f), chunkBytes, chunk) }))
    .filter(({ pieces }) => !guarded.some((g) => g.start < pieces.end && pieces.start < g.end))))
}

const DROP_RETRY_MS = 1_000
const dropsRunning = new Set<number>()
const dropsAgain = new Set<number>()
/**
 * Gives back the chunks its window no longer keeps, in this order, because a restore trusts the resume blob without
 * checking the files: the engine forgets each chunk's pieces (one with a piece in flight waits for the next pass), the
 * blob is saved without them, and then, in one synchronous step per chunk, they are forgotten again and the chunk is
 * deleted if none came back. Only the engine's answer says so, as the bitfield here lags it.
 */
const dropOutside = async (h: number) => {
  if (dropsRunning.has(h)) { dropsAgain.add(h); return }
  dropsRunning.add(h)
  let retry = false
  try {
    if (exported(h)) { retry = true; return }
    const savePath = savePathByHandle.get(h)
    const doomed = () => {
      const w = windows.get(h)
      const left = giving.has(h) ? leftBehind(h) : []
      if (!w || savePath === undefined) return left
      // what is being read now, as of now rather than as of the plan
      const keep = new Set([...w.keep, ...chunksReached(w.file, w.chunkBytes, pinnedOf(h, w.fileIndex, w.file))])
      return [...cache.chunksOf(savePath, w.fileIndex).filter((chunk) => !keep.has(chunk))
        .map((chunk) => ({ chunk, fileIndex: w.fileIndex, pieces: piecesOfChunk(w.file, w.chunkBytes, chunk) })), ...left]
    }
    const forget = ({ start, end }: Range) => session?.forgetPieces(h, Array.from({ length: end - start }, (_, i) => start + i)) ?? null
    const ready = doomed().filter(({ pieces }) => {
      const reply = forget(pieces)
      // a piece still downloading keeps its chunk, so its requests are taken back for the retry:
      // under the trickle they would otherwise hold the room for minutes
      if (reply?.busy) {
        for (let p = pieces.start; p < pieces.end; p++) session?.cancelPieceRequests(h, p)
        retry = true
      }
      return reply?.busy === 0
    })
    if (!ready.length || savePath === undefined) return
    const saved = await persistResume(h)
    if (saved === 'failed') { retry = true; return }
    if (saved === 'full' && !(await clearResumeIfSafe(h))) { retry = true; return }
    // a pass that read the usage before the left files' chunks went, and listed them after, would find no spare room
    while (budgetPassRunning && giving.has(h)) await new Promise((resolve) => setTimeout(resolve, RECLAIM_POLL_MS))
    const before = saved === 'full' ? (await measureSpace())?.usedBytes : undefined
    const still = new Set(doomed().map(({ fileIndex, chunk }) => `${fileIndex}:${chunk}`))
    const removals: Promise<void>[] = []
    for (const { chunk, fileIndex, pieces } of ready) {
      if (!still.has(`${fileIndex}:${chunk}`)) continue
      const again = forget(pieces)
      if (!again || again.forgotten || again.busy) continue
      removals.push(cache.drop(savePath, fileIndex, chunk))
    }
    await Promise.all(removals)
    if (removals.length) {
      if (saved === 'full') await finishFullDrop(h, before)
      recovery.retry(h, Date.now())
    }
  } catch (err) {
    console.error('[worker] dropping chunks failed', String(err))
  } finally {
    dropsRunning.delete(h)
    if (dropsAgain.delete(h)) void dropOutside(h)
    else if (retry && (windows.has(h) || giving.has(h))) setTimeout(() => void dropOutside(h), DROP_RETRY_MS)
  }
}

/**
 * Each file left out whose last piece a chosen file shares keeps its tail in a parts file (`cutFile`), so the writes of
 * that piece are not charged the file's whole extent. Only in a torrent's own directory in browser storage.
 */
const splitTails = (h: number) => {
  const files = session?.files(h)
  const wanted = planByHandle.get(h)?.wanted
  // each `/dl/<infoHash>` is a torrent's own, and a .torrent add writes the plan before the engine reports its hash
  if (!files || !wanted || !savePathByHandle.get(h)?.startsWith(SHARED_ROOT + '/') || !storage?.cutFile) return
  for (const [i, file] of files.files.entries()) {
    if (file.pad || wanted.includes(i)) continue
    const own = ownPieces(files.files, files.pieceLength, i, wanted)
    const tail = own && tailOf(file, files.pieceLength, own)
    if (tail) void storage.cutFile(files.storageIndex, i, tail, tail).catch((err) => console.error('[worker] moving a tail failed', String(err)))
  }
}

// the files the person deleted whose bytes are still to go, by torrent: in memory, so a reload drops them
const deleting = new Map<number, Set<number>>()
const deletesRunning = new Set<number>()
const deletesAgain = new Set<number>()
/**
 * Deletes the bytes of each file in `deleting` that no chosen or watched file shares, in `dropOutside`'s order. A file
 * a player or a read is on, a torrent handed to a tab, a piece in flight or a check waits for the next pass.
 */
const deleteOwn = async (h: number) => {
  if (deletesRunning.has(h)) { deletesAgain.add(h); return }
  const pending = deleting.get(h)
  if (!pending?.size) return
  deletesRunning.add(h)
  let retry = false
  try {
    const files = session?.files(h)
    const savePath = savePathByHandle.get(h)
    if (!session || !files || savePath === undefined) { retry = true; return }
    const wanted = planByHandle.get(h)?.wanted ?? files.files.map((_, i) => i)
    const watched = activeViewers(h).map((v) => v.fileIndex)
    const reading = [...readsByHandle.get(h)?.values() ?? []].map((r) => r.fileIndex)
    for (const i of [...pending]) {
      const file = files.files[i]
      const own = ownPieces(files.files, files.pieceLength, i, [...wanted, ...watched])
      if (!file || !own || wanted.includes(i)) { pending.delete(i); continue }
      if (watched.includes(i) || reading.includes(i) || exported(h)) { retry = true; continue }
      const pieces = Array.from({ length: own.end - own.start }, (_, k) => own.start + k)
      const reply = session.forgetPieces(h, pieces)
      if (reply?.busy) for (const p of pieces) session.cancelPieceRequests(h, p)
      const saved = !reply || reply.busy ? 'failed' : await persistResume(h)
      if (saved === 'failed') { retry = true; continue }
      if (saved === 'full' && !(await clearResumeIfSafe(h))) { retry = true; continue }
      const before = saved === 'full' ? (await measureSpace())?.usedBytes : undefined
      if (!pending.has(i)) continue
      const again = session.forgetPieces(h, pieces)
      if (!again || again.forgotten || again.busy) { retry = true; continue }
      const head = Math.max(0, own.start * files.pieceLength - file.offset)
      const tail = tailOf(file, files.pieceLength, own)
      // a cut that fails leaves the bytes where they are, unclaimed, and the file is not tried again
      pending.delete(i)
      const chunkBytes = cache.chunkBytesOf(savePath)
      const cut = isCacheSavePath(savePath)
        ? Promise.all(cache.chunksOf(savePath, i)
          .filter((k) => k * chunkBytes >= head && Math.min((k + 1) * chunkBytes, file.size) <= (tail ?? file.size))
          .map((k) => cache.drop(savePath, i, k)))
        : storage?.cutFile?.(files.storageIndex, i, head, tail)
      await cut?.catch((err) => console.error('[worker] deleting a file failed', String(err)))
      if (saved === 'full') await finishFullDrop(h, before)
      recovery.retry(h, Date.now())
    }
  } catch (err) {
    console.error('[worker] deleting a file failed', String(err))
  } finally {
    deletesRunning.delete(h)
    if (deletesAgain.delete(h)) void deleteOwn(h)
    else if (retry) setTimeout(() => void deleteOwn(h), DROP_RETRY_MS)
  }
}

/** Writes the ordinary map too: a plan back to every file has to undo the skips of the one before it. */
const applyPiecePlan = (h: number) => {
  const plan = planByHandle.get(h)
  if (!session || !plan) return
  const files = session.files(h)
  if (!files) return
  session.prioritizePieces(h, piecePlan({
    files: files.files,
    pieceLength: files.pieceLength,
    numPieces: Math.ceil(files.totalSize / files.pieceLength),
    wanted: plan.wanted,
    firstLast: plan.firstLast,
  }))
  splitTails(h)
}

/** Stored as well as applied, as the engine's copy does not survive a restore. A file wanted again is not deleted. */
const setPlan = async (h: number, plan: { wanted?: number[], firstLast?: boolean }) => {
  planByHandle.set(h, plan)
  for (const i of deleting.get(h) ?? []) if (!plan.wanted || plan.wanted.includes(i)) deleting.get(h)?.delete(i)
  // a watched torrent's window owns its priorities, and applyViewing writes the plan once nobody reads
  if (!activeViewers(h).length) applyPiecePlan(h)
  else splitTails(h)
  const ih = infoHashByHandle.get(h)
  if (ih) await patchList(ih, { wantedFiles: plan.wanted, firstLast: plan.firstLast })
}

/** For a temporary torrent the person adds themselves, without saying which files: see {@link keptChoice}. */
const wantAll = (h: number) => setPlan(h, { firstLast: planByHandle.get(h)?.firstLast })

/** The claims asking for bytes, which priorities and pauses follow. Whether anybody has it open is `viewers`. */
const activeViewers = (h: number): Viewer[] => {
  const watching = viewers.get(h)
  if (!watching) return []
  const allowPrepare = preparing || separatePrepare(h)
  return [...watching.values()].filter((v) => !v.held && (!v.prepare || allowPrepare))
}

const headFirst = new Set<number>()

/**
 * The pieces a first watch's first read covers, until they are all in, and null for any other plan. The band is exactly
 * those: libtorrent picks top-priority pieces in shuffled order, and the band's last piece came in before the first
 * read's own in nearly every first watch (swarm rig, 2026-11-17).
 */
const firstReadOf = (h: number, files: TorrentFiles, active: Viewer[]): Range | null => {
  const [only] = active
  const file = only && files.files[only.fileIndex]
  const read = only && file?.size && !only.bulk && !only.prepare && headFirst.has(h)
    ? piecesOf({ ...file, pieceLength: files.pieceLength }, only.fromOffset, only.fromOffset + READ_SIZE)
    : null
  if (!read || allHeld(h, read)) { headFirst.delete(h); return null }
  return read
}

const planPastFirstRead = () => {
  for (const h of [...headFirst]) {
    const files = session?.files(h)
    if (files && !firstReadOf(h, files, activeViewers(h))) applyViewing(h)
  }
}

const canAutoParkEphemeral = (h: number) =>
  ephemeralHandles.has(h) && savePathByHandle.get(h) !== DEMO_SAVE_PATH && !isUserPaused(h) && !isUserStarted(h) && !isForced(h)

const parkCache = (h: number) => {
  setCtrlFlag(h, 'watchedPastQueue', false)
  setStopReason(h, 'cache-idle')
  wantPause(h)
  session?.pauseTorrent(h)
  releaseHold(h)
  void persistResume(h)
}

const viewerWantedRanges = (files: TorrentFiles, v: Viewer): Range[] => {
  const file = files.files[v.fileIndex]
  if (!file || file.size <= 0) return []
  const numPieces = Math.ceil(files.totalSize / files.pieceLength)
  const p0 = Math.floor(file.offset / files.pieceLength)
  const p1 = Math.min(numPieces - 1, Math.floor((file.offset + file.size - 1) / files.pieceLength))
  if (p1 < p0) return []
  if (!v.prepare) return [{ start: p0, end: p1 + 1 }]
  const wp = windowPiecesFor(files.pieceLength)
  const offsets = [v.fromOffset, Math.max(0, file.size - READ_SIZE)]
  return offsets.map((offset) => {
    const at = Math.min(Math.max(offset, 0), Math.max(0, file.size - 1))
    const head = Math.min(Math.max(Math.floor((file.offset + at) / files.pieceLength), p0), p1)
    return { start: head, end: Math.min(p1 + 1, head + wp) }
  })
}

const activeWantedHeld = (h: number, files: TorrentFiles, active: Viewer[]) =>
  active.every((v) => viewerWantedRanges(files, v).every((r) => allHeld(h, r)))

const hasStreamWindow = (h: number, files: TorrentFiles | null, active: Viewer[]): boolean =>
  windows.has(h) || (!!files && !!windowFor(h, files, active.filter((v) => !v.prepare)))

const policyWantsStop = (h: number): boolean => {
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

const resumeFromPolicy = (h: number) => {
  wantStart(h)
  run(h)
  recovery.hold(h, Date.now())
  const ih = infoHashByHandle.get(h)
  if (ih) void patchList(ih, { seedStopped: false }).catch(() => {})
}

const applySeedingPolicy = () => {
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

// how far before its end a Matroska file's index is looked for
const MATROSKA_TAIL_BYTES = 1024 * 1024

const applyViewing = (h: number) => {
  if (!session) return
  // a handle the engine no longer has: left in pendingViewing it would be retried on every pump for good
  if (!handles.includes(h)) { viewers.delete(h); pendingViewing.delete(h); return }
  const active = activeViewers(h)
  if (!active.length) {
    headFirst.delete(h)
    // before the park below, which would otherwise be undone: the queue starts a paused torrent it manages
    if (setCtrlFlag(h, 'watchedPastQueue', false) && !isForced(h) && !isStoppedOnPurpose(h)) {
      session.setFlags(h, TORRENT_FLAG.autoManaged, TORRENT_FLAG.autoManaged)
    }
    // `prioritizePieces` needs the layout, and a paused torrent connects to nobody, so it would never get one
    if (!session.files(h)) { pendingViewing.add(h); return }
    pendingViewing.delete(h)
    windows.delete(h)
    trickle(h)
    session.clearStreamWindow(h)
    // that ends by turning sequential order off, the person's own included
    const switches = switchesByHandle.get(h)
    if (switches) session.setFlags(h, switches & TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
    if (!planIsDefault(planByHandle.get(h) ?? {})) applyPiecePlan(h)
    if (canAutoParkEphemeral(h) && !isCacheIdle(h)) {
      const st = session.status(h)
      // a park now would stop the check where it is
      if (!st || CHECKING_STATES.has(st.state)) { pendingViewing.add(h); return }
      if (clearStopReason(h, 'seed-policy')) {
        const ih = infoHashByHandle.get(h)
        if (ih) void patchList(ih, { seedStopped: false }).catch(() => {})
      }
      parkCache(h)
    } else releaseHold(h)
    return
  }
  const files = session.files(h)
  if (files) resolveAutoViewers(h, files)
  if (files && (isSeedStopped(h) || (
    isCacheIdle(h)
    && !isForced(h)
    && !hasSeedBypass(h)
    && !waitedOnMissing(h)
    && !(ephemeralHandles.has(h) && hasStreamWindow(h, files, active))
    && policyWantsStop(h)
  ))) {
    if (activeWantedHeld(h, files, active)) {
      if (stopReasonOf(h) === 'cache-idle') {
        setStopReason(h, 'seed-policy')
        const ih = infoHashByHandle.get(h)
        if (ih) void patchList(ih, { seedStopped: true }).catch(() => {})
      }
      pendingViewing.delete(h)
      headFirst.delete(h)
      return
    }
    if (clearStopReason(h, 'seed-policy')) resumeFromPolicy(h)
  }
  wake(h)
  if (!isUserPaused(h) && !isSeedStopped(h) && setCtrlFlag(h, 'watchedPastQueue', true)) run(h)
  // Watched, so nothing is held back, and before the layout: in upload mode libtorrent drops every seed the moment the
  // metadata lands (`upload_upload_connection`), and with the VPN off the one WebRTC peer comes back too late.
  releaseHold(h)
  if (!files) { pendingViewing.add(h); return }
  if (newlyWatched.delete(h)) void runStorageBudget()
  const first = firstReadOf(h, files, active)
  const claims = active.flatMap(({ fileIndex, fromOffset, index, bulk, prepare }) => {
    const head = { fileIndex, offset: fromOffset }
    const file = files.files[fileIndex]
    if (prepare) return file?.size ? [head, { fileIndex, offset: Math.max(0, file.size - READ_SIZE) }] : []
    if (bulk || !file?.size) return [head]
    const tail = { fileIndex, offset: file.size - 1 }
    if (index !== undefined) return [head, { fileIndex, offset: index }, tail]
    // Matroska can read across the last piece boundary before the first frame. The last piece is claimed too, as a
    // claim's later pieces get staggered deadlines.
    const offset = file.size - MATROSKA_TAIL_BYTES
    if (fromOffset === 0 && offset > 0 && files.pieceLength <= MATROSKA_TAIL_BYTES && /\.(mkv|webm)$/i.test(file.path)) {
      const { start, end } = piecesOf({ ...file, pieceLength: files.pieceLength }, offset, file.size)
      if (end - start > 1) return [head, tail, { fileIndex, offset }]
    }
    return [head, tail]
  })
  const players = active.filter((viewer) => !viewer.prepare)
  // The unwatched files are skipped because libtorrent's sequential cursor sits at the first piece the torrent lacks,
  // so capacity past the window would go to its first file. The band is picked in shuffled order, so it is sized from
  // the piece length to barely more than one demuxer read. Deadlines only when a player waits on one: see `bulk` on
  // `Viewer`.
  const timed = players.some((viewer) => !viewer.bulk)
  const window = windowFor(h, files, players)
  if (window) windows.set(h, window); else windows.delete(h)
  // a prepared file outside every other claim's pieces keeps only its two bands
  const keep = window?.want ?? (players.length < active.length
    ? players.map(({ fileIndex }) => files.files[fileIndex])
      .flatMap((file) => file?.size ? [piecesOf({ ...file, pieceLength: files.pieceLength }, 0, file.size)] : [])
    : undefined)
  const planned = session.setStreamWindow(h, claims, {
    unclaimedPriority: PRIORITY.skip,
    windowPieces: first ? first.end - first.start : windowPiecesFor(files.pieceLength),
    deadlineStepMs: deadlineStepMsFor(files.pieceLength, session.status(h)?.downloadRate || 3_000_000),
    deadlines: timed,
    ...(keep ? { keep } : {}),
  })
  if (planned) pendingViewing.delete(h)
  else pendingViewing.add(h)
  // at once rather than on the next pass: a seek forward of gigabytes fills the margin in seconds
  if (window) void dropOutside(h)
  keepSlackMissing(h)
  trickle(h)
}

const replan = (h: number) => {
  const files = session?.files(h)
  const players = activeViewers(h).filter((viewer) => !viewer.prepare)
  if (!files || !players.length) return
  const next = windowFor(h, files, players)
  const was = windows.get(h)
  if (next && was && samePlan(next, was)) { windows.set(h, next); void dropOutside(h); return }
  // applyViewing drops for a window it plans
  if (next || was) applyViewing(h)
  if (!next && giving.has(h)) void dropOutside(h)
}

const watch = (viewer: string, h: number, fileIndex: number, fromOffset: number, held = false, bulk?: boolean, prepare = false, needs?: number[]) => {
  // A read does not wait on the command queue, so one can arrive after its torrent was evicted. The engine reuses a
  // handle number for the same infohash, so an entry made here would attach to the next add.
  if (!handles.includes(h)) return
  const files = session?.files(h)
  const resolvedIndex = fileIndex < 0 && files
    ? pickVideoFile(files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
    : fileIndex
  let watching = viewers.get(h)
  const first = !watching?.size
  if (!watching) viewers.set(h, watching = new Map())
  // carried forward, as a re-anchor passes no flag: a save that forgot it was bulk would get its deadlines back
  const was = watching.get(viewer)
  const kind = bulk ?? was?.bulk
  // its reads moving on to a file say that the ones before it are done
  const toRead = needs ?? was?.needs?.slice(Math.max(0, was.needs.indexOf(resolvedIndex)))
  watching.set(viewer, {
    fileIndex: resolvedIndex,
    fromOffset,
    ...(held ? { held } : {}),
    ...(kind ? { bulk: kind } : {}),
    ...(prepare ? { prepare } : {}),
    ...(toRead ? { needs: toRead } : {}),
  })
  if (first) { touchUsed(h); newlyWatched.add(h); headFirst.add(h) }
  else if (was?.fromOffset !== fromOffset) headFirst.delete(h)
  if (!first && !was && !prepare && leftBehind(h).length) newlyWatched.add(h)
  // read now rather than at the next pump, which may be half a second away and from before this player
  if (prepare || preparedHandles().length) preparing = playersHeld()
  applyViewing(h)
  syncPrepareLimits()
}

const unwatch = (matches: (viewer: string) => boolean) => {
  let released = false
  for (const [h, watching] of [...viewers]) {
    let changed = false
    for (const viewer of [...watching.keys()]) if (matches(viewer)) { watching.delete(viewer); changed = true }
    if (!watching.size) { viewers.delete(h); if (changed) { touchUsed(h); released = true } }
    if (changed) applyViewing(h)
  }
  const prepared = preparedHandles()
  if (prepared.length && playersHeld() !== preparing) {
    preparing = !preparing
    for (const h of prepared) if (!separatePrepare(h)) applyViewing(h)
  } else if (!prepared.length) {
    preparing = false
  }
  syncPrepareLimits()
  if (released && storageFull) void runStorageBudget()
}

const hasBytes = (h: number, fileIndex: number, offset: number, len: number) => {
  const files = session?.files(h)
  const file = files?.files[fileIndex]
  const bf = session?.bitfield(h)
  if (!files || !file || !bf) return false
  const p0 = Math.floor((file.offset + offset) / files.pieceLength)
  const p1 = Math.floor((file.offset + Math.min(offset + len, file.size) - 1) / files.pieceLength)
  for (let p = p0; p <= p1; p++) if (!hasPiece(bf, p)) return false
  return true
}

/**
 * How much of a `partial` read to answer: the run of downloaded pieces from `offset`, or the rest of the first piece
 * while it is missing. A demuxer asks again for the rest, so it starts on the first piece in: a seek took 4.4 s instead
 * of 6.6 s in Chrome and 5.3 s instead of 6.9 s in Firefox (4 seeders at 250 kB/s, medians, n=18, 2026-11-17).
 */
const partialLen = (h: number, fileIndex: number, offset: number, len: number) => {
  const files = session?.files(h)
  const file = files?.files[fileIndex]
  if (!files || !file || offset >= file.size) return len
  const bf = session?.bitfield(h)
  const have = (p: number) => !!bf && hasPiece(bf, p)
  const end = Math.min(offset + len, file.size)
  const pieceEnd = (p: number) => Math.min(end, (p + 1) * files.pieceLength - file.offset)
  let p = Math.floor((file.offset + offset) / files.pieceLength)
  let to = pieceEnd(p)
  if (have(p)) while (to < end && have(p + 1)) to = pieceEnd(++p)
  return to - offset
}

const missingPieces = (h: number, fileIndex: number, offset: number, len: number): number[] => {
  const files = session?.files(h)
  const file = files?.files[fileIndex]
  const bf = session?.bitfield(h)
  if (!files || !file || !bf) return []
  const p0 = Math.floor((file.offset + offset) / files.pieceLength)
  const p1 = Math.floor((file.offset + Math.min(offset + len, file.size) - 1) / files.pieceLength)
  const out: number[] = []
  for (let p = p0; p <= p1; p++) if (!hasPiece(bf, p)) out.push(p)
  return out
}

/**
 * What a prepared file is charged on disk once its two bands land. OPFS charges a file from its start, so the tail
 * costs its chunk from that chunk's start, and the whole file when it is one file on disk (no `chunkBytes`).
 */
const bandsCharge = (size: number, pieceLength: number, chunkBytes?: number) => {
  const tailFrom = Math.max(0, size - READ_SIZE - pieceLength)
  const tailChunk = chunkBytes ? Math.floor(tailFrom / chunkBytes) * chunkBytes : 0
  return Math.min(size, windowBytes(pieceLength) + size - tailChunk)
}

/**
 * What the watched files still have to grow by, and the room each watched cache file may take.
 *
 * Each file owes its size less its size on disk, not its missing pieces, as OPFS charges the extent. A windowed file
 * owes only what its room still has free, and one only prepared what its bands are charged ({@link bandsCharge}).
 * `rooms` count the cold cache the pass may give up: left out, a cache holding the room leaves less than a window
 * needs, the film owes its whole size, and it never starts.
 * `laterBytes`, `tooBig` and the refusals are judged as if the cache still in its grace had gone too.
 * `refusedBytes` is owed by the file each torrent last had a write refused to, which is not always a watched one, and
 * `keptRefusedBytes` is the part of it owed by kept downloads.
 * `left` is what giving up the files no viewer is on ({@link leftBehind}) returns, by torrent, and only when a watched
 * file does not fit without it. The rooms count it, and `pendingBytes` does not owe it.
 */
type Owed = { pendingBytes: number, laterBytes: number, refusedBytes: number, keptRefusedBytes: number, rooms: Map<number, number>, tooBig: ReadonlySet<number>, left: Map<number, number> }
const owedByViewers = async (space: Space, cold: { evictable: EvictionCandidate[], graced: EvictionCandidate[] } = { evictable: [], graced: [] }): Promise<Owed> => {
  const owes = (f: { size: number, held: number }) => Math.max(0, f.size - f.held)
  const watched: { h: number, size: number, held: number, cache: boolean, chunkBytes: number }[] = []
  const refused: { h: number, size: number, held: number }[] = []
  const left = new Map<number, number>()
  for (const [h, watching] of [...viewers]) {
    const live = storage
    const files = session?.files(h)
    const savePath = savePathByHandle.get(h)
    if (!live || !files || !watching.size || savePath === undefined || isGrantedSavePath(savePath)) continue
    resolveAutoViewers(h, files)
    const played = new Set([...watching.values()].filter((v) => !v.prepare).map((v) => v.fileIndex))
    const chunkBytes = cache.chunkBytesOf(savePath)
    const measure = async (fileIndex: number) => {
      const size = files.files[fileIndex]?.size ?? 0
      const bandsOnly = !played.has(fileIndex) && [...watching.values()].some((v) => v.prepare && v.fileIndex === fileIndex)
      return {
        h,
        size: bandsOnly ? bandsCharge(size, files.pieceLength, isCacheSavePath(savePath) ? chunkBytes : undefined) : size,
        held: (await live.usageOfStorage(files.storageIndex, fileIndex)) ?? 0,
      }
    }
    const player = activeViewers(h).find((v) => !v.prepare)
    const windowable = bounded() && ephemeralHandles.has(h) && isCacheSavePath(savePath)
    for (const fileIndex of new Set([...watching.values()].map((v) => v.fileIndex))) {
      watched.push({ ...await measure(fileIndex), cache: windowable && fileIndex === player?.fileIndex, chunkBytes })
    }
    const refusal = live.refusedFile(files.storageIndex)
    // the record outlives the claim, and a file left behind owes nothing for a write nothing makes
    if (refusal !== undefined && !(onlyViewed(h) && !claimedFiles(h).has(refusal))) refused.push(await measure(refusal))
    const gone = leftBehind(h)
    let spare = 0
    // a chunk that stays is counted whole, so this is never more than the drop gives back
    for (const i of new Set(gone.map((c) => c.fileIndex))) {
      const stays = cache.chunksOf(savePath, i).length - gone.filter((c) => c.fileIndex === i).length
      spare += Math.max(0, ((await live.usageOfStorage(files.storageIndex, i)) ?? 0) - stays * chunkBytes)
    }
    if (spare > 0) left.set(h, spare)
  }
  const owedBy = (list: { size: number, held: number }[]) => list.reduce((sum, f) => sum + owes(f), 0)
  const others = watched.filter((f) => !f.cache)
  // a kept download grows no further than `admit` lets it, so it owes no more than the room past the reserve
  const keptOwe = owedBy(others.filter((f) => !ephemeralHandles.has(f.h)))
  const keptCap = Math.max(0, keptRoom({ ...space, candidates: [...cold.evictable, ...cold.graced] }, keptBounded()))
  const othersOwe = owedBy(others) - keptOwe + Math.min(keptOwe, keptCap)
  // what the watched cache files share: what is free, what they hold and the cache that may go, less what the rest owes
  const mine = watched.filter((f) => f.cache)
  const bytes = (list: EvictionCandidate[]) => list.reduce((sum, c) => sum + c.bytesOnDisk, 0)
  const pool = space.limitBytes - space.usedBytes + mine.reduce((sum, f) => sum + f.held, 0) + bytes(cold.evictable) - othersOwe - MARGIN_BYTES
  const owing = (extra: number) => {
    const shares = shareRoom(mine.map((f) => f.size), pool + extra)
    const windowed = new Set(mine.filter((f, i) => isWindowed(f.size, shares[i] ?? 0, f.chunkBytes)).map((f) => f.h))
    const owed = mine.reduce((sum, f, i) => sum + (windowed.has(f.h) ? Math.max(0, (shares[i] ?? 0) - f.held) : owes(f)), othersOwe)
    return { shares, windowed, owed }
  }
  const fits = owing(0)
  // only for a file that neither fits whole nor has an ample window, so the episode before stays when it can
  const spare = mine.some((f, i) => f.size > (fits.shares[i] ?? 0) && !isAmple(fits.shares[i] ?? 0, f.chunkBytes)) ? [...left.values()].reduce((sum, b) => sum + b, 0) : 0
  if (!spare) left.clear()
  const now = owing(spare)
  const later = owing(spare + bytes(cold.graced))
  const refusals = refused.filter((f) => !later.windowed.has(f.h))
  const keptRefused = refusals.filter((f) => !ephemeralHandles.has(f.h))
  const keptRefusedBytes = owedBy(keptRefused) + keptRefused.length * keptReserve(space.limitBytes)
  const refusedBytes = owedBy(refusals.filter((f) => ephemeralHandles.has(f.h))) + keptRefusedBytes
  const rooms = new Map(mine.map((f, i) => [f.h, now.shares[i] ?? 0]))
  return { pendingBytes: Math.max(0, now.owed - spare), laterBytes: later.owed, refusedBytes, keptRefusedBytes, rooms, tooBig: later.windowed, left }
}

const anchorSequential = (viewer: string | undefined, h: number, fileIndex: number, offset: number, len: number) => {
  if (!viewer || !handles.includes(h)) return
  const current = viewers.get(h)?.get(viewer)
  // `held` too: a read asks for bytes, so a claim that only held the torrent becomes a real one here
  if (!current || current.held || current.fileIndex !== fileIndex) { watch(viewer, h, fileIndex, offset); return }
  const r = filePieceRange(h, fileIndex)
  if (!r) return
  const span = { fileOffset: r.file.offset, pieceLength: r.pieceLength, p1: r.p1 }
  if (shouldReanchor(span, current.fromOffset, offset, len)) { watch(viewer, h, fileIndex, offset); return }
  // A read of the index at the file's end. A partial read asks for one piece at a time, and no window covers these:
  // 14.6 s for the five of a 129 MB film, each after the one before it (Firefox 159, 2026-12-23).
  const asked = current.index ?? r.p1 * r.pieceLength - r.file.offset
  if (offset - current.fromOffset < windowBytes(r.pieceLength) || offset >= asked || hasBytes(h, fileIndex, offset, len)) return
  current.index = offset
  applyViewing(h)
}

/**
 * Whether the browser still has the library's files, or cleared its storage. The save path's directory is the sign, as
 * a torrent with nothing downloaded has no file yet (`ensureSavePath`).
 *
 * A folder's or a created torrent's path is never in OPFS, so a library of only those says nothing. With nothing to
 * ask, or on an error, the answer is true: a wrong true costs a recheck, a wrong false switches the whole library off.
 */
const opfsHasData = async (savePaths: string[]): Promise<boolean> => {
  const opfsPaths = savePaths.filter((sp) => !isGrantedSavePath(sp))
  if (!opfsPaths.length) return true
  try {
    const root = await navigator.storage.getDirectory()
    for (const sp of new Set(opfsPaths)) {
      let dir: FileSystemDirectoryHandle | null = root
      for (const seg of sp.split('/').filter(Boolean)) {
        dir = dir ? await dir.getDirectoryHandle(seg).catch(() => null) : null
      }
      if (dir) return true
    }
    return false
  } catch { return true }
}

// Firefox private windows throw SecurityError from getDirectory(), and others reject createSyncAccessHandle, which
// would reach the engine as a silent WASI EIO
const opfsAvailable = async (): Promise<boolean> => {
  let root: FileSystemDirectoryHandle | undefined
  let probe: string | undefined
  try {
    root = await navigator.storage.getDirectory()
    probe = `.ripple-probe-${crypto.randomUUID()}`
    const access = await createSyncAccessHandle(await root.getFileHandle(probe, { create: true }))
    access.close()
    await root.removeEntry(probe).catch(() => {})
    return true
  } catch {
    if (root && probe) await root.removeEntry(probe).catch(() => {})
    return false
  }
}

// libtorrent keeps auto_managed through an error and Ripple's own pause clears it, so paused, autoManaged and no error
// is the queue
const observed = (h: number, st: TorrentStatus): ObservedStatus => ({
  paused: st.paused,
  state: st.state,
  totalDone: st.totalDone,
  downloadRate: st.downloadRate,
  // a plugin's peers know no others, so with only them the trackers are asked again as with nobody at all
  numPeers: Math.max(0, st.numPeers - plugins.on(h)),
  queued: st.paused && st.autoManaged && !st.errorCode,
  error: st.error,
})

const EVICT_INTERVAL_MS = 10_000
// after its last read without a viewer (`lastReadAt`), as a copy pauses between chunks
const READ_GRACE_MS = 60_000
// /watch re-opening a torrent touches it and attaches a viewer only once the layout arrives: a pass in between must not
// delete it
const RECENT_USE_MS = 15_000
// a delete lands asynchronously, and a pass that read its own stale usage would go through the whole cache
const RECLAIM_POLL_MS = 250
const RECLAIM_WAIT_MS = 4_000

// `grownAt`: what `admit` had let writes grow by before the estimate was asked for
type Space = { usedBytes: number, limitBytes: number, grownAt: number }

const measureSpace = async (): Promise<Space | null> => {
  const grownAt = grown
  try {
    // through `@banou/ponyfill`: Chrome 151's own usage said 752 bytes for a verified 1.78 GB, by which there is always
    // room until a write fails with QuotaExceededError, which stops the torrent
    const { usage, quota } = await originStorage.estimate()
    // an unknown quota is not a full disk
    if (!quota || usage === undefined) return null
    return { usedBytes: usage, limitBytes: quota, grownAt }
  } catch { return null }
}

// Settled once half of `freed` is back, not at any drop: Firefox reported 1 MiB less while it had yet to count a
// 1.6 GiB delete (2026-11-06). Half, because what a storage counts and what the browser charges can differ.
const settleAfterDelete = async (before: number, freed = 0): Promise<Space | null> => {
  for (let waited = 0; waited < RECLAIM_WAIT_MS; waited += RECLAIM_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, RECLAIM_POLL_MS))
    const now = await measureSpace()
    if (!now || before - now.usedBytes > freed / 2) return now
  }
  return measureSpace()
}

/**
 * Gives up the bytes and keeps the row, which is mirrored to the person's other devices. The torrent is removed first,
 * so that libtorrent closes its sync access handles and deletes the files itself: OPFS refuses to remove a file with an
 * open handle, and one deleted under a live torrent is made again empty on the next read, as zeros. The resume blob
 * goes too: with no file there, `check()` answers no_error, and the saved have-set is believed.
 */
const releaseStorage = async (live: Session, h: number, ih: string, reason: Said, patch: Partial<Persisted> = {}) => {
  const pendingResume = resumeInFlight.get(h)
  const before = lastMeasured?.space.usedBytes
  failReads(h, reason)
  live.removeTorrent(h, true)
  untrack(h)
  await withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
  // downloaded again, it is copied to the person's folder again
  await del(copiedKey(ih)).catch(() => {})
  await forgetPlaces(ih)
  if (pendingResume) {
    void pendingResume.then(() => {
      if (!handles.some((x) => infoHashByHandle.get(x) === ih)) void withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
    })
  }
  try {
    await patchList(ih, { started: false, paused: false, ...patch })
  } catch (err) {
    if (!isIdbFull(err)) throw err
    if (before !== undefined) await settleAfterDelete(before)
    await withIdbRetry(() => patchList(ih, { started: false, paused: false, ...patch }))
  }
}

const evict = (live: Session, h: number, ih: string) =>
  releaseStorage(live, h, ih, forPage.formatMessage({ id: 'torrent removed to make room', defaultMessage: 'torrent removed to make room' }))

/** The files a torrent has to have in a folder: not pads and empty files, and not those left out. */
const needed = (files: (Film['files'][number] & { pad?: boolean })[], wanted?: number[]): Film['files'] =>
  files.filter(({ index, size, pad }) => !pad && size > 0 && (!wanted || wanted.includes(index)))
const neededHere = (h: number) =>
  needed(session?.files(h)?.files.map((file, index) => ({ ...file, index })) ?? [], planByHandle.get(h)?.wanted)

/**
 * Whether a file of the person's own is still the one its pieces were checked in, as a peer would be given whatever
 * another program wrote to it since. A check over one still being written is held to the time it found first: refused,
 * it would start over at every write.
 */
const asChecked = (savePath: string, fileIndex: number, written: number): boolean => {
  let checked = writtenByPath.get(savePath)
  if (!checked) writtenByPath.set(savePath, checked = {})
  if (checked[fileIndex] === written) return true
  const h = handles.find((x) => savePathByHandle.get(x) === savePath)
  if (h === undefined) return false
  const st = session?.status(h)
  if (checked[fileIndex] !== undefined) return !st || CHECKING_STATES.has(st.state)
  checked[fileIndex] = written
  // kept with the saved state, which is otherwise written again only when that changes
  resumeSaved.delete(h)
  return true
}

const checkSource = async (h: number) => {
  const ih = infoHashByHandle.get(h)
  // a read before this one had it added again
  if (!ih || !session) return
  const refs = sourceHandles.get(sourceSavePathFor(ih)) ?? []
  // a byte of each is read, as a `File` goes on giving the size of one that is gone
  const whole = await Promise.all(neededHere(h).map(async ({ index, size }) => {
    const file = await fileFrom(refs[index] as SourceRef)
    await file.slice(0, 1).arrayBuffer()
    return file.size >= size
  })).catch((error: unknown) => { if (isGone(error)) return [false]; throw error })
  await (whole.includes(false) ? releaseMissing(session, h, ih) : relocate(session, h, ih, 'source'))
}

/**
 * What the storage asks when a read finds a file of the person's own gone, changed or too short: whether the torrent
 * does without it. One the person left out then reads as zeroes, so that a check goes on past it, but never for bytes
 * the torrent says it holds, as those go to a peer. Any other file is looked for.
 */
const doesWithout = (savePath: string, fileIndex: number, offset: number, len: number): boolean => {
  const h = handles.find((x) => savePathByHandle.get(x) === savePath)
  const made = isSourceSavePath(savePath)
  // the next read says it again, once the browser has allowed every place it may be in
  if (h === undefined || (waiting && !made)) return false
  const wanted = planByHandle.get(h)?.wanted
  if (wanted && !wanted.includes(fileIndex)) return !hasBytes(h, fileIndex, offset, len)
  if (made) void inLane(() => checkSource(h))
  else if (Date.now() >= (nextLook.get(h) ?? 0)) { folderUnchecked.add(h); lost.add(h) }
  return false
}

/**
 * For a torrent in the person's own files with one that is nowhere or was changed. A folder takes no writes, so its
 * Download fetches into browser storage, and the move into the folder follows when it finishes.
 */
const releaseMissing = (live: Session, h: number, ih: string) =>
  releaseStorage(live, h, ih, forPage.formatMessage({ id: 'Files missing', defaultMessage: 'Files missing' }))

/** Whether the check of the person's own files ended with a wanted byte missing, which nothing can fetch there. */
const failedCheck = (h: number): boolean => {
  const savePath = savePathByHandle.get(h)
  return (isSourceSavePath(savePath) || (!waiting && isNativeSavePath(savePath)))
    && session?.status(h)?.state === 3
    && neededHere(h).some(({ index, size }) => !hasBytes(h, index, 0, size))
}

let looking = false
/**
 * Looks without holding up the commands. A torrent whose files were found elsewhere, or that a read found gone, is
 * checked whole before it is shared again.
 */
const lookForFiles = async (live: Session) => {
  const films = [...folderUnchecked].flatMap((h) => {
    const ih = infoHashByHandle.get(h)
    return ih && live.files(h) ? [{ h, ih, files: neededHere(h), places: placesByPath.get(nativeSavePathFor(ih)) }] : []
  })
  for (const { h } of films) folderUnchecked.delete(h)
  const asked = folders
  const answers = await findFilms(asked, films)
  for (const [i, { h, ih, places }] of films.entries()) {
    const found = answers[i] ?? 'unknown'
    await inLane(async () => {
      if (!isNativeSavePath(savePathByHandle.get(h))) return
      if (typeof found === 'object') {
        const moved = Object.keys(found).length > 0
        if (moved) await keepPlaces(ih, { ...places, ...found })
        if (moved || lost.has(h)) await relocate(live, h, ih, 'folder')
      // a folder offered since the walk began may have it
      } else if (folders !== asked) folderUnchecked.add(h)
      else if (found === 'missing') await releaseMissing(live, h, ih)
      else nextLook.set(h, Date.now() + LOOK_AGAIN_MS)
    })
  }
}

/**
 * Points a torrent at the other storage, or at the person's own files again where they moved or were written to. The
 * page has copied the files by now, as it has the folder's handle.
 *
 * `removeTorrent` deletes the files only when leaving browser storage, where they are Ripple's own copy: in a folder
 * they are the person's. The resume blob always goes, as it describes the old path, and the re-add then checks the
 * files.
 */
const relocate = async (live: Session, h: number, ih: string, to: SaveLocation) => {
  const from = currentLocation(savePathByHandle.get(h))
  const magnet = magnetByHandle.get(h) ?? ''
  const savePath = savePathIn(to, ih)
  const wasPaused = isUserPaused(h)
  const prevCtrl = handleControl.get(h)
  const wasSeedStopped = prevCtrl?.stop === 'seed-policy'
  const wasStarted = prevCtrl?.userStarted === true
  const wasForced = prevCtrl?.forced === true
  const wasSeedBypass = prevCtrl?.seedBypass === true
  const wasEphemeral = ephemeralHandles.has(h)
  const entry = (await loadList()).find((e) => e.infoHash === ih)
  const saveTo = from === to ? entry?.saveTo : to
  const isPriv = isPrivateEntry(h, entry, live)

  // a private torrent never falls back to a bare magnet, which announces its infohash on the public DHT, so nothing is
  // torn down before its .torrent is known to be stored
  const resume = await get(resumeKey(ih)).catch(() => undefined)
  if (resume?.byteLength) await keepTorrentFile(ih, resume, magnet).catch(() => {})
  const bytes = await get(torrentKey(ih)).catch(() => undefined)
  if (isPriv && !bytes?.byteLength) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
    return
  }

  const totals = totalsOf(h)
  failReads(h, forPage.formatMessage({ id: 'files moved', defaultMessage: 'files moved' }))
  live.removeTorrent(h, from === 'browser')
  untrack(h)
  await del(resumeKey(ih)).catch(() => {})
  if (from !== to) await forgetPlaces(ih)

  dropReader(live, ih)
  // `isPriv` returned above when there is none
  const next = bytes?.byteLength
    ? live.addTorrentFile(bytes, savePath)
    : addMagnet(live, magnet, savePath)
  if (addFailed(next)) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Moving the files left the torrent unaddable', defaultMessage: 'Moving the files left the torrent unaddable' }) })
    await patchList(ih, { savePath, saveTo, started: false })
    return
  }
  track(next, magnet, ih, savePath, wasEphemeral)
  applyEntry(next, { ...entry, ...totals })
  needsPriorityReset.add(next)
  // Upload only outside browser storage: that backend refuses every write, and a refused write reaches libtorrent as a
  // fatal disk error.
  if (to !== 'browser') live.setFlags(next, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  if (wasPaused) { setStopReason(next, 'user'); wantPause(next) }
  else if (wasSeedStopped) { setStopReason(next, 'seed-policy'); wantPause(next) }
  else wantStart(next)
  if (wasStarted) setCtrlFlag(next, 'userStarted', true)
  if (wasForced && !wasPaused) { setCtrlFlag(next, 'forced', true); run(next) }
  if (wasSeedBypass && !wasPaused && !wasSeedStopped) setCtrlFlag(next, 'seedBypass', true)
  recovery.hold(next, Date.now())
  await patchList(ih, { savePath, saveTo, started: true })
}

/**
 * The moves asked for, by info hash, until nobody watches or saves the torrent: a move ends every read of it, and the
 * next ones wait for its pieces to be checked again, at about 40 MB/s in a folder.
 */
const movesDue = new Map<string, SaveLocation>()
const moveUnread = async (live: Session) => {
  for (const [ih, to] of [...movesDue]) {
    // by hash, since a handle kept from before may name another torrent by now
    const h = handles.find((x) => infoHashByHandle.get(x) === ih)
    if (h !== undefined && viewers.has(h)) continue
    movesDue.delete(ih)
    if (h !== undefined && currentLocation(savePathByHandle.get(h)) !== to) await relocate(live, h, ih, to)
  }
}

/**
 * Adds a torrent served from the person's own files. The handles are registered before the add, as the engine builds
 * the torrent's storage inside that call and `onNewStorage` looks them up. `uploadMode` is set before the first alert
 * pump, as this backend refuses every write and a refused write is a fatal disk error.
 */
const addSource = (
  live: Session,
  { infoHash, magnet, bytes, handles, paused, seedStopped = false, ephemeral = false }:
  { infoHash: string, magnet: string, bytes: Uint8Array, handles: (SourceRef | null)[], paused: boolean, seedStopped?: boolean, ephemeral?: boolean },
): number | null => {
  const savePath = sourceSavePathFor(infoHash)
  sourceHandles.set(savePath, handles)
  dropReader(live, infoHash)
  const h = live.addTorrentFile(bytes, savePath)
  if (addFailed(h)) { sourceHandles.delete(savePath); return null }
  track(h, magnet, infoHash, savePath, ephemeral)
  live.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  if (paused) { setStopReason(h, 'user'); wantPause(h) }
  else if (seedStopped) { setStopReason(h, 'seed-policy'); wantPause(h) }
  recovery.hold(h, Date.now())
  return h
}

// what a pass may give up, and what is still in its grace, which only a verdict on the room counts
const collectCandidates = async (list: Persisted[], now: number) => {
  const byHash = new Map(list.map((e) => [e.infoHash, e]))
  const evictable: EvictionCandidate[] = []
  const graced: EvictionCandidate[] = []
  for (const h of [...handles]) {
    const ih = infoHashByHandle.get(h)
    if (!ih) continue
    const entry = byHash.get(ih)
    // only what the player asked for, and only where deleting a directory can reach nothing else
    if (!entry?.ephemeral || !ownsItsDirectory(entry.savePath, ih)) continue
    if (viewers.get(h)?.size || waitedOn(h)) continue
    const usedAt = entry.lastUsedAt ?? entry.addedAt
    const bytesOnDisk = (await storage?.usageOf(entry.savePath)) ?? 0
    if (bytesOnDisk <= 0) continue
    const inGrace = now - (lastReadAt.get(h) ?? 0) < READ_GRACE_MS || now - usedAt < RECENT_USE_MS
    const found = { infoHash: ih, usedAt, bytesOnDisk }
    if (inGrace) graced.push(found); else evictable.push(found)
  }
  return { evictable, graced }
}

// from the estimate after a pass, never from the plan: a pass that just freed 10 GB must not call the origin full
let storageFull: StorageFull = false
const reportSpace = (verdict: Verdict, keptRefusedBytes: number) => {
  const full = isOriginFull(verdict) && (isOriginFull({ ...verdict, refusedBytes: verdict.refusedBytes - keptRefusedBytes }) || 'kept')
  if (full === storageFull) return
  storageFull = full
  post({ type: 'storage-full', full, usedBytes: verdict.usedBytes, limitBytes: verdict.limitBytes })
}

const SWEEP_INTERVAL_MS = 10 * 60_000
const SWEEP_FIRST_MS = 60_000

/**
 * Save directories a page is writing into. The copy comes before the add, so for minutes the directory has no list
 * entry and no handle, which is what the orphan sweep deletes. In memory only: a tab that dies mid-copy leaves a real
 * orphan. A page asserts its own again after a handover, as a new engine starts with none.
 */
const reservedHashes = new Set<string>()

let sweepRunning = false
const runOrphanSweep = async (): Promise<number> => {
  if (!session || sweepRunning) return 0
  sweepRunning = true
  try {
    const list = await loadList()
    const listedHashes = new Set(list.map((e) => e.infoHash.toLowerCase()))
    for (const ih of reservedHashes) listedHashes.add(ih.toLowerCase())
    const claimedNames = new Set<string>()
    let attributable = true

    // an add writes the list after the engine has made the directory, so what runs counts as known before its entry
    // lands
    for (const h of handles) {
      const ih = infoHashByHandle.get(h)
      if (ih) listedHashes.add(ih.toLowerCase())
      const savePath = savePathByHandle.get(h) ?? SHARED_ROOT
      // a .torrent add writes into its own directory before the engine reports its hash
      if (savePath.startsWith(SHARED_ROOT + '/')) listedHashes.add(savePath.slice(SHARED_ROOT.length + 1).toLowerCase())
      if (savePath !== SHARED_ROOT) continue
      const names = rootEntriesOf(h)
      // in the shared root and no layout yet: its folder cannot be told from an orphan
      if (!names.length) { attributable = false; continue }
      for (const name of names) claimedNames.add(name)
    }

    for (const e of list) {
      const savePath = e.savePath || SHARED_ROOT
      // its own directory under the cache root, which the second sweep below judges by name
      if (isCacheSavePath(savePath)) continue
      if (savePath !== SHARED_ROOT && !savePath.startsWith(SHARED_ROOT + '/')) { attributable = false; continue }
      if (savePath !== SHARED_ROOT) continue
      if (e.rootEntry) { claimedNames.add(e.rootEntry); continue }
      const live = handles.some((h) => infoHashByHandle.get(h) === e.infoHash)
      // Should run but does not, and never recorded what it occupies. One that never started here has written nothing.
      if (!live && e.started !== false) attributable = false
    }

    const root = await navigator.storage.getDirectory()
    const removed = [
      ...await sweepSaveRoot(root, SHARED_ROOT, { listedHashes, claimedNames, attributable }),
      // nothing but hash directories is ever written there, so only those can be judged
      ...await sweepSaveRoot(root, CACHE_ROOT, { listedHashes, claimedNames: new Set(), attributable: false }),
    ]
    await sweepProbes(root).catch(() => 0)
    if (removed.length) console.log('[worker] removed storage nothing owns', removed)
    return removed.length
  } catch (err) {
    console.error('[worker] orphan sweep failed', String(err))
    return 0
  } finally { sweepRunning = false }
}

let budgetPassRunning = false
// asked for while a pass runs, mostly by a viewer attaching after it read what the watched files owe, so it runs again
let budgetPassAgain = false
const runStorageBudget = async () => {
  const live = session
  if (!live) return
  if (budgetPassRunning) { budgetPassAgain = true; return }
  budgetPassRunning = true
  // the last figure this pass measured, reported in `finally`: a pass that fails part way is when a full origin most
  // needs saying
  let measured: Space | null = null
  let owed: Owed = { pendingBytes: 0, laterBytes: 0, refusedBytes: 0, keptRefusedBytes: 0, rooms: new Map(), tooBig: new Set(), left: new Map() }
  let candidates: EvictionCandidate[] = []
  let graced: EvictionCandidate[] = []
  // Until a write is refused the numbers cannot say it: the ponyfill latches the first quota, so a file that grows past
  // it reads as owing more than is free while every write still lands.
  const verdict = (space: Space): Verdict => ({
    ...space,
    pendingBytes: bounded() ? owed.laterBytes : 0,
    refusedBytes: owed.refusedBytes,
    // what the unwatched files give back is cache too, so no pass calls the origin full before their drop lands
    candidates: [...candidates, ...graced, ...[...owed.left].map(([h, bytesOnDisk]) => ({ infoHash: infoHashByHandle.get(h) ?? '', usedAt: 0, bytesOnDisk }))],
  })
  const replanAll = () => {
    roomByHandle.clear()
    tooBig.clear()
    giving.clear()
    for (const [h, room] of owed.rooms) roomByHandle.set(h, room)
    for (const h of owed.tooBig) tooBig.add(h)
    for (const h of owed.left.keys()) giving.add(h)
    for (const h of new Set([...roomByHandle.keys(), ...windows.keys(), ...giving])) replan(h)
  }
  try {
    let space = await measureSpace()
    if (!space) return
    measured = space
    let earlier = 0
    const seen = (now: Space): Space => {
      const footprint = cache.footprint()
      // a cache write grows by a chunk at most, so it is refused within a chunk of the ceiling, where a write of a kept
      // download can grow its file by gigabytes at once
      const refused = [...viewers.keys()].some((h) => {
        const id = session?.files(h)?.storageIndex
        return id !== undefined && ephemeralHandles.has(h) && isCacheSavePath(savePathByHandle.get(h)) && storage?.refusedFile(id) !== undefined
      })
      // a refusal first seen after a delete of this pass may have met the usage before it; only this pass's readings,
      // as a ceiling that floats can be under a usage an earlier pass read
      if (refusedCeiling === undefined && refused) refusedCeiling = Math.max(now.usedBytes, earlier)
      earlier = now.usedBytes
      const judged = refusedCeiling === undefined ? now : { ...now, limitBytes: Math.min(now.limitBytes, Math.max(refusedCeiling, now.usedBytes)) }
      lastMeasured = { space: judged, footprint }
      return judged
    }
    space = measured = seen(space)
    // before the list is read, so a pass whose list read fails still reports what the watched files owe
    owed = await owedByViewers(space)
    const collected = await collectCandidates(await loadList(), Date.now())
    candidates = collected.evictable
    graced = collected.graced
    owed = await owedByViewers(space, collected)
    let gaveUp = false
    // One at a time, measured again in between: the plan's sizes decide the order and whether to start, and the
    // browser's own accounting when there is room, so a wrong size costs one more pass rather than the whole cache.
    while (candidates.length) {
      const [next] = planEviction({ ...space, pendingBytes: owed.pendingBytes, candidates })
      if (!next) break
      const freed = candidates.find((c) => c.infoHash === next)?.bytesOnDisk ?? 0
      candidates = candidates.filter((c) => c.infoHash !== next)
      const h = handles.find((x) => infoHashByHandle.get(x) === next)
      if (h === undefined) continue
      // asked again right before the delete: measuring takes seconds, and commands do not wait for this pass
      if (viewers.get(h)?.size || waitedOn(h)) continue
      const before = space.usedBytes
      // No honest figure until the delete is read back. Cleared before `evict`, whose list write can fail on a full
      // origin with the bytes already gone: `finally` would then report the usage of before.
      measured = null
      await evict(live, h, next)
      gaveUp = true
      const after = await settleAfterDelete(before, freed)
      if (!after) return
      space = measured = seen(after)
      owed = await owedByViewers(space, { evictable: candidates, graced })
    }
    // a watched torrent stopped on a refused write restarts now, not at its backoff's next try, minutes away
    if (gaveUp) for (const h of viewers.keys()) recovery.retry(h, Date.now())
    replanAll()
    // bytes nothing owns, as an account switch leaves behind, can always go, so sweep before calling the origin full
    if (isOriginFull(verdict(space)) && await runOrphanSweep()) {
      space = seen((await settleAfterDelete(space.usedBytes)) ?? space)
      owed = await owedByViewers(space, { evictable: candidates, graced })
      for (const h of viewers.keys()) recovery.retry(h, Date.now())
      replanAll()
    }
    measured = space
  } catch (err) {
    console.error('[worker] storage budget pass failed', String(err))
  } finally {
    budgetPassRunning = false
    if (measured) {
      reportSpace(verdict(measured), owed.keptRefusedBytes)
      kept = { room: keptRoom(verdict(measured), keptBounded()), grownAt: measured.grownAt }
    }
    if (budgetPassAgain) { budgetPassAgain = false; void runStorageBudget() }
  }
}

/**
 * The engine is pumped this often while a read waits on pieces or a player on a file list, as both arrive only with a
 * pump: a film already on the device played its first frame 452 ms after the add, 1,176 ms with the 500 ms pass alone
 * (medians, n=12, 2026-11-14). The WebRTC swarm needs no refresh here, as the 500 ms pass does it.
 */
const FAST_PUMP_MS = 50
let fastPump: ReturnType<typeof setInterval> | undefined
// the page asks for the relay's sockets back right before it ends this worker
let closing = false
const pumpWhileWaiting = () => {
  fastPump ??= setInterval(() => {
    const live = session
    const unlisted = [...viewers.keys()].filter((h) => activeViewers(h).length && !live?.files(h))
    const reading = [...readsByHandle.keys()].filter(waitedOn)
    if (!live || closing || (!unlisted.length && !reading.length)) {
      clearInterval(fastPump)
      fastPump = undefined
      return
    }
    for (const h of reading) live.postStatus(h)
    // a status is answered inside a tick, and with no socket traffic the engine's own next tick is up to 250 ms away
    live.tick()
    pumpAlerts(live)
    const listed = unlisted.filter((h) => live.files(h))
    // planned here rather than on the next pass, or a seeder already sending is asked for pieces at random until then
    for (const h of listed) applyViewing(h)
    planPastFirstRead()
    if (listed.length) postState()
  }, FAST_PUMP_MS)
}

const init = async () => {
  const origErr = console.error.bind(console)
  console.error = (...args: any[]) => { origErr(...args); try { post({ type: 'worker-error', args: args.map(String) }) } catch {} }

  if (!(await opfsAvailable())) {
    post({ type: 'storage-unavailable' })
    return
  }

  // The library needs no engine, so it is sent now. `createSession` takes over a second to reserve the relay's port,
  // which cannot come later: libtorrent never refreshes a listen socket's endpoint, so a later port is never announced.
  // An empty list is sent too: the question about a link waits to hear that its torrent is not here.
  void firstList()
    .then((list) => { post({ type: 'list', list }) })
    .catch(() => { /* the post-restore list below is the second chance */ })

  // read while the wasm loads, and bounded, as every command in every tab waits for `ready`; a timeout means unlimited
  const storedLimits = Promise.race([
    get(RATE_LIMITS_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])
  const storedSeedingPolicy = Promise.race([
    get(SEEDING_POLICY_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])

  // persistent storage is asked for on the page (use-persistent-storage.ts): a worker's StorageManager has no persist
  storage = createHybridStorage(createResilientStorage(admit), () => folders, (savePath) => sourceHandles.get(savePath) ?? null, cache, (savePath) => placesByPath.get(savePath), doesWithout, asChecked)
  session = await createSession(relay
    // the relay looks names up: with no `dnsLookup` the engine asks 1.1.1.1 itself, from the person's own address
    ? { net: relay.net, dgram: relay.dgram, dnsLookup: (name, options) => lookup(name, { ...options, ...FKN_SERVERS }), storage, utpReceiveBufferBytes: 4_194_304 }
    : { ...offlineHost(), storage, enableDht: false, reserveListenPort: false })
  for (let i = 0; i < 30; i++) session.tick()

  // before the restore adds anything, so a stored ceiling holds from the first byte
  sessionLimits = normalizeLimits(await storedLimits)
  seedingPolicy = normalizeSeedingPolicy(await storedSeedingPolicy)
  session.setRateLimits({ download: sessionLimits.down, upload: sessionLimits.up })



  try {
    const list = await firstList()
    // only the entries the restore adds count: a Files missing row has no directory at all
    const cleared = !(await opfsHasData(list.filter((e) => e.started !== false).map((e) => e.savePath || SHARED_ROOT)))
    let changed = false
    const restore = async (session: Session, e: Persisted) => {
      if (e.started === false) return
      // Not a created torrent: it is read through a grant a reload ends, and only a gesture on the page brings it back.
      // Without it the first read throws, which libtorrent takes as a fatal disk error (the retries in
      // `createResilientStorage` wrap OPFS alone). The page sends `start-source` once it has the grant.
      if (e.saveTo === 'source') return
      const savePath = e.savePath || SHARED_ROOT
      // one the browser cannot read back is one it no longer has
      const resume = await get<Uint8Array>(resumeKey(e.infoHash)).catch(() => undefined)
      const bytes = await get<Uint8Array>(torrentKey(e.infoHash)).catch(() => undefined)
      if (cleared && resume?.byteLength) {
        await del(resumeKey(e.infoHash)).catch(() => {})
        e.started = false; changed = true; return
      }
      if (e.private !== true && ((bytes?.byteLength && isPrivateTorrent(bytes)) || (resume?.byteLength && resumeHasPrivateInfo(resume)))) {
        e.private = true
        changed = true
      }
      const isPriv = e.private === true
      const safeResume = resume?.byteLength && (!isPriv || resumeHasPrivateInfo(resume)) ? resume : undefined
      if (isPriv && resume?.byteLength && !safeResume) {
        await del(resumeKey(e.infoHash)).catch(() => {})
      }
      const places = isNativeSavePath(savePath) && await get<Places>(placesKey(e.infoHash)).catch(() => undefined)
      if (places) placesByPath.set(savePath, places)
      const written = isNativeSavePath(savePath) && await get<Record<number, number>>(writtenKey(e.infoHash)).catch(() => undefined)
      dropReader(session, e.infoHash)
      let h = safeResume ? session.addTorrentWithResume(safeResume, savePath) : NOT_ADDED
      const resumed = !addFailed(h)
      if (!resumed && bytes?.byteLength) h = session.addTorrentFile(bytes, savePath)
      // never a private one by its bare magnet, which asks the public DHT
      if (addFailed(h) && !isPriv) h = addMagnet(session, e.magnet, savePath)
      if (addFailed(h)) {
        e.started = false
        changed = true
        return
      }
      track(h, e.magnet, e.infoHash, savePath, e.ephemeral === true)
      if (isNativeSavePath(savePath)) {
        folderUnchecked.add(h)
        if (resumed && written) writtenByPath.set(savePath, written)
        // a saved state brings it back, and with none the torrent would fetch into a folder that takes no writes
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
      }
      // the resume blob carries the limit in force when it was saved, a window's trickle included,
      // so the entry decides, and an entry with no limit gets 0, which is none
      applyEntry(h, { ...e, downloadLimit: e.downloadLimit ?? 0 })
      needsPriorityReset.add(h)
      // The entry decides, as the resume blob restores libtorrent's own `paused`: a cache torrent parked when its blob
      // was written, and kept since, would come back stopped. A temporary one is started too, since a paused torrent
      // connects to nobody and could never fetch its metadata. `applyViewing` parks it once its layout is in and its
      // check is over.
      if (e.paused) { setStopReason(h, 'user'); wantPause(h) }
      else if (e.seedStopped) { setStopReason(h, 'seed-policy'); wantPause(h) }
      else wantStart(h)
      if (e.resumed) setCtrlFlag(h, 'userStarted', true)
      if (e.forced && !e.paused) { setCtrlFlag(h, 'forced', true); run(h) }
      if (e.seedBypass && !e.paused && !e.seedStopped) setCtrlFlag(h, 'seedBypass', true)
      recovery.hold(h, Date.now())
      // Held like a page's add until the pump at its layout or past its check, as it comes back running and asked a web
      // source for up to 16 MiB before that pump (swarm rig, 2026-11-14). A saved state only under /cache, and none in
      // a folder, as releasing the hold would clear its upload mode.
      if (e.ephemeral && !isNativeSavePath(savePath) && (!resumed || isCacheSavePath(savePath))) {
        holdingUpload.add(h)
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
      }
    }
    for (const e of list) await restore(session, e).catch((err) => { console.error('[worker] restore failed', err) })
    if (changed) await set(LIST_KEY, list)
  } catch (err) { console.error('[worker] restore failed', err) }

  // before the list is read again: a blocked read would leave every command waiting for good
  post({ type: 'ready' })
  readyPosted = true
  post({ type: 'list', list: await loadList().catch(() => []) })

  // with each restored torrent's status and files, or a finished film reads as a download at 0% until the loop's passes
  for (const h of handles) session.postStatus(h)
  session.tick()
  pumpAlerts(session)
  postState()

  setInterval(() => {
    if (!session) return
    const now = Date.now()
    pumpAlerts(session)
    for (const h of handles) session.postStatus(h)
    // WebRTC peers are found only for a torrent with a status, and with the VPN off a reader has no others
    for (const { reader } of reading.values()) if (reader !== undefined) session.postStatus(reader)
    findWebrtcPeers()
    webrtc?.refresh()
    plugins.refresh(session)

    for (const h of [...needsPriorityReset]) {
      if (!session.files(h)) continue
      needsPriorityReset.delete(h)
      // Not clearStreamWindow alone: a restored cache torrent nobody watches has to be parked here too, or every reload
      // restarts them all. Active viewers, as a download page's held claim is no reason to skip this.
      if (!activeViewers(h).length) applyViewing(h)
    }
    const live = session
    if (folderUnchecked.size && !waiting && !looking) {
      looking = true
      void lookForFiles(live).finally(() => { looking = false })
    }
    for (const h of handles) {
      const ih = infoHashByHandle.get(h)
      // asked again in its turn, as a look before it may have had the torrent added again
      if (ih && failedCheck(h)) void inLane(async () => { if (failedCheck(h)) await releaseMissing(live, h, ih) })
    }
    for (const [h] of viewers) {
      const files = session.files(h)
      if (files) resolveAutoViewers(h, files)
    }
    const prepared = preparedHandles()
    if (prepared.length && playersHeld() !== preparing) {
      preparing = !preparing
      for (const h of prepared) if (!separatePrepare(h)) applyViewing(h)
    } else if (!prepared.length) {
      preparing = false
    }
    for (const h of [...pendingViewing]) applyViewing(h)
    syncPrepareLimits()
    planPastFirstRead()
    for (const h of [...wokenByRead]) {
      if (waitedOn(h) || now - (lastReadAt.get(h) ?? 0) < PARK_AFTER_READ_MS) continue
      wokenByRead.delete(h)
      applyViewing(h)
    }
    for (const h of [...windows.keys()]) { keepSlackMissing(h); trickle(h) }

    // Here rather than at the add, as a status exists only once a pump has reported on the torrent. Totals are a delta
    // from this, so a counter a resume blob restored is not counted twice.
    for (const h of handles) {
      if (uptimeAtAdd.has(h)) continue
      const st = session.status(h)
      if (!st) continue
      uptimeAtAdd.set(h, readingOf(st))
      totalsAtWrite.set(h, readingOf(st))
    }

    // Metadata lands here once. `rootEntry` lets the orphan sweep account for the torrent when it does not run, and the
    // rest gives another device of the account, which has only the magnet, a name and a size to show.
    const landed = new Map<string, Partial<Persisted>>()
    for (const h of [...needsRootEntry]) {
      const [name] = rootEntriesOf(h)
      if (!name) continue
      needsRootEntry.delete(h)
      const ih = infoHashByHandle.get(h)
      if (!ih) continue
      const files = session.files(h)
      landed.set(ih, {
        rootEntry: name,
        name,
        // not `totalSize`, which covers the pads: a created hybrid torrent would fail its size check on the next load
        size: files?.contentSize,
        // Capped, as the whole library is mirrored in one json blob. A reader takes a list of exactly the cap as
        // incomplete, which is why `size` is stored apart.
        // pads excluded, so a file after one says its number in the engine's list, by which a link and a plugin name it
        files: files?.files.map((f, index) => ({ ...f, index })).filter((f) => !f.pad).slice(0, SYNCED_FILE_CAP)
          .map(({ path, size, index }, place) => ({ name: path, size, ...(index === place ? {} : { index }) })),
        ...(session.isPrivate?.(h) === true ? { private: true } : {}),
      })
    }
    // one write for all, as each has every tab draw the list again; not quiet, as the cloud write follows the broadcast
    if (landed.size) void patchEntries(landed).catch(() => {})

    applySeedingPolicy()

    for (const h of wantPaused) {
      const st = session.status(h)
      // a pause would stop the check, and a torrent restored with no blob knows what it holds only once checked
      if (!st || CHECKING_STATES.has(st.state)) continue
      // Queued is not paused: libtorrent's queue parks a torrent as `paused` with `autoManaged` still set, and starts
      // it again itself. Taken for the pause it would drop the want, and the torrent would go back to downloading on
      // its own.
      if (pauseLanded(st)) wantPaused.delete(h)
      else session.pauseTorrent(h)
    }
    for (const h of wantStarted) {
      // stopped on purpose since, asked here rather than withdrawn at every place that pauses
      if (isStoppedOnPurpose(h)) { wantStarted.delete(h); continue }
      const st = session.status(h)
      // a check waiting its turn reports itself paused until libtorrent's queue starts it
      if (!st || CHECKING_STATES.has(st.state)) continue
      if (!st.paused) { wantStarted.delete(h); continue }
      // Paused with auto-management off and no error is how a blob written while parked comes back, and only that is
      // corrected. A queued torrent is started by libtorrent's own queue, and one with an error by `recovery`, on a
      // growing backoff.
      if (st.autoManaged || st.errorCode) { wantStarted.delete(h); continue }
      session.resumeTorrent(h)
    }

    recovery.retain(new Set(handles))
    for (const h of handles) {
      const st = session.status(h)
      // one stopped on purpose must not be read as a failure and started again
      recovery.observe(h, st && observed(h, st), isStoppedOnPurpose(h), now)
      if (!st || st.paused || !ACTIVE_STATES.has(st.state) || st.numPeers > 0) noPeersSince.delete(h)
      else if (!noPeersSince.has(h)) noPeersSince.set(h, now)
      if (!st || st.paused || st.state !== 3 || !st.hasMetadata || st.numPeers <= 0 || (st.numSeeds ?? 0) > 0
        || typeof st.availability !== 'number' || st.availability < 0 || st.availability >= 1) {
        unavailableSince.delete(h)
      } else {
        const active = activeViewers(h)
        const wanted = ephemeralHandles.has(h) && active.length > 0
          ? [...new Set(active.map((v) => v.fileIndex))]
          : planByHandle.get(h)?.wanted
        const missing = hasMissingWantedPiece({
          status: st,
          files: session.files(h),
          bitfield: session.bitfield(h),
          pieceAvailability: session.pieceAvailability?.(h) ?? null,
          wanted,
        })
        if (missing) {
          if (!unavailableSince.has(h)) unavailableSince.set(h, now)
        } else {
          unavailableSince.delete(h)
        }
      }
    }
    for (const { handle, reason } of recovery.due(now)) {
      // a stalled one is stopped first, as that makes libtorrent announce to its trackers again
      if (reason === 'stalled') session.pauseTorrent(handle)
      run(handle)
    }

    // counted off the peer lists, as `Reachability.inbound` is a running total since the session began
    if (now - peersPolledAt >= PEER_POLL_MS) {
      peersPolledAt = now
      for (const h of handles) void session.peers(h)
    }
    inboundNow = countInbound(handles.map((h) => session!.lastPeers(h)))
    if (now - dhtReadAt >= 1_000) {
      dhtReadAt = now
      dhtNodes = session.dhtNodes()
    }
    if (viewers.size && now - swarmPolledAt >= TRACKER_POLL_MS) {
      swarmPolledAt = now
      for (const h of viewers.keys()) void session.trackers(h)
    }

    postState()
    for (const h of handles) {
      const st = session.status(h)
      // Again when its pause changes too, though a finished torrent's pieces do not: the blob carries `paused`, so one
      // parked as cache and then kept would come back stopped on every load. The 15 s saver below is for state 3 alone.
      if (!st || (st.state !== 4 && st.state !== 5) || resumeSaved.get(h) === savedFrom(st) || resumeInFlight.has(h)) continue
      const retry = resumeRetry.get(h)
      if (retry && now < retry.at) continue
      void persistResume(h).then((saved) => {
        if (saved === 'saved') { resumeRetry.delete(h); return }
        const tries = (resumeRetry.get(h)?.tries ?? 0) + 1
        resumeRetry.set(h, { tries, at: Date.now() + Math.min(1_000 * 2 ** tries, 60_000) })
      })
    }
  }, 500)

  setInterval(() => {
    if (!session) return
    for (const h of handles) {
      const st = session.status(h)
      if (st?.state === 3 && resumeSaved.get(h) !== savedFrom(st)) void persistResume(h)
    }
    // The total is written and the base moved together: without the second the same seconds count again, without the
    // first they are lost. Quiet, as every `list` broadcast arms a cloud write.
    let wroteCounters = false
    const patches = new Map<string, Totals>()
    for (const h of handles) {
      const st = session.status(h)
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
  }, 15000)

  setInterval(() => { void runStorageBudget() }, EVICT_INTERVAL_MS)
  void runStorageBudget()

  // after metadata has had time to land, as a magnet still resolving has the shared root skipped
  setTimeout(() => {
    void runOrphanSweep()
    setInterval(() => { void runOrphanSweep() }, SWEEP_INTERVAL_MS)
  }, SWEEP_FIRST_MS)

  self.addEventListener('online', () => recovery.retryNow(Date.now()))
}

/**
 * Whether a row this device is not running fetches into browser storage rather than at its save path: a folder and
 * picked files take no writes, and a synced row has the other device's path. A torrent made here reads its own files,
 * unless it is not started, as the browser could keep no way back to them.
 */
const fetchesToBrowser = (e: Persisted) => isGrantedSavePath(e.savePath) && (e.saveTo !== 'source' || e.started === false)
// one meant for the folder keeps that choice and moves there once it finishes; a page's own only where it was chosen
// here, as another device's folder says nothing of what to keep on this one
const keptSaveTo = (e: Persisted, ephemeral = false) =>
  e.saveTo === 'source' ? undefined : e.saveTo ?? (isNativeSavePath(e.savePath) && !ephemeral ? 'folder' : undefined)

/**
 * Download on any number of rows this device is not running, with one read of the list, one state and one write, so
 * each tab draws the list once. With `places`, from files the person has in a folder, some elsewhere than at their path
 * there.
 */
const startEntries = async (session: Session, infoHashes: unknown[], places?: Places) => {
  const byHash = new Map((await loadList()).map((e) => [e.infoHash, e]))
  const patches = new Map<string, Partial<Persisted>>()
  for (const infoHash of infoHashes) {
    const e = typeof infoHash === 'string' ? byHash.get(infoHash) : undefined
    if (!e) continue
    // A created torrent was never in a swarm, and its `savePath` is a key into handles the page registers with
    // `create-source`. Added here with none, its first read is a fatal disk error, and `started: true` would hide the
    // row and its Remove. The UI has no button for it, but a stale tab can still ask.
    if (e.saveTo === 'source') {
      post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Nothing to download this from. Create it again from the same files.', defaultMessage: 'Nothing to download this from. Create it again from the same files.' }) })
      continue
    }
    const savePath = places ? nativeSavePathFor(e.infoHash) : fetchesToBrowser(e) ? savePathFor(e.infoHash) : e.savePath || SHARED_ROOT
    const bytes = (await get(torrentKey(e.infoHash)))
    if (e.private === true && !bytes?.byteLength) {
      post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
      continue
    }
    if (places) await keepPlaces(e.infoHash, places)
    else if (fetchesToBrowser(e)) await forgetPlaces(e.infoHash)
    dropReader(session, e.infoHash)
    const h = bytes && bytes.byteLength
      ? session.addTorrentFile(bytes, savePath)
      : addMagnet(session, e.magnet, savePath)
    if (addFailed(h)) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); continue }
    // Pressing Download keeps the torrent. Left temporary, it would download straight back into the front of the
    // eviction queue. A Start it had as cache goes too, as the entry of an evicted one still carries `resumed`.
    track(h, e.magnet, e.infoHash, savePath, false)
    const wantedFiles = keptChoice(e, false)
    applyEntry(h, { ...e, wantedFiles })
    needsPriorityReset.add(h)
    if (places) session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
    recovery.hold(h, Date.now())
    patches.set(e.infoHash, {
      savePath, saveTo: keptSaveTo(e), wantedFiles,
      started: true, paused: false, resumed: false, forced: false, seedStopped: false, seedBypass: false, ephemeral: false, lastUsedAt: Date.now(),
    })
  }
  if (!patches.size) return
  // before the entries change, so the live rows replace the ghosts in the same render
  postState()
  // a patch, as an upsert keeps the save path the entry had
  await patchEntries(patches)
}

// whether each file it needs is found; the check that follows decides whether they are the right ones
const startFromFolders = async (live: Session, ih: string): Promise<boolean> => {
  const entry = (await loadList()).find((e) => e.infoHash === ih)
  const bytes = await get<Uint8Array>(torrentKey(ih))
  const listed = (bytes && (await readTorrentFile(bytes))?.files) || []
  const files = needed(listed.map(({ name, size, index }) => ({ path: name, size, index })), entry?.wantedFiles)
  const places = await get<Places>(placesKey(ih))
  const [found] = files.length ? await findFilms(folders, [{ files, places }]) : []
  await inLane(async () => {
    if (handleOf(ih) !== undefined) return
    if (typeof found === 'object') await startEntries(live, [ih], { ...places, ...found })
    // or a page would go on asking for access to a file that is not the torrent's
    else await forgetPlaces(ih)
  })
  return handleOf(ih) !== undefined
}

// an add a plugin made carries an id its answer names, so the tab that asked settles it and no tab shows it; `already`
// says the library kept the torrent before this add
const answerAdd = (m: { addId?: unknown }, msg: { type: 'added' | 'add-failed', [key: string]: unknown }, already = false) =>
  post(typeof m.addId === 'string' ? { ...msg, addId: m.addId, ...(already && { already }) } : msg)

// a deliberate add of a torrent held as cache keeps it
const keepInLibrary = async (
  h: number,
  ih: string,
  options?: { paused?: boolean, patch?: Partial<Persisted> },
) => {
  ephemeralHandles.delete(h)
  clearStopReason(h, 'seed-policy')
  setCtrlFlag(h, 'seedBypass', false)
  // Started too, as `applyViewing` parked it when its last viewer left: it would sit at Queued for good, with no Resume
  // and with `recovery` reading `cache-idle` as stopped on purpose.
  if (options?.paused) {
    setStopReason(h, 'user')
    wantPause(h)
    session?.pauseTorrent(h)
  } else wake(h)
  // a kept download is never windowed, so what its window dropped downloads again
  if (activeViewers(h).length) applyViewing(h)
  await patchList(ih, { ephemeral: false, seedStopped: false, seedBypass: false, lastUsedAt: Date.now(), ...options?.patch })
}

const handleMessage = async (session: Session, m: any) => {
  try {
    if (m.type === 'add-magnet') {
      const asked = magnetInfoHash(m.magnet)
      const running = asked ? [...infoHashByHandle].find(([, hash]) => sameInfoHash(hash, asked)) : undefined
      if (running) {
        const [existing, ih] = running
        const already = !ephemeralHandles.has(existing)
        if (m.ephemeral) touchUsed(existing)
        else {
          if (!already) await wantAll(existing)
          await keepInLibrary(existing, ih)
        }
        answerAdd(m, { type: 'added', handle: existing, magnet: magnetByHandle.get(existing) || m.magnet }, already)
      } else {
        // bytes already on disk stay where they were written, so a re-add never orphans the old directory
        const known = asked ? (await loadList()).find((e) => sameInfoHash(e.infoHash, asked)) : undefined
        // the entry's own spelling of the hash, and its magnet with it, as the page joins the two by that hash
        const ih = known?.infoHash ?? asked
        const magnet = known && known.infoHash !== asked ? known.magnet : m.magnet
        // a torrent already in the library is not cache, whatever opened it, or it would park when the player closes
        const ephemeral = staysEphemeral(known, m.ephemeral === true)
        const elsewhere = !!known && fetchesToBrowser(known)
        const savePath = m.savePath || (!elsewhere && known?.savePath) || (ephemeral && ih ? cacheSavePathFor(ih) : savePathFor(ih))
        let h: number
        if (known?.private === true) {
          const bytes = ih ? await get(torrentKey(ih)).catch(() => undefined) : undefined
          if (!bytes?.byteLength) {
            answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
            return
          }
          dropReader(session, ih)
          h = session.addTorrentFile(bytes, savePath)
          if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); return }
        } else {
          dropReader(session, ih)
          h = addMagnet(session, magnet, savePath)
          if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) }); return }
        }
        track(h, magnet, ih, savePath, ephemeral)
        applyEntry(h, known && { ...known, wantedFiles: keptChoice(known, ephemeral) })
        // the pass writes the files the person chose; it never parks a library torrent
        if (known && !ephemeral) needsPriorityReset.add(h)
        // A hold settles the priorities in the first pump after the metadata, where `applyViewing` parks a cache
        // torrent with no viewer: a page-opened one gets its file list and stops. Only when asked for: a player claims
        // its viewer a round trip after that pump, and a park in between would cost the swarm just built.
        if (m.hold === true) {
          needsPriorityReset.add(h)
          if (ephemeral) {
            holdingUpload.add(h)
            session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
          }
        }
        recovery.hold(h, Date.now())
        if (elsewhere) await forgetPlaces(known.infoHash)
        const at = Date.now()
        // started and paused written out, as this add is what clears an eviction's tombstone
        if (ih) await upsertList({ infoHash: ih, magnet, savePath, addedAt: at, lastUsedAt: at, ephemeral, started: true, paused: false }, elsewhere ? { savePath, saveTo: keptSaveTo(known, ephemeral) } : undefined)
        answerAdd(m, { type: 'added', handle: h, magnet })
        // now rather than on the next pass: a player claims a torrent from a state, and its claim starts it past the
        // engine's queue (494 ms of a first watch's 588 ms from the add to the first connection, swarm rig, 2026-11-17)
        postState()
        findWebrtcPeers()
        void runStorageBudget()
      }
    } else if (m.type === 'create-source') {
      // A torrent made from the person's own files, hashed and checked by the page. The stored .torrent is the only
      // copy of its metadata: with no swarm to ask, a magnet alone could never resolve on the next load.
      const ih: string = m.infoHash
      const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
      const bytes = m.bytes as Uint8Array
      if (typeof ih !== 'string' || !ih || !fileHandles.length || !bytes?.byteLength) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be created', defaultMessage: 'That torrent could not be created' }) })
        return
      }
      // a `null` is a pad file, and the page throws before sending if a real one is missing
      if (!fileHandles.some((handle) => handle)) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
        return
      }
      // not compared with `m.files`, which is capped: hybrid-storage compares the count with libtorrent's own file list
      await set(torrentKey(ih), bytes)
      const h = addSource(session, { infoHash: ih, magnet: m.magnet, bytes, handles: fileHandles, paused: false })
      if (h === null) {
        await del(torrentKey(ih)).catch(() => {})
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The engine refused the torrent that was just built', defaultMessage: 'The engine refused the torrent that was just built' }) })
        return
      }
      const at = Date.now()
      await upsertList({
        infoHash: ih,
        magnet: m.magnet,
        savePath: sourceSavePathFor(ih),
        addedAt: at,
        lastUsedAt: at,
        ephemeral: false,
        // False when the page could keep no handle, which makes it a ghost on the next load. Started, it would show
        // nowhere and could not be removed, as the page's waiting list skips a source with no stored handle. Absent
        // means true, for an older client.
        started: m.reopenable !== false,
        paused: false,
        saveTo: 'source',
        // the format decides where the pads fall, which a later load needs to keep the handles aligned
        format: m.format ?? 'v1',
        pieceLength: typeof m.pieceLength === 'number' ? m.pieceLength : undefined,
        ...syncedMetadata({ name: m.name, size: m.size, files: m.files }),
        ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}),
      })
      post({ type: 'added', handle: h, magnet: m.magnet })
    } else if (m.type === 'start-source') {
      // sent by the page on a later load, once it has a read grant again: see the restore loop
      const ih: string = m.infoHash
      const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
      if (typeof ih !== 'string' || !ih || !fileHandles.length) return
      if (!fileHandles.some((handle) => handle)) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
        return
      }
      // not an error: every tab with the stored handle regains the grant on its own and asks
      const running = [...infoHashByHandle].find(([, hash]) => hash === ih)?.[0]
      if (running !== undefined && sourceHandles.has(sourceSavePathFor(ih))) {
        post({ type: 'added', handle: running, magnet: magnetByHandle.get(running) ?? '' })
        return
      }
      const bytes = (await get(torrentKey(ih)))
      if (!bytes?.byteLength) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The torrent this was built from is no longer stored', defaultMessage: 'The torrent this was built from is no longer stored' }) })
        return
      }
      const entry = (await loadList()).find((e) => e.infoHash === ih)
      // its own link was opened before its files were allowed again, and the torrent that added has none of them
      if (running !== undefined && handles.includes(running)) {
        failReads(running, TORRENT_REMOVED)
        session.removeTorrent(running, false)
        untrack(running)
      }
      const h = addSource(session, {
        infoHash: ih,
        magnet: entry?.magnet ?? m.magnet ?? '',
        bytes,
        handles: fileHandles,
        paused: entry?.paused === true,
        seedStopped: entry?.seedStopped === true,
        ephemeral: entry?.ephemeral === true,
      })
      if (h === null) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The engine refused that torrent', defaultMessage: 'The engine refused that torrent' }) }); return }
      applyEntry(h, entry)
      needsPriorityReset.add(h)
      if (entry?.forced && !entry.paused) { setCtrlFlag(h, 'forced', true); run(h) }
      if (entry?.seedBypass && !entry.paused && !entry.seedStopped) setCtrlFlag(h, 'seedBypass', true)
      await patchList(ih, { started: true, lastUsedAt: Date.now() })
      post({ type: 'added', handle: h, magnet: entry?.magnet ?? '' })
    } else if (m.type === 'add-torrent-file') {
      // The page reads the infohash and asks for `/dl/<infoHash>`. One sent without a save path shares the root.
      const savePath = m.savePath || SHARED_ROOT
      const bytes = m.bytes as Uint8Array
      const file = await readTorrentFile(bytes)
      const named = file && magnetInfoHash(file.magnet)
      dropReader(session, named)
      // by its hash first: the engine gives a hybrid torrent that came by its v1 magnet a second handle for its file
      const h = handleOf(named) ?? session.addTorrentFile(bytes, savePath)
      if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That file is not a valid .torrent', defaultMessage: 'That file is not a valid .torrent' }) }); return }
      const wanted = Array.isArray(m.wanted) ? m.wanted.map((n: unknown) => Number(n) | 0) : undefined
      const firstLast = m.firstLast === true
      // here and not in a `set-location` after it: this handler is unqueued, so that would find no entry
      const saveTo = m.saveTo === 'browser' || m.saveTo === 'folder' ? { saveTo: m.saveTo as SaveLocation } : {}
      // somebody answered, so what it was set to before goes: with every file ticked, none left out earlier stays out
      const answered = typeof m.firstLast === 'boolean'
      // The engine answers a torrent it already holds with that torrent's handle, whose entry stays as it is. The page
      // is told, as it cannot see one whose hash the poll below has yet to find. A non-temporary add keeps one the
      // player holds.
      if (handles.includes(h)) {
        const cached = !m.ephemeral && ephemeralHandles.has(h) ? infoHashByHandle.get(h) : undefined
        if (cached) {
          await set(torrentKey(cached), bytes)
          if (answered) {
            if (!session.files(h)) needsPriorityReset.add(h)
            await setPlan(h, { wanted, firstLast })
            setSwitches(h, m.sequential === true ? TORRENT_FLAG.sequentialDownload : 0, TORRENT_FLAG.sequentialDownload)
            if (m.paused !== true) wake(h, 'user')
          } else await wantAll(h)
          if (m.top === true) session.moveInQueue(h, 'top')
          await keepInLibrary(h, cached, {
            paused: m.paused === true,
            patch: {
              ...(answered ? { paused: m.paused === true, switches: switchesByHandle.get(h) } : {}),
              ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}),
              ...saveTo,
            },
          })
          if (m.top === true) await keepQueueOrder(session)
        } else if (m.ephemeral && ephemeralHandles.has(h)) {
          touchUsed(h)
        }
        answerAdd(m, { type: 'added', handle: h, magnet: magnetByHandle.get(h) ?? '' }, !cached)
        if (!cached && !m.ephemeral && typeof m.addId !== 'string') {
          post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }) })
        }
        return
      }
      // its hashes alone, from the first state on: the page draws a torrent without them beside its own entry, as two
      let made = file?.magnet.replace(/&dn=.*/, '') ?? ''
      track(h, made, named, savePath, m.ephemeral === true)
      // The add dialog's answers. Held in upload mode until the pump writes the plan: a .torrent has its layout from
      // the add, so libtorrent would ask for pieces before that pump, which is also where the pause lands.
      if (wanted || firstLast || m.paused === true) {
        planByHandle.set(h, { wanted, firstLast })
        needsPriorityReset.add(h)
        holdingUpload.add(h)
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
      }
      if (m.sequential === true) setSwitches(h, TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
      if (m.paused === true) { setStopReason(h, 'user'); wantPause(h) }
      if (m.top === true) session.moveInQueue(h, 'top')
      recovery.hold(h, Date.now())
      // a tick brings its add alert with its files, so its row has its name at once
      session.tick()
      pumpAlerts(session)
      let hash = named
      for (let i = 0; i < 40 && !hash && !(hash = session.infohash(h)); i++) await new Promise((r) => setTimeout(r, 250))
      // read before the check below, as nothing may wait between that check and the track
      const known = (await loadList()).find((e) => sameInfoHash(e.infoHash, hash))
      // removed during the poll, and tracking it again would bring back a torrent with no entry
      if (!handles.includes(h)) return
      if (!hash) {
        session.removeTorrent(h, true)
        untrack(h)
        answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'Could not read that torrent', defaultMessage: 'Could not read that torrent' }) })
        return
      }
      // the listed spelling of its hash, else the one it was asked for by, as with an add by magnet
      const asked = typeof m.magnet === 'string' ? magnetInfoHash(m.magnet) : null
      const ih = known?.infoHash ?? (asked && sameInfoHash(asked, hash) ? asked : hash)
      // The magnet is the torrent's identity in the list, the /watch url and the player: the one it came by, else the
      // listed one, and only if spelled as `ih`, by which the page joins a running torrent to its entry. Else it is
      // made of the hashes. `session.infohash` gives 64 hex characters for a v2-only torrent, which `parse_magnet_uri`
      // refuses after `urn:btih:`. The v1 form must not change, as stored entries are compared with it.
      if (!made) {
        const v2 = session.infohashV2(h)
        made = 'magnet:?' + [
          ...(hash.length === 40 ? [`xt=urn:btih:${hash}`] : []),
          // `1220` is the multihash prefix, sha2-256 of 32 bytes: part of the urn, never of the id
          ...(v2 ? [`xt=urn:btmh:1220${v2}`] : []),
        ].join('&')
      }
      const magnet = [asked && m.magnet, known?.magnet].find((given) => given && magnetInfoHash(given) === ih) ?? made
      track(h, magnet, ih, savePath, staysEphemeral(known, m.ephemeral === true))
      // the add's own answers over what the entry had, as the upsert below merges them
      applyEntry(h, { ...known, ...(answered
        ? { wantedFiles: wanted, firstLast, switches: (known?.switches ?? 0) & ~TORRENT_FLAG.sequentialDownload }
        : { wantedFiles: wanted ?? keptChoice(known, m.ephemeral === true) }) })
      // libtorrent takes super seeding off an unfinished torrent itself, but only as its check ends
      if (known?.switches) session.setFlags(h, 0, TORRENT_FLAG.superSeeding)
      if (known && !ephemeralHandles.has(h)) needsPriorityReset.add(h)
      await set(torrentKey(ih), bytes)
      if (known && fetchesToBrowser(known)) await forgetPlaces(ih)
      const addedAt = Date.now()
      // the session's pause, not the add's: a Pause sent during the poll above had no entry to write itself into
      await upsertList(
        { infoHash: ih, magnet, savePath, addedAt, lastUsedAt: addedAt, ephemeral: m.ephemeral === true, started: true, paused: isUserPaused(h), wantedFiles: wanted, firstLast: firstLast || undefined, switches: switchesByHandle.get(h), ...saveTo, ...(m.created === true ? { created: true } : {}), ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}) },
        // what the merge would keep of an entry this device is not running, though the engine was told otherwise
        {
          savePath,
          ...(known && fetchesToBrowser(known) ? { saveTo: keptSaveTo(known, m.ephemeral === true) } : {}),
          ...(answered ? { wantedFiles: wanted, firstLast: firstLast || undefined, switches: switchesByHandle.get(h), saveTo: undefined } : {}),
          ...saveTo,
        },
      )
      // the row its entry stands for, or the page draws it as one still starting until the next state
      postState()
      if (m.top === true) await keepQueueOrder(session)
      // Here and not by the page: this handler is unqueued and polls for up to ten seconds, so the page's release would
      // run before the entry above, which is what claims the directory.
      reservedHashes.delete(hash)
      answerAdd(m, { type: 'added', handle: h, magnet })
    } else if (m.type === 'read') {
      if (resumingCommands.has(m.handle)) {
        waitingReads.add(m.id)
        try {
          while (resumingCommands.has(m.handle)) {
            const resuming = resumingCommands.get(m.handle)
            if (resuming) await resuming
          }
          if (!waitingReads.has(m.id)) return
        } finally {
          waitingReads.delete(m.id)
        }
      }
      // the engine reuses a handle number for the same infohash, so a read after an eviction would join the next add
      if (!handles.includes(m.handle)) {
        post({ type: 'read-error', id: m.id, error: TORRENT_REMOVED })
        return
      }
      // Wanting bytes the disk lacks puts a torrent back to work, whoever reads. A read of bytes on disk leaves a
      // parked one parked: the library's pictures and its Save woke every one, and a 276 MB film downloaded its last 56
      // MB (swarm rig, 2026-11-14).
      if (m.prioritize !== false && !hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
        if (isCacheIdle(m.handle)) wokenByRead.add(m.handle)
        wake(m.handle)
        if (clearStopReason(m.handle, 'seed-policy')) resumeFromPolicy(m.handle)
      }
      if (!m.viewer) lastReadAt.set(m.handle, Date.now())
      if (isUserPaused(m.handle) && !hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
        post({ type: 'read-error', id: m.id, error: TORRENT_PAUSED })
        return
      }
      if (m.prioritize !== false) anchorSequential(m.viewer, m.handle, m.fileIndex, m.offset, m.len)
      else if (!hasBytes(m.handle, m.fileIndex, m.offset, m.len)) {
        post({ type: 'read-error', id: m.id, error: 'not downloaded' })
        return
      }
      let inFlight = readsByHandle.get(m.handle)
      if (!inFlight) readsByHandle.set(m.handle, inFlight = new Map())
      inFlight.set(m.id, { fileIndex: m.fileIndex, offset: m.offset, len: m.len, viewer: m.viewer })
      pumpWhileWaiting()
      try {
        let reconnecting = 0
        for (let attempt = 0; ; attempt++) {
          // a partial read waits on its first missing piece alone, and taking back the rest would interrupt the next
          const len = m.partial ? partialLen(m.handle, m.fileIndex, m.offset, m.len) : m.len
          try {
            // No deadline for a bulk reader: the default of 0 marks the dozens of pieces of an 8 MiB read as due now,
            // and libtorrent asks several peers for each (879 MB wasted of a 1446 MB torrent, 148 MB without). A player
            // keeps it, as a duplicate that arrives in time is worth it there.
            const bulk = m.viewer ? viewers.get(m.handle)?.get(m.viewer)?.bulk === true : false
            const data = await session.read(m.handle, m.fileIndex, m.offset, len, {
              timeoutMs: READ_ATTEMPT_MS,
              ...(bulk ? { deadlineMs: null } : {}),
            })
            // failReads may have answered this id already while it was parked on pieces
            if (!inFlight.has(m.id)) return
            post({ type: 'read-result', id: m.id, data }, [data.buffer])
            return
          } catch (err) {
            if (!inFlight.has(m.id)) return
            if (!/did not arrive/.test(String(err))) throw err
            if (m.viewer && !viewers.get(m.handle)?.has(m.viewer)) throw err
            // a relay outage stops every piece at once, and the readout already says Reconnecting
            if (healing(session) && reconnecting < READ_RECONNECTING_ATTEMPTS) reconnecting++
            else if (attempt + 1 - reconnecting >= READ_ATTEMPTS) throw err
            const missing = missingPieces(m.handle, m.fileIndex, m.offset, len)
            post({
              type: 'read-stalled',
              id: m.id, handle: m.handle, fileIndex: m.fileIndex, offset: m.offset, len,
              waitedMs: (attempt + 1) * READ_ATTEMPT_MS,
              missing,
              cancelled: Math.min(missing.length, CANCEL_PER_STALL),
              downloadRate: session.status(m.handle)?.downloadRate ?? null,
              numPeers: session.status(m.handle)?.numPeers ?? null,
            })
            // Nothing else takes the blocking pieces back from their peers. libtorrent's rescue of a late piece waits
            // for `m_average_piece_time > 0`, so for one deadlined piece to complete, and is inert for a file's first
            // ones. `cancel_non_critical` skips pieces with a deadline, and the sequential walk skips `top_priority`
            // ones, which a deadline makes them. Only outstanding requests are dropped, never a received block.
            for (const piece of missing.slice(0, CANCEL_PER_STALL)) {
              session.cancelPieceRequests(m.handle, piece)
            }
            // the current playhead, as a stalled index probe or an old read must not undo a seek
            const claim = m.viewer ? viewers.get(m.handle)?.get(m.viewer) : undefined
            if (m.prioritize !== false && m.viewer && claim && !claim.held) {
              applyViewing(m.handle)
            }
          }
        }
      // the check keeps a torrent given up mid-read from leaving an entry behind
      } finally { inFlight.delete(m.id); if (!m.viewer && handles.includes(m.handle)) lastReadAt.set(m.handle, Date.now()) }
    } else if (m.type === 'cancel-read') {
      waitingReads.delete(m.id)
      // Dropping the id is what stops the read: its loop looks for it after every attempt. Left to run, a stalled read
      // anchors its viewer again, which makes a page's held claim active and goes on downloading a cancelled file.
      const inFlight = readsByHandle.get(m.handle)
      if (inFlight) {
        inFlight.delete(m.id)
        if (!inFlight.size) readsByHandle.delete(m.handle)
      }
    } else if (m.type === 'remove') {
      const ih = infoHashByHandle.get(m.handle)
      failReads(m.handle, TORRENT_REMOVED)
      session.removeTorrent(m.handle, !!m.deleteFiles)
      untrack(m.handle)
      if (ih) await removeFromList(ih)
    } else if (m.type === 'set-plan') {
      const wanted = Array.isArray(m.wanted) ? m.wanted.map((n: unknown) => Number(n) | 0) : undefined
      await setPlan(m.handle, { wanted, firstLast: m.firstLast === true })
    } else if (m.type === 'delete-file') {
      const h = m.handle as number
      const i = Number(m.fileIndex) | 0
      const files = session.files(h)
      const plan = planByHandle.get(h)
      const wanted = (plan?.wanted ?? files?.files.flatMap((f, j) => (f.pad ? [] : [j])) ?? []).filter((j) => j !== i)
      const file = files?.files[i]
      if (!file || file.pad || !wanted.length || ephemeralHandles.has(h) || !ownsItsDirectory(savePathByHandle.get(h), infoHashByHandle.get(h))) return
      await setPlan(h, { wanted, firstLast: plan?.firstLast })
      deleting.set(h, (deleting.get(h) ?? new Set()).add(i))
      void deleteOwn(h)
    } else if (m.type === 'delete-local-files') {
      const h = m.handle as number
      const ih = infoHashByHandle.get(h)
      if (!ih || !handles.includes(h) || ephemeralHandles.has(h)) return
      const savePath = savePathByHandle.get(h)
      if (isGrantedSavePath(savePath)) return
      const entry = (await loadList()).find((e) => e.infoHash === ih)
      if (entry?.saveTo === 'source' || entry?.ephemeral === true) return
      const magnet = magnetByHandle.get(h) ?? entry?.magnet ?? ''
      const isPriv = isPrivateEntry(h, entry, session)
      await resumeInFlight.get(h)
      const resume = await get(resumeKey(ih)).catch(() => undefined)
      if (resume?.byteLength) await keepTorrentFile(ih, resume, magnet).catch(() => {})
      if (isPriv && !(await get(torrentKey(ih)).catch(() => undefined))?.byteLength) {
        const fresh = await session.saveResumeData(h).catch(() => undefined)
        if (fresh?.byteLength) await keepTorrentFile(ih, fresh, magnet).catch(() => {})
      }
      if (isPriv && !(await get(torrentKey(ih)).catch(() => undefined))?.byteLength) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
        return
      }
      while (resumeInFlight.has(h)) await resumeInFlight.get(h)
      if (!handles.includes(h)) return
      await releaseStorage(session, h, ih, TORRENT_REMOVED, {
        ...(isCacheSavePath(savePath) ? { savePath: savePathFor(ih) } : {}),
        wantedFiles: undefined,
        resumed: false,
        forced: false,
        seedStopped: false,
        seedBypass: false,
      })
    } else if (m.type === 'set-folders' || m.type === 'set-folder') {
      // The last offer wins, as its grants were checked most recently. A page of an older version offers one or null.
      folders = m.folders ?? (m.folder ? [m.folder] : [])
      waiting = m.waiting !== false
      nextLook.clear()
      if (folders.length) recovery.retryNow(Date.now())
    } else if (m.type === 'find-files') {
      post({ type: 'answer', id: m.id, value: await startFromFolders(session, m.infoHash) })
    } else if (m.type === 'set-temporary') {
      // The list entry and `ephemeralHandles` are two records of one fact, so both are written here. Not through
      // `staysEphemeral`, which can clear the flag and never set it.
      if (typeof m.infoHash === 'string') {
        const temporary = m.temporary === true
        const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
        if (h !== undefined) {
          if (temporary) { ephemeralHandles.add(h); setCtrlFlag(h, 'seedBypass', false) }
          else {
            ephemeralHandles.delete(h)
            wake(h)
          }
          if (activeViewers(h).length) applyViewing(h)
        }
        await patchList(m.infoHash, { ephemeral: temporary, ...(temporary ? { seedBypass: false } : {}) })
      }
    } else if (m.type === 'export-start') {
      // A fresh blob for the metadata, and the chunk files holding bytes. Only a chunked cache torrent, as the tab
      // keeps the same chunk files, and not a held one, whose blob would bring the tab's copy back in upload mode.
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const savePath = h === undefined ? undefined : savePathByHandle.get(h)
      const files = h === undefined ? null : session.files(h)
      if (h === undefined || !files || savePath === undefined || !isCacheSavePath(savePath) || holdingUpload.has(h)) {
        post({ type: 'answer', id: m.id, value: null })
        return
      }
      exporting.set(h, { running: (exporting.get(h)?.running ?? 0) + 1, until: Date.now() + EXPORT_LEASE_MS })
      const resume = await session.saveResumeData(h)
      const chunks = files.files.flatMap((file, fileIndex) =>
        file.pad ? [] : cache.chunksOf(savePath, fileIndex).map((chunk) => ({ fileIndex, chunk })))
      post({ type: 'answer', id: m.id, value: { magnet: magnetByHandle.get(h) ?? '', resume, chunkBytes: cache.chunkBytesOf(savePath), chunks } })
    } else if (m.type === 'export-chunk') {
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const savePath = h === undefined ? undefined : savePathByHandle.get(h)
      const lease = h === undefined ? undefined : exporting.get(h)
      if (!lease || savePath === undefined) throw new Error('that torrent is not being handed over')
      lease.until = Date.now() + EXPORT_LEASE_MS
      const data = await cache.readChunk(savePath, m.fileIndex, m.chunk)
      post({ type: 'answer', id: m.id, value: data }, [data.buffer])
    } else if (m.type === 'export-end') {
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const lease = h === undefined ? undefined : exporting.get(h)
      if (h === undefined || !lease) return
      lease.running -= 1
      if (!lease.running) exporting.delete(h)
    } else if (m.type === 'import-start') {
      // the row a tab shows while it copies a torrent in from the player. It also keeps the orphan sweep off the
      // directory, so the tab writes nothing before this answers.
      if (typeof m.infoHash !== 'string' || typeof m.magnet !== 'string') throw new Error('nothing to list')
      const at = Date.now()
      await upsertList({ infoHash: m.infoHash, magnet: m.magnet, savePath: cacheSavePathFor(m.infoHash), addedAt: at, lastUsedAt: at, ephemeral: false, started: true, paused: false })
      post({ type: 'answer', id: m.id, value: true })
    } else if (m.type === 'import') {
      // the blob claims only the pieces the tab checked, as libtorrent believes it without reading the files
      const ih = m.infoHash
      if (typeof ih !== 'string' || !(m.resume instanceof Uint8Array) || handles.some((x) => infoHashByHandle.get(x) === ih)) return
      const savePath = cacheSavePathFor(ih)
      await set(resumeKey(ih), m.resume)
      dropReader(session, ih)
      const h = session.addTorrentWithResume(m.resume, savePath)
      if (addFailed(h)) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); return }
      track(h, m.magnet, ih, savePath)
      needsPriorityReset.add(h)
      // the blob carries the player's own limit, a window's trickle included
      wantLimits(h, { down: 0 })
      wantStart(h)
      recovery.hold(h, Date.now())
      post({ type: 'added', handle: h, magnet: m.magnet })
    } else if (m.type === 'reserve-storage') {
      if (typeof m.infoHash === 'string' && m.infoHash) {
        if (m.on === false) reservedHashes.delete(m.infoHash)
        else reservedHashes.add(m.infoHash)
      }
    } else if (m.type === 'set-location') {
      // intent only: a page decides on the move, as it can see whether the folder is reachable now
      if (typeof m.infoHash === 'string') await patchList(m.infoHash, { saveTo: m.to === 'folder' ? 'folder' : 'browser' })
    } else if (m.type === 'relocate') {
      if (typeof m.infoHash === 'string') movesDue.set(m.infoHash, m.to === 'folder' ? 'folder' : 'browser')
      await moveUnread(session)
    } else if (m.type === 'import-list') {
      let removals: Removal[] = []
      await update<Removal[]>(REMOVED_KEY, (prev) => (removals = mergeRemovals(prev, m.removed)))
      let dropped: Persisted[] = []
      let changed = false
      const newlyPrivate: string[] = []
      let list = await changeList((prev) => {
        newlyPrivate.length = 0
        const applied = applyRemovals(prev, Array.isArray(m.list) ? m.list : [], removals)
        const { list } = applied
        dropped = prev.filter((e) => !list.includes(e))
        changed = dropped.length > 0
        const byHash = new Map(list.map((e) => [e.infoHash, e]))
        for (const e of applied.incoming) {
          if (!e || typeof e.infoHash !== 'string' || !e.magnet) continue
          const meta = syncedMetadata(e)
          const mine = byHash.get(e.infoHash)
          if (mine) {
            // This device's entry wins, as it describes this browser. Metadata only fills a gap, but for a file list
            // stored before 2026-12-23, which lacks its files' numbers in the engine's list.
            if (mine.name === undefined && meta.name !== undefined) { mine.name = meta.name; changed = true }
            if (mine.size === undefined && meta.size !== undefined) { mine.size = meta.size; changed = true }
            const numbered = (files?: Persisted['files']) => files?.some((f) => f.index !== undefined)
            if (meta.files && (!mine.files || (numbered(meta.files) && !numbered(mine.files)))) { mine.files = meta.files; changed = true }
            if (e.private === true && mine.private !== true) {
              mine.private = true
              newlyPrivate.push(mine.infoHash)
              changed = true
            }
            // The counters take the highest of each instead, as both devices add to them: a maximum survives whole-file
            // writes racing each other, where a lost one is published in full by the next.
            const merged = mergeTotals(storedTotals(mine), storedTotals(e))
            const higher = TOTAL_KEYS.filter((key) => (mine[key] ?? 0) !== merged[key])
            // each pass of an open page imports, and starting a running torrent's count over puts off its writes
            if (!higher.length) continue
            // or the next write puts a running torrent's lower totals back
            const running = handles.find((h) => infoHashByHandle.get(h) === mine.infoHash)
            if (running !== undefined) {
              totalsStored.set(running, mergeTotals(totalsOf(running), merged))
              const st = session.status(running)
              if (st) totalsAtWrite.set(running, readingOf(st))
            }
            for (const key of higher) mine[key] = merged[key]
            changed = true
            continue
          }
          // a library entry, as a cache one is device-local, with the counters the other device has of it
          const entry: Persisted = { infoHash: e.infoHash, magnet: e.magnet, savePath: e.savePath || SHARED_ROOT, addedAt: e.addedAt || Date.now(), started: false, ephemeral: false, ...meta, ...storedTotals(e), ...(e.private === true ? { private: true } : {}) }
          list.push(entry)
          byHash.set(entry.infoHash, entry)
          changed = true
        }
        return list
      })
      for (const e of dropped) await forgetStored(e.infoHash)
      const stoppedPatches = new Map<string, Partial<Persisted>>()
      for (const ih of newlyPrivate) {
        const h = handles.find((x) => infoHashByHandle.get(x) === ih)
        if (h !== undefined && session.isPrivate?.(h) !== true) {
          failReads(h, TORRENT_PAUSED)
          session.removeTorrent(h, false)
          untrack(h)
          stoppedPatches.set(ih, { started: false })
        }
      }
      if (stoppedPatches.size) {
        await patchEntries(stoppedPatches, true)
        list = await loadList()
        changed = true
      }
      if (changed) post({ type: 'list', list, synced: true })
    } else if (m.type === 'start' || m.type === 'start-many') {
      await startEntries(session, m.type === 'start' ? [m.infoHash] : Array.isArray(m.infoHashes) ? m.infoHashes : [])
    } else if (m.type === 'remove-missing') {
      if (typeof m.infoHash === 'string') {
        const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
        if (h !== undefined) { failReads(h, TORRENT_REMOVED); session.removeTorrent(h, true); untrack(h) }
        await removeFromList(m.infoHash)
      }
    } else if (m.type === 'clear-list') {
      // the payload goes too: with the list gone nothing could show those bytes, restart them or give them back
      for (const h of [...handles]) { failReads(h, TORRENT_REMOVED); session.removeTorrent(h, true); untrack(h) }
      let dropped: Persisted[] = []
      copyDue = 0
      await changeList((list) => { dropped = list; return [] })
      // the previous account's removals, which would otherwise hide the next account's torrents
      await del(REMOVED_KEY).catch(() => {})
      for (const e of dropped) await forgetStored(e.infoHash)
      post({ type: 'list', list: [], synced: true })
    } else if (m.type === 'pause') {
      setStopReason(m.handle, 'user')
      setCtrlFlag(m.handle, 'userStarted', false)
      setCtrlFlag(m.handle, 'forced', false)
      setCtrlFlag(m.handle, 'seedBypass', false)
      recovery.forget(m.handle)
      session.pauseTorrent(m.handle)
      failReads(m.handle, TORRENT_PAUSED)
      void persistResume(m.handle)
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await patchList(ih, { paused: true, resumed: false, forced: false, seedStopped: false, seedBypass: false })
    } else if (m.type === 'resume' || m.type === 'force-start') {
      const wasSeedStopped = isSeedStopped(m.handle)
      clearStopReason(m.handle)
      // a temporary one's only: a Start given while it was the person's own says nothing once it is made temporary
      const sticks = ephemeralHandles.has(m.handle)
      if (sticks) setCtrlFlag(m.handle, 'userStarted', true)
      if (wasSeedStopped || COMPLETE_STATES.has(session.status(m.handle)?.state ?? -1)) {
        setCtrlFlag(m.handle, 'seedBypass', true)
      }
      const force = m.type === 'force-start'
      setCtrlFlag(m.handle, 'forced', force)
      wantStart(m.handle)
      recovery.forget(m.handle)
      run(m.handle)
      recovery.hold(m.handle, Date.now())
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await patchList(ih, { paused: false, resumed: sticks, forced: force, seedStopped: false, seedBypass: hasSeedBypass(m.handle) })
    } else if (m.type === 'recheck') {
      // the engine forgets every piece before it hashes, so the saved blob describes a have-set that is gone
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await del(resumeKey(ih)).catch(() => {})
      // or the finished torrent would not be saved again after the check
      resumeSaved.delete(m.handle)
      failReads(m.handle, forPage.formatMessage({ id: 'torrent rechecking', defaultMessage: 'torrent rechecking' }))
      // a paused torrent is out of the only rotation that starts checks, so wantPaused goes too; neither want replaces
      // it, as forceRecheck clears the pause itself and libtorrent's queue starts the check
      clearStopReason(m.handle)
      wantPaused.delete(m.handle)
      wantStarted.delete(m.handle)
      wokenByRead.delete(m.handle)
      setCtrlFlag(m.handle, 'seedBypass', false)
      recovery.forget(m.handle)
      if (isNativeSavePath(savePathByHandle.get(m.handle))) folderUnchecked.add(m.handle)
      session.forceRecheck(m.handle)
      // forceRecheck turns auto-management on, as a resume does
      if (skipsQueue(m.handle)) session.setFlags(m.handle, 0, TORRENT_FLAG.autoManaged)
      recovery.hold(m.handle, Date.now())
      if (ih) await patchList(ih, { paused: false, seedStopped: false, seedBypass: false })
    } else if (m.type === 'retry-now') {
      recovery.retryNow(Date.now())
    } else if (m.type === 'retry') {
      recovery.retry(m.handle, Date.now())
    } else if (m.type === 'flush-resume') {
      // answered only once saved, as the page then replaces this engine: a download that just completed would keep the
      // blob of before its first piece
      await Promise.all(handles.map(saveChanged))
      if (m.id !== undefined) post({ type: 'answer', id: m.id })
    } else if (m.type === 'watch') {
      // with a read length it is a reader advancing, held to a read's re-anchor test; without one, a seek
      if (m.readLen != null) anchorSequential(m.viewer, m.handle, m.fileIndex, m.fromOffset ?? 0, m.readLen)
      else watch(m.viewer, m.handle, typeof m.fileIndex === 'number' ? m.fileIndex : (m.prepare === true ? -1 : 0), m.fromOffset ?? 0, m.held === true, m.bulk === true ? true : undefined, m.prepare === true, Array.isArray(m.needs) ? m.needs : undefined)
      pumpWhileWaiting()
    } else if (m.type === 'unwatch') {
      unwatch((viewer) => viewer === m.viewer)
      await moveUnread(session)
    } else if (m.type === 'set-flags') {
      // Not echoed: the engine refuses some combinations and drives `paused` itself, so the UI reads the flags off the
      // next status.
      setSwitches(m.handle, m.flags >>> 0, m.mask >>> 0)
      void saveChanged(m.handle)
      const ih = infoHashByHandle.get(m.handle)
      const switches = switchesByHandle.get(m.handle)
      if (ih && switches !== undefined) await patchList(ih, { switches }, true)
    } else if (m.type === 'reannounce') {
      session.forceReannounce(m.handle)
    } else if (m.type === 'add-trackers') {
      const refused = session.addTrackers(m.handle, m.urls)
      // the panel's list asks again on the next state, not up to TRACKER_POLL_MS later
      trackersPolledAt = 0
      const ih = infoHashByHandle.get(m.handle)
      const taken = (m.urls as string[]).filter((url) => !refused.includes(url))
      if (ih && taken.length) {
        await update<string[]>(addedTrackersKey(ih), (prev) => [...new Set([...prev ?? [], ...taken])]).catch(() => {})
      }
      // nothing else would, as they are no part of what tells a blob from the one before it
      void saveChanged(m.handle)
      post({ type: 'answer', id: m.id, value: refused })
    } else if (m.type === 'queue-move') {
      session.moveInQueue(m.handle, m.where)
      await keepQueueOrder(session)
    } else if (m.type === 'set-limits') {
      // stored as well as applied, as the engine's copy does not outlive the session
      const down = isLimit(m.down) ? m.down : undefined
      const up = isLimit(m.up) ? m.up : undefined
      wantLimits(m.handle, { down, up })
      const ih = infoHashByHandle.get(m.handle)
      if (ih) {
        const patch: Partial<Persisted> = {}
        if (down !== undefined) patch.downloadLimit = down
        if (up !== undefined) patch.uploadLimit = up
        if (Object.keys(patch).length) await patchList(ih, patch)
      }
    } else if (m.type === 'set-session-limits') {
      // While a worker runs it is the only writer of RATE_LIMITS_KEY, so two tabs cannot interleave a
      // read-modify-write: settings sync writes it only with no engine running. A failed write still applies the
      // limits.
      const next = {
        down: isLimit(m.down) ? m.down : sessionLimits.down,
        up: isLimit(m.up) ? m.up : sessionLimits.up,
      }
      await set(RATE_LIMITS_KEY, { ...next }).catch(() => {})
      sessionLimits = next
      session.setRateLimits({ download: next.down, upload: next.up })
      postState()
    } else if (m.type === 'set-seeding-policy') {
      const next = normalizeSeedingPolicy(m.policy)
      if (!sameSeedingPolicy(seedingPolicy, next)) {
        clearAllSeedBypass()
        const patches = new Map((await loadList()).filter((e) => e.seedBypass).map((e) => [e.infoHash, { seedBypass: false }]))
        if (patches.size) await patchEntries(patches, true).catch(() => {})
      }
      seedingPolicy = next
      await set(SEEDING_POLICY_KEY, seedingPolicy).catch(() => {})
      applySeedingPolicy()
    } else if (m.type === 'inspect') {
      const next = typeof m.handle === 'number' ? m.handle : null
      if (next !== inspecting) {
        inspecting = next
        trackersPolledAt = 0
      }
    } else if (m.type === 'torrent-detail') {
      // without `inspecting`, so an open details panel keeps its own torrent
      if (typeof m.handle !== 'number' || !handles.includes(m.handle)) {
        post({ type: 'answer', id: m.id, value: null })
      } else {
        const [peers, own] = await Promise.all([session.peers(m.handle), session.trackers(m.handle)])
        if (!handles.includes(m.handle)) {
          post({ type: 'answer', id: m.id, value: null })
        } else {
          const trackers = [...(relay ? own : own.map(notContacted)), ...webrtc?.trackers(m.handle) ?? []]
          post({ type: 'answer', id: m.id, value: { peers: plugins.mark(peers), trackers } })
        }
      }
    } else if (m.type === 'read-magnet') {
      const from = Date.now()
      const asked = magnetInfoHash(m.magnet)
      const known = asked ? (await loadList()).find((e) => sameInfoHash(e.infoHash, asked)) : undefined
      const kept = asked ? await get<Uint8Array>(torrentKey(known?.infoHash ?? asked)) : undefined
      // as Download does, since a magnet alone would announce a private torrent where its own trackers do not
      const needsFile = !kept?.byteLength && known?.private === true && handleOf(asked) === undefined
      const bytes = kept?.byteLength ? kept : asked && !needsFile ? await readMagnet(session, m.magnet, hexInfoHash(asked)) : null
      // the page no longer waits for this one, and has asked again since if its question is still open
      if (Date.now() - from > READ_LEASE_MS) return
      if (needsFile) post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
      else if (!bytes) post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) })
      post({ type: 'answer', id: m.id, value: bytes })
    } else if (m.type === 'serve') {
      plugins.serve(session, m)
    } else if (m.type === 'unwatch-owner') {
      // a viewer id starts with the id of the tab that handed it out
      unwatch((viewer) => viewer.startsWith(m.owner + ':'))
      await moveUnread(session)
    }
  } catch (err: any) {
    if (m.type === 'read') post({ type: 'read-error', id: m.id, error: String(err?.stack ?? err) })
    else if (typeof m.addId === 'string') answerAdd(m, { type: 'add-failed', message: String(err?.message ?? err) })
    // start-many was answered on arrival
    else if (ASKS.has(m.type) && m.type !== 'start-many') post({ type: 'answer', id: m.id, error: String(err?.message ?? err) })
    else post({ type: 'error', message: String(err?.stack ?? err) })
  }
}

// Commands read, modify and write one stored list across awaits, so two of them interleaving can drop an entry.
// Unqueued: add-torrent-file, whose infohash poll can take ten seconds and which looks for its handle again after it;
// reads, as playback must never wait behind a list change; read-magnet and find-files, which can take minutes; serve,
// which touches no list; and set-folders, so that a find-files sent after it looks in the folders it names.
const UNQUEUED = new Set(['read', 'cancel-read', 'add-torrent-file', 'export-chunk', 'torrent-detail', 'read-magnet', 'find-files', 'set-folders', 'set-folder', 'serve'])
let commands: Promise<void> = Promise.resolve()
const inLane = (step: () => Promise<void>) =>
  (commands = commands.then(step).catch((err) => console.error('[worker] a step of the engine failed', err)))
// a queued resume or force-start, and any watch after it on that handle, which an unqueued `read` must wait behind
const resumingCommands = new Map<number, Promise<void>>()
// reads waiting on `resumingCommands`, so `cancel-read` can drop them before they are in `readsByHandle`
const waitingReads = new Set<number>()

self.addEventListener('message', (e: MessageEvent) => {
  const m = e.data
  if (!m || typeof m !== 'object' || typeof m.type !== 'string' || !OWN.has(m.type)) return
  // ahead of every command and of an engine still starting, which may hold its port already: the page ends this worker
  // as soon as it is answered, and the relay keeps what is still open then
  if (m.type === 'close-sockets') {
    closing = true
    webrtc?.close()
    void Promise.resolve(relay?.close()).then(() => post({ type: 'answer', id: m.id }))
    return
  }
  const live = session
  if (!live) {
    if (m.type === 'read') post({ type: 'read-error', id: m.id, error: 'the engine is still starting' })
    else if (ASKS.has(m.type)) post({ type: 'answer', id: m.id, error: 'worker not initialized' })
    else post({ type: 'error', message: 'worker not initialized' })
    return
  }
  if (UNQUEUED.has(m.type)) { void handleMessage(live, m); return }
  // on arrival, as a command may wait in the queue: an engine without this command never answers
  if (m.type === 'start-many') post({ type: 'answer', id: m.id, value: true })
  if (m.type === 'clear-list') resumingCommands.clear()
  else if ((m.type === 'pause' || m.type === 'remove') && typeof m.handle === 'number') resumingCommands.delete(m.handle)
  const runCommand = commands.then(() => handleMessage(live, m))
  commands = runCommand
  if (
    typeof m.handle === 'number'
    && (m.type === 'resume' || m.type === 'force-start' || (m.type === 'watch' && resumingCommands.has(m.handle)))
  ) {
    const handle = m.handle
    resumingCommands.set(handle, runCommand)
    void runCommand.finally(() => {
      if (resumingCommands.get(handle) === runCommand) resumingCommands.delete(handle)
    })
  }
})

// before ready there will be no session at all, so the page has to be told; after it, it is one command's problem
init().catch((e: any) => post({ type: readyPosted ? 'error' : 'fatal', message: String(e?.stack ?? e) }))
