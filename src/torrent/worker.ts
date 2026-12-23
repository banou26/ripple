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
// aliased: `storage` at module scope here is the hybrid backend, and the ponyfill's is
// navigator.storage. Two different things that would otherwise want the same name.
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
  /** Accumulated across sessions, unlike the engine's own counters on `status`. See uptime.ts. */
  uptime: Uptime
  /** Of `totals`, what THIS session contributed. An engine of an older build, in another tab, sends the seconds alone. */
  sessionUptime: Totals
  /** Every counter accumulated across sessions, bytes included. See uptime.ts. */
  totals: Totals
  magnet: string
  files: TorrentFiles | null
  status: TorrentStatus | null
  bitfield: { numPieces: number, pieceLength: number, length: number, pieces: Uint8Array } | null
  recovery: RecoveryState | null
  /** `recovery`'s message is the browser refusing a write for want of room, an I/O error to the engine like any other. */
  refused?: boolean
  userPaused: boolean
  /** The watched file is bigger than the room here, so only a window of it is kept as it plays. */
  windowed: boolean
  /** Bigger than the room there would be with every other temporary film gone too, so it is never whole here. */
  tooBig?: boolean
  /** A torrent a page asked for rather than the person: its bytes are a cache. See `Persisted.ephemeral`. */
  ephemeral: boolean
  /**
   * Completed downloads per the trackers, the highest any of them reports, or -1 when none has. Asked
   * for only while the torrent has a viewer. A UDP tracker never sends it.
   */
  swarmDownloads: number
  /**
   * Since when this torrent has been downloading with nobody connected, as `Date.now()` of the engine. Absent
   * while it has a peer, and while it is not looking for one. The engine keeps looking either way.
   */
  noPeersSince?: number
  /**
   * Since when this torrent has been downloading with connected peers that collectively lack at least
   * one wanted piece, as `Date.now()` of the engine. Absent once a seeder or missing pieces arrive.
   */
  unavailableSince?: number
}

/**
 * The per-peer and per-tracker detail for ONE torrent, and only while something is looking at it.
 *
 * Deliberately not part of {@link TorrentSnapshot}. A library of thirty torrents with forty peers
 * each would put twelve hundred rows through the message channel twice a second, all to render one
 * panel that is usually closed. So the panel names its subject with `inspect` and the engine
 * computes this for that torrent alone; `inspect(null)` when it closes, and the cost goes back to
 * nothing.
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

/**
 * The handle a created torrent is read from. WRITTEN AND READ BY THE PAGE, never by this worker.
 *
 * Named here because `removeFromList` has to delete it, and a key that only one side knows about is
 * a key that outlives the thing it belongs to: a stale handle in IndexedDB holds a permission
 * reference to a folder for a torrent nobody has any more.
 */
const sourceKey = (ih: string) => 'ripple:source:' + ih
/**
 * The trackers the person added to a torrent, for applyEntry to give back: a move deletes the resume data that carries
 * them, and a created torrent never has any. Never in the synced list: a tracker url can carry a private passkey.
 */
const addedTrackersKey = (ih: string) => 'ripple:trackers:' + ih
// started === false is a torrent synced from another device and NOT added to the session; both flags are device-local and deliberately left out of the cloud backup
// absent or true means active here; paused === true is a pause the user asked for, kept across reloads so auto-recovery never restarts a torrent stopped on purpose
// ephemeral === true is a torrent the PLAYER asked for rather than the user: its bytes are a cache the engine may reclaim, and only those are ever auto-deleted
// lastUsedAt orders that cache. It is device-local too, and written without broadcasting the list, or every playback would schedule a cloud backup write
export type { Persisted }
/** Where inbound peers can reach this session, if anywhere. Re-exported so the UI can read it. */
export type { Reachability }
/** The rows a detail panel draws. Re-exported for the same reason. */
export type { PeerInfo, TrackerInfo }

/** The page names the worker `direct` when the VPN is off: no relay behind the engine, every peer a WebRTC one. */
const transport: EngineTransport = WEBRTC_PEERS && self.name === 'direct' ? 'direct' : 'relay'
/** Every socket this engine opens at the relay, so that all of them can be closed before the worker is ended. */
const relay = transport === 'relay' ? relaySockets() : null

let session: Session | null = null
let webrtc: WebrtcPeers | null = null
const plugins = pluginPeers()
let storage: MeasurableStorage | null = null
/*
 * What downloads the person keeps may grow browser storage by, as the last budget pass measured it, against every
 * write's growth since: one write into a sparse file can take gigabytes. A temporary torrent's is never refused.
 */
let kept = { room: Infinity, grownAt: 0 }
let grown = 0
const admit: Admit = (id, growth) => {
  const refused = grown - kept.grownAt + growth > kept.room
    && handles.some((h) => !ephemeralHandles.has(h) && session?.files(h)?.storageIndex === id)
  if (!refused) grown += growth
  return !refused
}
// a build-time knob, for the end to end test of a file bigger than a small room
const cache = createChunkedStorage(Number(import.meta.env.VITE_RIPPLE_CHUNK_BYTES) || undefined, admit)
/**
 * The directories the user granted, as handed over by a page, the one new films go to first.
 *
 * The engine reads a folder-backed torrent's files through these, so they have to live where the engine
 * does. A File System Access grant belongs to a realm, and the tab that owns the engine is not
 * necessarily the tab the user clicked Allow in, so they are pushed IN by whichever page has
 * permitted handles rather than restored here. None is an ordinary state, not a fault: a grant is
 * per session and comes back needing a gesture after every reload.
 */
let folders: readonly FileSystemDirectoryHandle[] = []
/** While the browser has yet to allow a folder or a found file again: a file that is in none of `folders` may be there. */
let waiting = true
/** The files found elsewhere than at their path in a folder, by the torrent's save path. */
const placesByPath = new Map<string, Places>()
/** `writtenKey` of each torrent in a folder, and the same of each one made here, by its save path. */
const writtenByPath = new Map<string, Record<number, number>>()
/**
 * The files each created torrent is served from, keyed by its save path, one handle per fileIndex.
 *
 * Kept here rather than in the storage backend for the same reason `folders` is: a handle
 * arrives in a message and the backend is built once, before any of them exist. `hybrid-storage.ts`
 * explains at length why these are indexed rather than resolved by path.
 *
 * Not persisted from this side. The page owns the durable copy, because regaining a lapsed grant
 * needs a user gesture and a worker has none.
 */
/**
 * Per created torrent, one entry per file in the TORRENT's order, `null` at every pad file.
 *
 * The nulls hold their positions rather than being filtered out. libtorrent indexes a read by
 * position in its own file list, which carries the pads a hybrid or v2 torrent inserts, so a dense
 * array of real handles would serve one file's bytes for another from the first pad onward, with
 * nothing reporting an error and every piece failing.
 */
const sourceHandles = new Map<string, (SourceRef | null)[]>()
let readyPosted = false
const handles: number[] = []
const magnetByHandle = new Map<number, string>()
const infoHashByHandle = new Map<number, string>()
const savePathByHandle = new Map<number, string>()
// What the blob last written for each handle was taken from, so a torrent with nothing new to say, finished, paused or
// finding nobody, is not written again. See the pump for why its pause is part of that.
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
/*
 * What Ripple wants the engine's pause flag to be, for torrents whose state it has to see first.
 *
 * A pause waits for the torrent's check to end, as it would stop the check where it is. A start
 * waits for the state the restore brought back, because a resume blob carries libtorrent's
 * `paused` flag and restores it on add: without `wantStarted`, a torrent that was paused when its
 * blob was written comes back stopped with nothing in Ripple recording that it should be, and ten
 * seconds later `recovery` reads that as a failure. The library entry is the record of what the
 * user chose, so it is what decides here and the blob never does.
 */
const wantPaused = new Set<number>()
const wantStarted = new Set<number>()
// the two are opposites, so recording one always withdraws the other
const wantPause = (h: number) => { wantStarted.delete(h); wantPaused.add(h) }
const wantStart = (h: number) => { wantPaused.delete(h); wantStarted.add(h) }
const resumeRetry = new Map<number, { tries: number, at: number }>()
const noPeersSince = new Map<number, number>()
const unavailableSince = new Map<number, number>()
// with no relay, a torrent that finds no WebRTC peer is ordinary, and kicking it only tells its trackers stopped
const recovery = createRecoveryTracker(transport === 'relay')

// the engine's -1 (empty input) and -2 (unparseable magnet or torrent file) come back widened to the top of the unsigned range; real handles count up from 1
const addFailed = (handle: number) => handle >= 0xFFFFFF00
const NOT_ADDED = -2 >>> 0

/** Every magnet handed to the engine, typed, stored or synced. One naming two torrents gets the engine's own -2, not the last of them. */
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
      // left out while it has nothing to say: this rides every beat, for every torrent
      ...(tooBig.has(h) ? { tooBig: true } : {}),
      ...(stopped?.message && files && storage?.refusedFile(files.storageIndex) !== undefined ? { refused: true } : {}),
      ...(noPeersSince.has(h) ? { noPeersSince: noPeersSince.get(h) } : {}),
      ...(unavailableSince.has(h) ? { unavailableSince: unavailableSince.get(h) } : {}),
      swarmDownloads: Math.max(-1, ...(session?.lastTrackers(h).map((t) => t.downloaded) ?? [])),
      uptime: totals,
      // and what this session put into them, so the panel can read "total (x this session)"
      sessionUptime: sessionUptimeOf(h),
      // the accumulated byte counters, for the same reason the seconds are accumulated: libtorrent's
      // own survive only in a resume blob a finished torrent stops being given
      totals,
    }
  })

/*
 * What this session has added, sent alongside the total so the panel can show both.
 *
 * NO_TOTALS before the torrent has been added, which is honest rather than a placeholder: with no
 * reading at add time there is no delta to take, and the engine's own figure is not the answer
 * because a resume blob may have restored counts that belong to earlier sessions.
 */
const sessionUptimeOf = (h: number) => {
  const now = session?.status(h)
  const atAdd = uptimeAtAdd.get(h)
  return now && atAdd ? sessionTotals(atAdd, readingOf(now)) : NO_TOTALS
}

const loadList = async (): Promise<Persisted[]> => (await get(LIST_KEY)) ?? []

/*
 * Chrome keeps a value over 64 KB, which the list is from about 150 torrents on, in a file of its own, and can lose that
 * file in a power cut. Every read of it then fails for good, and an `update` of it never ends, but it can be written anew
 * (Chromium 149). So the list has a copy.
 */
const LIST_COPY_KEY = `${LIST_KEY}:copy`
const LIST_COPY_MS = 10 * 60_000
let copyDue = 0

/** The list at the start, or its copy in its place when the browser cannot read it. */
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

// the rule itself is in library.ts, where it can be tested: every field of it decides something the
// user can lose. `over` lands after it, for a save path the merge would keep.
const upsertList = async (entry: Persisted, over?: Partial<Persisted>) => {
  // after its last removal, which a clock that was ahead can have dated later than now: see Removal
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

// `quiet` skips the broadcast: a lastUsedAt touch changes nothing any tab renders, and every `list`
// message arms a debounced cloud backup write
const patchEntries = async (patches: ReadonlyMap<string, Partial<Persisted>>, quiet = false) => {
  const list = await changeList((list) => list.map((e) => ({ ...e, ...patches.get(e.infoHash) })))
  if (!quiet) post({ type: 'list', list })
}
const patchList = (ih: string, patch: Partial<Persisted>, quiet = false) => patchEntries(new Map([[ih, patch]]), quiet)

/**
 * Every pump goes through here. Of what it hands out, only who sent wrong bytes is heard: every other failure worth
 * acting on arrives attributed on the status.
 */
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
/** For a torrent that leaves the folder: where its files were, and when they were written. */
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
  // out of the copy too
  copyDue = 0
  let addedAt = 0
  const list = await changeList((list) => {
    addedAt = list.find((e) => e.infoHash === ih)?.addedAt ?? 0
    return list.filter((e) => e.infoHash !== ih)
  })
  // for the cloud backup to carry, or its next write puts the entry straight back: see Removal. Not dated before the add,
  // which a clock that was ahead can have dated later than now
  await update<Removal[]>(REMOVED_KEY, (prev) => mergeRemovals(prev, [{ infoHash: ih, removedAt: Math.max(Date.now(), addedAt) }]))
  await forgetStored(ih)
  post({ type: 'list', list })
}

// Torrents the player asked for rather than the user. Their bytes are the cache the budget pass
// reclaims from, and they are the only ones it will ever delete.
const ephemeralHandles = new Set<number>()
const COMPLETE_STATES = new Set([4, 5])
let seedingPolicy: SeedingPolicy = DEFAULT_SEEDING_POLICY
const skipsQueue = (h: number) => isForced(h) || isWatchedPastQueue(h)
// `resumeTorrent` turns auto-management back on, which hands the torrent straight back to the queue
const run = (h: number) => {
  if (skipsQueue(h)) session?.setFlags(h, 0, TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged)
  else session?.resumeTorrent(h)
}
// When a torrent last served a read made without a viewer. The library's save to disk and zip and
// the auto-save folder mirror read that way, so a viewer check alone would call them idle and delete
// the file out from under them mid-copy. A read under a viewer is held by that viewer's claim, and a
// player that has let its film go must not keep it from the release opened next.
const lastReadAt = new Map<number, number>()
// Parked torrents a read woke, as the library's Save of a file not wholly on disk does, which nothing
// else parks again. The pump does, unless one is watched, once no read waits for somebody and none
// without a viewer has come for PARK_AFTER_READ_MS: a save asks for its next chunk within moments of
// the last, and for a failed one again within 3 s.
const wokenByRead = new Set<number>()
const PARK_AFTER_READ_MS = 5_000
// Waiting to have their one top-level name written into the list, which needs the file layout.
const needsRootEntry = new Set<number>()


// The torrent a detail panel is showing, or null when none is. See TorrentDetail for why this is
// scoped to one rather than computed for the whole library.
let inspecting: number | null = null
let trackersPolledAt = 0
// Trackers move on the announce interval, which is minutes, so re-asking twice a second would be
// pure waste. Peers ride the ordinary 500ms broadcast because they genuinely change that fast.
const TRACKER_POLL_MS = 5_000
// what the inspected torrent takes in browser storage, measured on that poll: a measure reads every file with no handle open
let inspectedBytes: { handle: number, bytes: number | null } | null = null
// The same for every WATCHED torrent, for the player's download count. Not through `inspect`, which
// has one subject per engine and belongs to the library's detail panel, possibly in another tab.
let swarmPolledAt = 0

/**
 * How often every torrent is asked for its peer list, for the live inbound count on the strip.
 *
 * Not the 500ms broadcast, which is what the INSPECTED torrent's peers ride. This asks every torrent
 * in the library, and a peer list is fifteen fields per peer: a library of thirty torrents with forty
 * peers each is over a thousand records crossing the wasm boundary per pass, to produce two small
 * integers. Two seconds is far inside how fast anybody reads a strip cell, and the last answer is
 * held between polls so the number never blinks.
 *
 * `peers()` posts a request and the answer lands with the next alert pump, so this is a post per
 * torrent rather than a synchronous read; `lastPeers` below reads whatever arrived.
 */
const PEER_POLL_MS = 2_000
let peersPolledAt = 0
let inboundNow = NO_INBOUND
// the nodes the DHT knows, 0 while it is off, read once a second for the strip
let dhtNodes = 0
let dhtReadAt = 0

// a pack of many thousand files takes longer to measure than the poll, so a torrent is never measured twice at once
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
 * The detail for the inspected torrent, or null.
 *
 * The engine's peers() and trackers() are asynchronous: they post a request and the answer lands
 * with the next alert pump, because the synchronous getters underneath are sync_calls on an
 * io_context that only this thread ticks and would deadlock. So this asks and does NOT wait, then
 * reads the last answer that arrived. The panel runs one broadcast behind, which at 500ms nobody
 * can see, and the alternative is blocking the tick loop on a round trip through itself.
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

// With no relay nothing reaches libtorrent's own trackers: each ask fails at once on the offline host, which says
// nothing about the tracker, so the row says it was not contacted.
const notContacted = (tracker: TrackerInfo): TrackerInfo => ({ ...tracker, message: '', fails: -1, updating: false, nextAnnounceIn: -1 })

// Every state message is built here: the page reads a missing `detail` as none, which empties an open detail
// panel for an update.
const postState = () => {
  const detail = inspectDetail(Date.now())
  post({
    type: 'state', torrents: snapshot(), transport, reachable: session!.reachable(), inboundNow, dhtNodes,
    detail, rateLimits: { ...sessionLimits },
  }, detail?.availability ? [detail.availability.buffer] : [])
}

/** Looks for WebRTC peers once a torrent is to run. Behind the relay that takes a 1 MB file, a socket and a connection. */
const findWebrtcPeers = () => {
  if (!WEBRTC_PEERS || webrtc || closing || !session || !(reading.size || handles.some((h) => !isStoppedOnPurpose(h)))) return
  webrtc = relay ? relayPeers(session, relay) : directPeers(session, post)
}

/** The names this torrent occupies directly inside its save path. Empty until the layout lands. */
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

/** The torrent that runs under an infohash, whichever way each of them is spelled. */
const handleOf = (ih: string | null | undefined): number | undefined =>
  handles.find((h) => sameInfoHash(infoHashByHandle.get(h), ih))

// A read or a viewer means someone wants these bytes now, so an idle-paused cache torrent goes back
// to work. Without this a paused torrent would park a read on pieces that can never arrive.
const wake = (h: number, stopped: StopReason = 'cache-idle') => {
  if (!clearStopReason(h, stopped)) return
  wantStart(h)
  session?.resumeTorrent(h)
  recovery.hold(h, Date.now())
}

// Piece priorities ride along inside resume data, so a torrent whose resume was saved while a file
// was being streamed comes back with every other file still skipped. Put them back to default once
// the layout lands, unless a viewer got there first and already planned a window.
const needsPriorityReset = new Set<number>()
// Held adds, in upload mode from the add until the pass above parks them. Without it libtorrent asks
// a webseed for 16 MiB ranges within about 50 ms of the metadata, up to a pump before that pass: 1 to
// 7 MB sent by a webseed paced like one behind the relay, measured on the swarm rig 2026-11-14.
const holdingUpload = new Set<number>()
// After the park's pause and before its save: out of upload mode, a running torrent with its layout
// asks for pieces at once, and a blob saved in upload mode brings it back stuck on the next load.
const releaseHold = (h: number) => {
  if (holdingUpload.delete(h)) session?.setFlags(h, 0, TORRENT_FLAG.uploadMode)
}
/*
 * Folder torrents whose files are to be looked for: restored, checked again, or with a read that found no file. The
 * engine trusts a saved state without asking the storage (`no_verify_files`), so one whose files were deleted outside
 * Ripple came back seeding at progress 1 (libtorrent-wasm 0.3.28, node, 2026-11-16), a check stops at a file it cannot
 * read, and a running one stays at 100% while each request of a peer is refused (0.3.37, node, 2026-12-23).
 */
const folderUnchecked = new Set<number>()
/** Those with a read that found no file, checked whole again even when it is back: another may have taken its name. */
const lost = new Set<number>()
/**
 * When a read may have a torrent looked for again that was left as it was, as a folder refused to be read. A peer asks for
 * it many times a second, and each look goes through every file of the other folders.
 */
const nextLook = new Map<number, number>()
const LOOK_AGAIN_MS = 10 * 60_000

/**
 * What each torrent's piece priorities should be when nobody is watching it.
 *
 * Kept here AND in the list entry, because the engine's copy does not survive: `applyViewing` calls
 * `clearStreamWindow` for any torrent with no viewers, which fills the whole map with normal, and
 * that runs on restore too. A selection living only in libtorrent's head was therefore undone by the
 * next reload, quietly turning "just this subtitle" back into the whole torrent.
 */
const planByHandle = new Map<number, { wanted?: number[], firstLast?: boolean }>()

/**
 * The session-wide ceilings currently in force, and the only record of them that exists.
 *
 * The engine cannot be asked. `Session.setRateLimits` is write-only by construction, because the
 * matching getters are sync calls into an io_context that only runs inside a tick, so asking from
 * here would block the thread that has to tick for the answer. Anything the UI shows is derived from
 * this object, never from the engine.
 *
 * Owned by the WORKER rather than pushed down by a page, and that is what makes it survive. The
 * engine moves between tabs, and a setting a page pushes down reaches only the engine running at
 * the time, so every page would have to offer it again to each new engine, as `setFolders` is
 * offered. Reading this out of IndexedDB in the worker ties its lifetime to the session's by
 * construction, so there is no window in which an engine is running without the limits the user
 * chose, whichever tab happens to be hosting it and whether or not that tab has a settings screen at
 * all. A `/watch` tab has none.
 */
let sessionLimits: RateLimits = { down: 0, up: 0 }

// Per-torrent ceilings, kept because the engine's limits are write-only and a trickle or prepare cap sits on top of them.
const limitsByHandle = new Map<number, { down?: number, up?: number }>()
// The switches the person turned on in each torrent's options, as libtorrent's flags.
const switchesByHandle = new Map<number, number>()
const PREPARE_BYTES_PER_SECOND = 128 * 1024
const prepareCap = new Map<number, number>()

/**
 * How often the accumulated counters are allowed to reach the cloud.
 *
 * Not a display cadence: the numbers on screen come from the snapshot twice a second either way.
 * This only decides how often a whole-library upload is armed on behalf of figures that changed
 * without anything else changing. See the broadcast at the end of the persist loop.
 */
const COUNTER_BROADCAST_MS = 5 * 60_000
let lastCounterBroadcast = 0

/** What the engine's counters read as each torrent joined, which is where its share of this session is counted from. */
const uptimeAtAdd = new Map<number, Totals>()
/** The lifetime totals last written for each torrent, and what the engine read then: a total is the first plus what came since. */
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

/** What an entry has stored, in the accumulator's shape. Absent fields are zero, not unknown. */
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

/**
 * Remember what this torrent should be held to, and apply it.
 *
 * Merged field by field rather than by spreading the pair, because a spread carries an explicit
 * `undefined` over the top of a real value: changing only the upload ceiling would quietly forget
 * the download one this map was holding.
 */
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

/** Turn a torrent's switches on or off, and remember the ones its entry keeps. */
const setSwitches = (h: number, flags: number, mask: number) => {
  session?.setFlags(h, flags, mask)
  const kept = mask & (TORRENT_FLAG.sequentialDownload | TORRENT_FLAG.disableDht | TORRENT_FLAG.disablePex | TORRENT_FLAG.superSeeding)
  if (kept) switchesByHandle.set(h, ((switchesByHandle.get(h) ?? 0) & ~kept) | (flags & kept))
}

/**
 * Give a torrent just added what its entry holds of the last time: its lifetime totals and what the person chose for
 * it. The engine forgets both with the torrent, and a saved state brings back only a part.
 */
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

// one attempt is short enough that a plan that starved a read gets rewritten quickly; the longest
// read, (18 + 20) attempts, stays under the caller's own 240s ceiling in client.ts
const READ_ATTEMPT_MS = 6_000
const READ_ATTEMPTS = 18
// attempts that end while the engine's sockets are being reopened, not counted in READ_ATTEMPTS
const READ_RECONNECTING_ATTEMPTS = 20
const healing = (s: Session) => s.reachable().listeners?.some((l) => l.healing) === true
// How many of a stalled read's missing pieces get taken back from their peers per attempt. A read
// covers a handful of pieces at the sizes that occur in the wild, so this is a bound for the small-
// piece case rather than a policy; anything past it is left alone and named in the stall message.
const CANCEL_PER_STALL = 16

// why a read failed, which the download page shows the viewer after "The download stopped:"
const TORRENT_REMOVED = forPage.formatMessage({ id: 'torrent removed', defaultMessage: 'torrent removed' })
const TORRENT_PAUSED = forPage.formatMessage({ id: 'torrent paused', defaultMessage: 'torrent paused' })

// the reads waiting on each torrent, by id, with the bytes each one asked for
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
 * Makes a save path's directory in OPFS when it is not there. A magnet has none until its first write, and
 * the restore reads a resume blob with no directory behind it as storage the browser cleared (`opfsHasData`):
 * it stopped a torrent that had found nobody yet at the next start of an engine, which a change of the VPN is.
 */
const ensureSavePath = async (savePath: string | undefined) => {
  if (!savePath || isGrantedSavePath(savePath)) return
  let dir = await navigator.storage.getDirectory()
  for (const segment of savePath.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(segment, { create: true })
}

/**
 * Keeps a .torrent for a torrent added by magnet, from the info dictionary its resume data carries, so a move, a
 * Download on another device and Save .torrent need no peer to send the metadata. Never over a file already kept,
 * which may be the one the torrent was added from, with trackers a rebuild cannot know.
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
 * The magnets a page asks a person about, by hex infohash. A `reader` is the torrent that fetches the metadata of one
 * nothing else runs: it is in the session and in none of the maps above, so no list, state, save or budget has it.
 */
type Reading = { until: number, file?: Promise<Uint8Array | null>, reader?: number }
const reading = new Map<string, Reading>()
// longer than the page waits for one answer, as it asks again for as long as its question is open
const READ_LEASE_MS = 130_000

/**
 * Before every add. The engine holds one torrent per hash, so the add would get the reader, which never asks for a
 * piece. The question is then answered from the torrent added.
 */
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
// Firefox shares temporary quota between OPFS and IndexedDB, and closes the IDB connection after a
// QuotaExceededError abort so the next write before `onclose` clears idb-keyval's handle throws InvalidStateError.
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

// saveResumeData gives up after 8s, longer than the loops that call this, so a second snapshot must not stack on the first
const resumeInFlight = new Map<number, Promise<ResumeResult>>()
const persistResume = async (h: number): Promise<ResumeResult> => {
  const ih = infoHashByHandle.get(h)
  if (!ih || !session || resumeInFlight.has(h)) return 'failed'
  /*
   * A created torrent never gets a resume blob.
   *
   * It has nothing to remember: it holds every byte from the moment it is added, and the have-set is
   * rediscovered by hashing the source, which is reads alone. What a blob WOULD carry is a paused
   * flag and a piece map describing somebody's own files, and both are liabilities. The restore path
   * for one of these is a fresh add behind a fresh permission grant, so a blob could only ever be
   * consulted in the one case it must not be: after the source moved.
   */
  if (isSourceSavePath(savePathByHandle.get(h))) return 'failed'
  /*
   * Nor a torrent mid-check. libtorrent then writes only the pieces it has checked so far, none at all
   * before the check starts or while it checks resume data, and the restore trusts the blob without
   * hashing (`no_verify_files`): a torrent paused before its check came back owning nothing, and its
   * Resume downloaded from zero. The blob from before the check stays, and with none the next load checks.
   */
  const st = session.status(h)
  // Nor one the engine has not reported on, which may not have started its check: a save asked with the
  // add of a .torrent whose files were on disk held none of its 16 pieces (libtorrent-wasm, node, 2026-11-15).
  if (!st || CHECKING_STATES.has(st.state)) return 'failed'
  // Nor a held add still in upload mode, as a page closing before the park flushes it: the blob
  // would bring upload mode back on the next load, where nothing clears it.
  if (holdingUpload.has(h)) return 'failed'
  const from = savedFrom(st)
  const saving = (async (): Promise<ResumeResult> => {
    try {
      const blob = await session.saveResumeData(h)
      // a snapshot that lands after the torrent was given up describes files that no longer exist,
      // and the next reload would restore a have-set the disk cannot back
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
// for a change to be saved: a save under way was asked before it, and a second one is refused while that one runs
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
 * `held` is a claim on the TORRENT without a claim on its bytes.
 *
 * A download page registers one for as long as it is open, so the budget pass can see that somebody
 * has this torrent in front of them, while the priority map and the idle pause still behave as
 * though nobody is watching. Without it the page's own torrent becomes an ordinary eviction
 * candidate fifteen seconds after it is added, and evicting it untracks the handle, which the page
 * cannot come back from: its add runs once per magnet and the row it was showing simply stops
 * existing.
 */
/**
 * `bulk` marks a claim that wants THROUGHPUT rather than low latency: a save to disk or a zip, as
 * opposed to playback. It decides whether this torrent gets piece deadlines, and that is worth far
 * more than it sounds. A deadline enlists libtorrent's time-critical rescue, which races several
 * peers for the same block and discards every copy that loses. MEASURED 2026-09-02 on a 1446 MB
 * torrent through the download page: 879 MB wasted and 1.617x the payload fetched with deadlines,
 * 8 MB and 1.011x without, the latter being exactly what the same torrent costs as a library add.
 * On a metered relay the user pays for both copies.
 */
/**
 * `prepare` marks the file an embedder expects to play next: only its head and last `READ_SIZE` are
 * wanted (`deadlines: false`). A prepare on a separate torrent activates at once under a steady
 * `prepareCap` (`PREPARE_BYTES_PER_SECOND`) while active players are still downloading, and uncaps
 * once every active player holds its remaining bytes (`playersHeld()`). A prepare inside a playing
 * torrent still waits for `playersHeld()` before adding bands alongside it.
 */
/**
 * `needs` names the files a save has yet to read, in its order. It reads each once, so one it has written may give its
 * room to those to come; a bulk claim without it keeps the whole torrent.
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
// torrents owed a budget pass with the layout known: one a first viewer claims, so the cache is given
// up before the tail write the stream plan asks for alongside the head, and one a new player claim joins
// while files it left could give room, as Stub's move to the next episode beside the one it prepared
// makes, so they give it now rather than at the next pass
const newlyWatched = new Set<number>()
// the layout arrives with the torrent-ready record, later than the first watch, so a plan that
// could not be built yet is retried from the pump instead of being dropped
const pendingViewing = new Set<number>()

/**
 * The window over each watched cache file bigger than the room a known ceiling leaves it
 * (`window-plan.ts`). Absent means the whole file is wanted, as for any other torrent.
 */
type Windowed = WindowPlan & { fileIndex: number, file: FileGeometry, chunkBytes: number }
const windows = new Map<number, Windowed>()
// what each watched cache file may take on disk, from the last budget pass, while the ceiling is known
const roomByHandle = new Map<number, number>()
// torrents whose watched file that pass found bigger than all the room it could make
const tooBig = new Set<number>()
// torrents whose unwatched files the last budget pass gave up, for a watched file short of room
const giving = new Set<number>()
const trickling = new Set<number>()
/**
 * The usage a pass read after the browser first refused a temporary film's write: the real ceiling from then on, so a
 * watched film is windowed into it, a batch's left episodes are given back, and the downloads the person keeps are held
 * to it. No stated figure is a ceiling before that: Brave states a fixed 2 GiB and refuses nothing past it, and Chrome
 * with StaticStorageQuota states a headroom that never moves (2026-12-05). The limit is never taken under the usage,
 * as writes can still land past it, and it holds until a new session.
 */
let refusedCeiling: number | undefined
// whether the ceiling is known, so a watched cache file is windowed and left-behind drops run
const bounded = () => refusedCeiling !== undefined
// whether downloads the person keeps are held short of the reserve: once a refusal shows the ceiling on any browser,
// and from the start on Firefox, whose stated quota is a real fixed limit (APP-1300)
const keptBounded = () => bounded() || isFirefox()
// the last estimate, and the cache's own count when it was read, for the room left between passes
let lastMeasured: { space: Space, footprint: number } | null = null

/**
 * The pieces of one file that something is reading now: every viewer's head and every read waiting.
 * A window plans around one reader, and these keep the others from having their chunks dropped and
 * their requests taken back under them.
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
 * Cache torrents the player is handing to Ripple's own tab: how many handovers are running, and until
 * when. While one is, its window gives back no chunk and forgets no slack, so what a tab was offered
 * is still there to send. A lease rather than a flag: every chunk read renews it, and a page gone
 * mid-copy lets it lapse. Counted, because two tabs can take the same torrent at once.
 */
const EXPORT_LEASE_MS = 30_000
const exporting = new Map<number, { running: number, until: number }>()
const exported = (h: number) => (exporting.get(h)?.until ?? 0) > Date.now()

// never while a read waits: a piece it is waiting on would arrive at the trickle's rate, and the
// stall rescue takes its requests back every attempt, so it would never arrive at all
const trickle = (h: number) => {
  const w = windows.get(h)
  const on = !!w && !waitedOn(h) && shouldTrickle(allHeld(h, w.ahead), roomLeft(), w.chunkBytes)
  if (on === trickling.has(h)) return
  if (on) trickling.add(h); else trickling.delete(h)
  session?.setDownloadLimit(h, downloadLimitOf(h) ?? 0)
}

/**
 * Forget the slack again before it is all held, since a torrent with no wanted piece missing finishes
 * and drops its seeds, and a seek then waits for peers again (28 to 34 s measured on the local swarm,
 * libtorrent-wasm, 2026-10-19). Its bytes stay where they are; only the engine's claim goes. The
 * window can also be planned over data already downloaded, which is how a slack starts out held.
 *
 * At half, as the trickle holds back nothing while a read waits: at 14 MB/s the last pieces of a slack of
 * 64 MiB came in between two passes, and the only peer was gone for a minute (a private window, 2026-12-23).
 *
 * Not on a torrent that holds every piece (libtorrent's seeding, 5): a seek there waits on no peer, and since
 * libtorrent-wasm 0.3.36 a seed forgets pieces too, which would fetch again the bytes it has.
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

// a cache torrent nothing writes a file of but the claimed ones: a held claim, a bulk one that names no files, or a
// stored plan no save is at, is a download page still wanting the others
const onlyViewed = (h: number) => isCacheSavePath(savePathByHandle.get(h)) && ephemeralHandles.has(h)
  && claimsOn(h).every((v) => !v.held && (!v.bulk || v.needs))
  && (claimsOn(h).some((v) => v.needs) || planIsDefault(planByHandle.get(h) ?? {}))

/**
 * The chunks of a watched cache torrent's files that no claim is on, as an episode left for the next one in a batch, or
 * one already in the zip being saved.
 * A piece can span two files, so a chunk with a piece reaching into a claimed file or a read in flight stays.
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

// how soon a drop that found a piece in flight, or a save already running, tries again
const DROP_RETRY_MS = 1_000
const dropsRunning = new Set<number>()
const dropsAgain = new Set<number>()
/**
 * Give back the chunks of a windowed file that its window no longer keeps.
 *
 * A film that holds every piece gives them back too, since libtorrent-wasm 0.3.36 forgets a seed's pieces: no chunk
 * dropped has a piece the window or a claim wants, so none is fetched again while the plan stands.
 *
 * In this order, because a restore trusts the resume blob without checking the files: the engine
 * forgets each chunk's pieces (a chunk with a piece in flight waits for the next pass), the blob is
 * saved without them, and only then, in one synchronous step per chunk, the pieces are forgotten
 * again and the chunk deleted if none of them came back. A read can bring one back in between, and
 * only the engine's answer can say so: the bitfield here lags it by several pieces.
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
 * Each file left out whose last piece a chosen file shares keeps its tail in a parts file (`cutFile`), so the writes
 * of that piece are not charged the file's whole extent. Only in a torrent's own directory in browser storage.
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
 * Delete the bytes of each file in `deleting` that no chosen or watched file shares, in `dropOutside`'s order: the
 * engine forgets the file's own pieces, the resume blob is saved without them, they are forgotten again, and only
 * then do the bytes go. A file a player or a read is on, a torrent handed to a tab, a piece in flight or a check
 * waits for the next pass.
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

/**
 * Write this torrent's own priorities over whatever the engine holds, the ordinary map included: a plan back to every
 * file has to undo the skips the one before it wrote.
 *
 * The layout is required rather than waited for: with no file list there are no piece ranges to compute, and
 * `needsPriorityReset` brings the handle back once the metadata lands.
 */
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

/**
 * The person's choice of files, stored as well as applied, and that is the point rather than bookkeeping: the engine's
 * copy is overwritten by clearStreamWindow on the next restore, so a selection kept only there is undone by a reload
 * with nothing on screen to say so. A file it wants again is no longer deleted.
 */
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

/**
 * The claims that are actually asking for bytes.
 *
 * A held claim keeps the torrent alive without wanting any of it, so every priority and pause
 * decision is made from these alone and a page that is only holding reads exactly like no page at
 * all. Anything asking "is this torrent in front of somebody", the eviction pass above, reads
 * `viewers` instead, which is the whole point of the distinction.
 */
const activeViewers = (h: number): Viewer[] => {
  const watching = viewers.get(h)
  if (!watching) return []
  const allowPrepare = preparing || separatePrepare(h)
  return [...watching.values()].filter((v) => !v.held && (!v.prepare || allowPrepare))
}

// torrents whose first viewer still waits on its first read's pieces
const headFirst = new Set<number>()

/**
 * The pieces a first watch's first read covers, while they are not all in, and null for any other plan. Until they
 * are in, the band is exactly those pieces: libtorrent picks top-priority pieces in shuffled order, and the band's
 * last piece came in before the first read's own in nearly every first watch on the swarm rig (2026-11-17).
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

// the band's last piece joins a first watch's plan the moment its first read's pieces are in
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
    // Closed ephemeral torrents stay parked in cache-idle and must never be woken by a policy edit.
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

// Look back one MiB for the index. Skip the extra request if even one piece is larger.
const MATROSKA_TAIL_BYTES = 1024 * 1024

const applyViewing = (h: number) => {
  if (!session) return
  // a handle the engine no longer has is not a torrent with no viewers, it is not a torrent at all;
  // parking it in pendingViewing would retry it on every pump for the life of the session
  if (!handles.includes(h)) { viewers.delete(h); pendingViewing.delete(h); return }
  const active = activeViewers(h)
  if (!active.length) {
    headFirst.delete(h)
    // before the park below, which would otherwise be undone: the queue starts a paused torrent it manages
    if (setCtrlFlag(h, 'watchedPastQueue', false) && !isForced(h) && !isStoppedOnPurpose(h)) {
      session.setFlags(h, TORRENT_FLAG.autoManaged, TORRENT_FLAG.autoManaged)
    }
    // Wait for the file layout before resetting priorities and parking: `prioritizePieces` sizes
    // `new Uint8Array(layout.numPieces)` from it, and a paused torrent connects to nobody.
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
      // Wait for checking to finish before parking so we never freeze an incomplete piece-check state.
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
  // Watched, so nothing is left to hold back, and not at the layout: in upload mode libtorrent drops every
  // seed the moment the metadata lands (`upload_upload_connection`). With the VPN off the one WebRTC peer
  // came back at the tracker's next announce, and the player's read gave up first (swarm rig, 2026-11-14).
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
    // Matroska can read across the last piece boundary before the first frame.
    // Keep the last piece due immediately too: a claim's later pieces get staggered deadlines.
    const offset = file.size - MATROSKA_TAIL_BYTES
    if (fromOffset === 0 && offset > 0 && files.pieceLength <= MATROSKA_TAIL_BYTES && /\.(mkv|webm)$/i.test(file.path)) {
      const { start, end } = piecesOf({ ...file, pieceLength: files.pieceLength }, offset, file.size)
      if (end - start > 1) return [head, tail, { fileIndex, offset }]
    }
    return [head, tail]
  })
  const players = active.filter((viewer) => !viewer.prepare)
  // Skipping the unwatched files is not a bandwidth optimization: libtorrent's sequential cursor
  // sits at the first piece the torrent does not have, so without it the capacity beyond the
  // deadline window goes to the first file in the torrent rather than the one being watched.
  //
  // The window is sized from the piece length, not fixed: the band is picked in shuffled order and
  // the in-order walk skips it, so it wants to be barely wider than one demuxer read.
  //
  // Deadlines only when somebody is WAITING on one. `bulk` claims are saves and zips, which want the
  // priorities and the sequential order and nothing else; see the note on `Viewer`. Every active
  // claim has to agree, because one player watching the same torrent is enough to make the clock
  // real, and the priorities the window writes are shared by all of them.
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

/** Plan a watched torrent again after a pass moved its room, and give back what its window and its viewers left. */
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
  // A read is dispatched without waiting on the command queue, so one issued against a torrent the
  // budget pass has just evicted arrives here afterwards. Recreating the entry would resurrect a
  // dead handle, and the engine reuses a handle number for the same infohash, so the entry would
  // then attach to whatever is added under it next.
  if (!handles.includes(h)) return
  const files = session?.files(h)
  const resolvedIndex = fileIndex < 0 && files
    ? pickVideoFile(files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
    : fileIndex
  let watching = viewers.get(h)
  const first = !watching?.size
  if (!watching) viewers.set(h, watching = new Map())
  // Carried forward when the caller does not say, because the re-anchor path does not: every 8 MiB
  // chunk of an export calls this through `anchorSequential` with no flag, and a claim that forgot
  // it was bulk would put the deadlines straight back and take the waste with them.
  const was = watching.get(viewer)
  const kind = bulk ?? was?.bulk
  // its reads moving on to a file say that the ones before it are done
  const toRead = needs ?? was?.needs?.slice(Math.max(0, was.needs.indexOf(resolvedIndex)))
  // `held: undefined` rather than `false`, so the entry a real claim writes is shaped exactly as it
  // was before holds existed and nothing downstream has to know the difference
  watching.set(viewer, {
    fileIndex: resolvedIndex,
    fromOffset,
    ...(held ? { held } : {}),
    ...(kind ? { bulk: kind } : {}),
    ...(prepare ? { prepare } : {}),
    ...(toRead ? { needs: toRead } : {}),
  })
  if (first) { touchUsed(h); newlyWatched.add(h); headFirst.add(h) }
  // a seek, or a second viewer, is planned whole at once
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
    // when it stopped being watched is the truest thing to order the cache by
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
 * How much of a `partial` read to answer: the run of downloaded pieces from `offset`, or the rest of the piece holding
 * `offset` while that piece is missing. A player's demuxer asks again for the rest, so it starts on the first piece in,
 * not the last of the five a 2.5 MB read covers. On 4 seeders at 250 kB/s with 512 KiB pieces a seek took 4.4 s instead
 * of 6.6 s in Chrome and 5.3 s instead of 6.9 s in Firefox (medians, n=18 each, 2026-11-17).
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

// which pieces of a read's range are still missing, so a stalled read can say what it is waiting on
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
 * costs its chunk from that chunk's start (all of it for a few MiB fetched), and all of the file when it is one
 * file on disk (no `chunkBytes`) or the head shares the tail's chunk.
 */
const bandsCharge = (size: number, pieceLength: number, chunkBytes?: number) => {
  const tailFrom = Math.max(0, size - READ_SIZE - pieceLength)
  const tailChunk = chunkBytes ? Math.floor(tailFrom / chunkBytes) * chunkBytes : 0
  return Math.min(size, windowBytes(pieceLength) + size - tailChunk)
}

/**
 * What the files someone is watching still have to grow by, and what the file each of those
 * torrents last had a write refused to still owes, and the room each watched cache file may take
 * while the ceiling is known, which is what its window is sized to.
 *
 * Each file owes its size less its size on disk, not its missing pieces: OPFS charges the extent
 * (see storage-budget.ts), so a film whose tail has landed owes nothing more however many pieces it
 * still lacks. A windowed file owes only what its room still has free, and its refusals are the
 * window's to absorb. A file claimed by several viewers is counted once. The refused file is not
 * always a watched one: a download page holds the first file of a pack and writes the rest.
 *
 * A file only prepared owes what its two bands are charged ({@link bandsCharge}), not its size.
 *
 * The room counts the cold cache the pass may give up, not only what is free: with it left out, a
 * cache holding the room leaves less than a window needs, the film then owes its whole size, which
 * giving up the cache cannot cover, so the cache is kept and the film never starts. `laterBytes` and
 * the refusals are judged once the cache still in its grace has gone too, so a film that gets its
 * window then is not called too big meanwhile.
 *
 * `keptRefusedBytes` is the share of `refusedBytes` owed by downloads the person keeps.
 *
 * `tooBig` is each torrent whose watched cache file keeps its window even then.
 *
 * `left` is what giving up the files no viewer is on ({@link leftBehind}) returns, by torrent, and only when a watched
 * cache file does not fit without it. The rooms count it, and `pendingBytes` does not owe it.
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
  // a download the person keeps grows no further than `admit` lets it, so it owes no more than the room past the reserve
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
  // only for a file that neither fits whole nor has an ample window, so going back an episode finds it still there when it can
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
  // `current.held` too: a read IS the reader asking for bytes, so a claim that was only holding the
  // torrent has to be promoted here. Without it a read landing on the file the hold happened to name
  // takes the re-anchor test instead, keeps the claim held, and the swarm is never planned around a
  // download that has already started.
  if (!current || current.held || current.fileIndex !== fileIndex) { watch(viewer, h, fileIndex, offset); return }
  const r = filePieceRange(h, fileIndex)
  if (!r) return
  const span = { fileOffset: r.file.offset, pieceLength: r.pieceLength, p1: r.p1 }
  if (shouldReanchor(span, current.fromOffset, offset, len)) { watch(viewer, h, fileIndex, offset); return }
  // A read of the index at the file's end. A partial read asks for one piece at a time, and no window covers these, so
  // each piece came only after the one before it: 14.6 s for the five of a 129 MB film (Firefox 159, 2026-12-23).
  const asked = current.index ?? r.p1 * r.pieceLength - r.file.offset
  if (offset - current.fromOffset < windowBytes(r.pieceLength) || offset >= asked || hasBytes(h, fileIndex, offset, len)) return
  current.index = offset
  applyViewing(h)
}

// the directory existing is the signal, not what is inside it: OPFS creates the save path on add but its files only on the first write; on any error assume data is present
/**
 * Whether the origin still holds the bytes the library says it does, used to notice that a browser
 * cleared OPFS out from under the app.
 *
 * ONLY OPFS PATHS COUNT, and "no OPFS paths at all" is not evidence of anything. A `/native` or
 * `/source` path never exists in OPFS by construction: those bytes are in the user's own folder, or
 * are their own files that Ripple only reads. So a library made entirely of those would report
 * false, the restore loop would read that as cleared storage, and it would delete every resume blob
 * and set every entry to `started: false`: a whole library switched off by a check that was right
 * about OPFS and wrong about the question.
 *
 * That is reachable today with a library of folder-located torrents, and becomes the ordinary first
 * run once somebody can create a torrent from their own files and have nothing else. Returning true
 * when there is nothing to ask about is the safe direction: the cost of a false "not cleared" is one
 * torrent that has to recheck, and the cost of a false "cleared" is the library.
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

// Firefox private windows throw SecurityError from getDirectory(), others reject createSyncAccessHandle, which otherwise surfaces as a silent WASI EIO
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

// libtorrent keeps auto_managed set through an error and Ripple's own pause clears it, so paused + autoManaged + no error is the queue, not a user pause
const observed = (h: number, st: TorrentStatus): ObservedStatus => ({
  paused: st.paused,
  state: st.state,
  totalDone: st.totalDone,
  downloadRate: st.downloadRate,
  // a plugin knows of no other peers, so with nobody beside it the trackers are asked again as with nobody at all
  numPeers: Math.max(0, st.numPeers - plugins.on(h)),
  queued: st.paused && st.autoManaged && !st.errorCode,
  error: st.error,
})

// How often the origin's storage budget is checked. The engine runs in exactly one tab, so this
// runs once per browser however many tabs are open.
const EVICT_INTERVAL_MS = 10_000
// How long after its last read without a viewer (`lastReadAt`) a torrent still counts as in use: a
// copy that pauses between chunks must not be deleted out from under itself.
const READ_GRACE_MS = 60_000
// A torrent used this recently is in use, whoever is holding it. /watch re-opening one it played
// before touches it and only then attaches a viewer, once the layout arrives, and a pass landing
// inside that gap would delete exactly the thing the person just asked to watch.
const RECENT_USE_MS = 15_000
// A delete lands asynchronously, so the estimate is given time to move before the next eviction is
// decided against it. Without this one pass reads its own stale usage and cascades through the cache.
const RECLAIM_POLL_MS = 250
const RECLAIM_WAIT_MS = 4_000

// `grownAt`: what `admit` had let writes grow by before the estimate was asked for
type Space = { usedBytes: number, limitBytes: number, grownAt: number }

const measureSpace = async (): Promise<Space | null> => {
  const grownAt = grown
  try {
    /**
     * `@banou/ponyfill` rather than `navigator.storage`, and this is the reader that matters most:
     * `planEviction` decides from it. The browser's own usage figure came back as 752 bytes for a
     * verified 1.78 GB on Chrome 151, which would have the budget pass conclude there is room
     * forever. What happens then is not a full disk, it is a write failing with QuotaExceededError,
     * which opfs-storage classifies as fatal and stops the torrent.
     */
    const { usage, quota } = await originStorage.estimate()
    // an unknown quota is not a full disk; use-storage-usage.ts guards the page side the same way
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
 * Give up the bytes and keep the row.
 *
 * The list entry SURVIVES. It is the user's library row and it is mirrored to their other devices,
 * so removing it would propagate a deletion they never asked for; only the bytes behind it were ever
 * replaceable, and the row goes back to the same "files missing" state a wiped site leaves, with the
 * same Download button.
 *
 * Order is not arrangeable. The torrent is removed BEFORE anything else so libtorrent closes its
 * sync access handles and deletes the files itself: while those handles are open, OPFS refuses the
 * removal outright, and a file deleted out from under a live torrent is re-created empty on the next
 * read (`opfs.ts` opens with `create: true` and zero-fills a short read), so the engine would hand
 * back zeros with no error anywhere.
 *
 * The resume blob has to go with it, and this is the one step where forgetting is silent rather than
 * loud: `check()` answers no_error when no file holds bytes, which means "trust what you have" and
 * NOT "verify", so a surviving have-set is believed rather than caught.
 */
const releaseStorage = async (live: Session, h: number, ih: string, reason: Said, patch: Partial<Persisted> = {}) => {
  const pendingResume = resumeInFlight.get(h)
  const before = lastMeasured?.space.usedBytes
  failReads(h, reason)
  live.removeTorrent(h, true)
  untrack(h)
  // the saved have-set now describes files that do not exist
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

/** The files a torrent has to have in a folder: pads and empty files are not there, and those left out may not be. */
const needed = (files: (Film['files'][number] & { pad?: boolean })[], wanted?: number[]): Film['files'] =>
  files.filter(({ index, size, pad }) => !pad && size > 0 && (!wanted || wanted.includes(index)))
const neededHere = (h: number) =>
  needed(session?.files(h)?.files.map((file, index) => ({ ...file, index })) ?? [], planByHandle.get(h)?.wanted)

/**
 * Whether a file of the person's own is still the one its pieces were checked in. One that another program wrote to since
 * may hold anything, and a peer would be given it as the torrent's. A check goes on to its end over one still being written,
 * held to the time it found first: refused, it would start over at every write.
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

/** A torrent made here with a file that was written to is checked whole again, and one with a file gone or cut short is given up. */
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
 * What the storage asks when a read finds a file of the person's own gone, written to since its check or too short: whether
 * the torrent does without it.
 *
 * One the person left out then reads as zeroes, which no piece of it passes, and a check goes on past it. Never for bytes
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
 * Files missing for a torrent in the person's own files with one that is nowhere or was changed. The Download of one in a
 * folder fetches into browser storage, as a folder takes no writes, and the move into the folder follows when it finishes.
 */
const releaseMissing = (live: Session, h: number, ih: string) =>
  releaseStorage(live, h, ih, forPage.formatMessage({ id: 'Files missing', defaultMessage: 'Files missing' }))

/** Whether the check of the person's own files ended with a byte of a wanted one missing, which nothing can fetch there. */
const failedCheck = (h: number): boolean => {
  const savePath = savePathByHandle.get(h)
  return (isSourceSavePath(savePath) || (!waiting && isNativeSavePath(savePath)))
    && session?.status(h)?.state === 3
    && neededHere(h).some(({ index, size }) => !hasBytes(h, index, 0, size))
}

let looking = false
/**
 * Looks for the files of the torrents in `folderUnchecked`, without holding up the commands. One whose files were found
 * elsewhere, or that a read found gone, is checked whole before it is shared again, and one with a file nowhere is Files
 * missing.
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
 * Point a torrent at the other storage, with its files already there, or at the person's own again, where they moved or were
 * written to.
 *
 * The COPY is not done here. A page does it, because the mirror that writes into the user's folder
 * already exists there, already verifies content, and already has the directory handle. By the time
 * this runs the bytes are in both places, and all that is left is to make the engine agree.
 *
 * `deleteFiles` is the line to read twice. It is true only when leaving BROWSER storage, where the
 * copy being dropped is Ripple's own. Leaving a folder passes false, because those files are the
 * user's and the hybrid backend refuses to delete them anyway: two independent guards on the one
 * mistake in here that cannot be undone.
 *
 * The resume blob always goes. It describes a have-set for files at the old path, and after the move
 * it is a claim about somewhere else. Without it the re-add asks the storage to check, which for a
 * folder means hashing what is there and building the have-set from it: reads only, no network.
 */
const relocate = async (live: Session, h: number, ih: string, to: SaveLocation) => {
  const from = currentLocation(savePathByHandle.get(h))
  const magnet = magnetByHandle.get(h) ?? ''
  const savePath = savePathIn(to, ih)
  // Carried across the re-add for the same reason `wasPaused` is. `track` defaults it to false, so
  // a moved cache torrent used to come back as a library one in the engine while the list still had
  // it as cache: it stopped being idle-parked, and the budget pass went on treating it as an
  // eviction candidate, which is a torrent that looks kept and is deleted anyway.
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

  // A private torrent must never fall back to a bare magnet (which announces its infohash on the
  // public DHT), and must not tear down the running handle or browser files before a .torrent copy
  // is confirmed on disk.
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
  // from the kept .torrent when there is one, as the restore does: `isPriv` already returned above if absent.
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
  // Upload only, outside browser storage. There is no way to write there that is safe for the user's own files,
  // so a torrent that could ask for a piece would eventually ask this backend to write and be
  // refused, which reaches libtorrent as a fatal disk error.
  if (to !== 'browser') live.setFlags(next, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  if (wasPaused) { setStopReason(next, 'user'); wantPause(next) }
  else if (wasSeedStopped) { setStopReason(next, 'seed-policy'); wantPause(next) }
  else wantStart(next)
  if (wasStarted) setCtrlFlag(next, 'userStarted', true)
  if (wasForced && !wasPaused) { setCtrlFlag(next, 'forced', true); run(next) }
  if (wasSeedBypass && !wasPaused && !wasSeedStopped) setCtrlFlag(next, 'seedBypass', true)
  recovery.hold(next, Date.now())
  // no message of its own: patchList broadcasts the list, and the next state tick carries the new
  // handle, so every tab learns about the move through the two channels it already watches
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
 * Add a torrent that is served from the user's own files, and make it upload only.
 *
 * The order matters in two places. The handles are registered BEFORE the add, because the engine
 * constructs the torrent's storage inside that call and `onNewStorage` looks them up there. And
 * `uploadMode` is set immediately after, before the first alert pump, exactly as `relocate` does it:
 * this backend refuses every write by construction, so a torrent that could still request a piece
 * would eventually ask it to write and be refused, and a refused write reaches libtorrent as a fatal
 * disk error rather than as a skipped piece.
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

/**
 * The cold cache a pass may give up, and the cold cache still inside its grace, which it may not give
 * up yet but which a verdict on the room counts: it goes once the grace ends, and the torrent
 * restarted after that finds the room.
 */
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

// Reported from the estimate AFTER a pass, never from the plan: a pass that just freed 10 GB
// announcing the origin as full is worse than saying nothing.
let storageFull: StorageFull = false
const reportSpace = (verdict: Verdict, keptRefusedBytes: number) => {
  const full = isOriginFull(verdict) && (isOriginFull({ ...verdict, refusedBytes: verdict.refusedBytes - keptRefusedBytes }) || 'kept')
  if (full === storageFull) return
  storageFull = full
  post({ type: 'storage-full', full, usedBytes: verdict.usedBytes, limitBytes: verdict.limitBytes })
}

// Slow on purpose: this walks directories and its whole job is tidying, so it is never in the way
// of a download. It also runs from the budget pass when the origin is full, because bytes nothing
// owns are the one thing there that can always be given back.
const SWEEP_INTERVAL_MS = 10 * 60_000
const SWEEP_FIRST_MS = 60_000

/**
 * Save directories a page is WRITING into and the sweep must not touch.
 *
 * The orphan sweep deletes any hash-named child of the save root that no list entry and no live
 * handle claims (`planSweep`, `opfs-sweep.ts:65`, recursively, with failures swallowed). That is
 * exactly the state a created torrent's directory is in while its bytes are being copied in: the
 * copy happens BEFORE the add, so for the whole of it there is no entry and no handle.
 *
 * Without this, any pick that takes longer than a minute to copy can have its directory deleted out
 * from under it mid-write, and a multi-gigabyte copy is also precisely what makes the budget pass
 * call the origin full and run an extra sweep. The window is minutes, not milliseconds; a small
 * fixture never sees it.
 *
 * IN MEMORY on purpose. A tab that dies mid-copy loses its reservation, and the partial directory it
 * left behind then IS an orphan and should be reclaimed. Held by the page rather than inferred, and
 * re-asserted after a handover, because a new leader's worker starts with an empty set.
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

    // Anything in the session counts as known even before its entry lands: add-magnet writes the
    // list after the engine has already created the directory, and a sweep inside that window would
    // delete the torrent it is being asked to start.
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
      // its own directory under the cache root, which the second walk below accounts for by name
      if (isCacheSavePath(savePath)) continue
      // a save path outside the root this sweeps is territory it knows nothing about
      if (savePath !== SHARED_ROOT && !savePath.startsWith(SHARED_ROOT + '/')) { attributable = false; continue }
      if (savePath !== SHARED_ROOT) continue
      if (e.rootEntry) { claimedNames.add(e.rootEntry); continue }
      const live = handles.some((h) => infoHashByHandle.get(h) === e.infoHash)
      // Should be running but is not, and never recorded what it occupies. A torrent that has never
      // started here has written nothing, so only one that was expected to be live is a problem.
      if (!live && e.started !== false) attributable = false
    }

    const root = await navigator.storage.getDirectory()
    const removed = [
      ...await sweepSaveRoot(root, SHARED_ROOT, { listedHashes, claimedNames, attributable }),
      // nothing but hash directories is ever written there, so only those can be judged
      ...await sweepSaveRoot(root, CACHE_ROOT, { listedHashes, claimedNames: new Set(), attributable: false }),
    ]
    await sweepProbes(root).catch(() => 0)
    // one line, only when something actually went: this deletes data, so it leaves a trace
    if (removed.length) console.log('[worker] removed storage nothing owns', removed)
    return removed.length
  } catch (err) {
    console.error('[worker] orphan sweep failed', String(err))
    return 0
  } finally { sweepRunning = false }
}

let budgetPassRunning = false
// a pass asked for while one runs, most often by a viewer attaching after that pass read what the
// watched files owe, so it is run again rather than dropped
let budgetPassAgain = false
const runStorageBudget = async () => {
  const live = session
  if (!live) return
  if (budgetPassRunning) { budgetPassAgain = true; return }
  budgetPassRunning = true
  /*
   * The last thing this pass actually measured, reported in `finally` rather than at the end.
   *
   * `reportSpace` used to sit on the happy path alone, and there are three ways out above it: an
   * origin that cannot be measured, a delete whose effect cannot be read back, and a throw anywhere
   * in the pass. All three skipped the one call that raises "Out of storage space", which is the
   * notice a player shows instead of stalling with nothing on screen. A pass that fails part way is
   * exactly when a full origin most needs saying, so the report is owed on every exit that still
   * knows an honest figure.
   */
  let measured: Space | null = null
  let owed: Owed = { pendingBytes: 0, laterBytes: 0, refusedBytes: 0, keptRefusedBytes: 0, rooms: new Map(), tooBig: new Set(), left: new Map() }
  let candidates: EvictionCandidate[] = []
  let graced: EvictionCandidate[] = []
  // Until a write is refused the numbers cannot say it: the ponyfill latches the first quota, so a file that grows
  // past it reads as owing more than is free while every write still lands.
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
    // the space the pass judges by, with the limit a refused write showed
    let earlier = 0
    const seen = (now: Space): Space => {
      const footprint = cache.footprint()
      // a cache write grows by a chunk at most, so the browser refuses it within a chunk of the ceiling, where a write
      // of a download the person keeps can grow its file by gigabytes at once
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
    // One at a time, re-measured in between. The plan's sizes decide the ORDER and whether to start
    // at all; the browser's own accounting decides when there is enough room. A size that is wrong
    // then costs one extra pass rather than the whole cache.
    while (candidates.length) {
      const [next] = planEviction({ ...space, pendingBytes: owed.pendingBytes, candidates })
      if (!next) break
      const freed = candidates.find((c) => c.infoHash === next)?.bytesOnDisk ?? 0
      candidates = candidates.filter((c) => c.infoHash !== next)
      const h = handles.find((x) => infoHashByHandle.get(x) === next)
      if (h === undefined) continue
      // Re-checked at the moment of deletion, not only when the list was collected: measuring every
      // candidate and waiting out each previous delete takes seconds, and a player can attach inside
      // that window. Commands do not queue behind this pass, so nothing else would notice.
      if (viewers.get(h)?.size || waitedOn(h)) continue
      const before = space.usedBytes
      /*
       * From HERE until the delete is read back, nothing knows the origin's state, so there is no
       * honest figure to report and `measured` says so.
       *
       * Clearing it after `evict` instead would leave a real hole rather than a theoretical one:
       * `releaseStorage` awaits `patchList`, which is an IndexedDB read-modify-write, which is
       * exactly the kind of write that fails on a full origin. A throw there escapes to the catch
       * with the bytes ALREADY gone and the pre-delete figure still in hand, and `finally` would
       * then announce a full origin having just given up a torrent's worth of bytes: the one thing
       * the note on `reportSpace` says it must never do.
       */
      measured = null
      await evict(live, h, next)
      gaveUp = true
      const after = await settleAfterDelete(before, freed)
      // the delete landed and its effect cannot be read back, so there is still nothing honest to say
      if (!after) return
      space = measured = seen(after)
      // the tail may have landed while the delete settled, and then the film owes nothing more
      owed = await owedByViewers(space, { evictable: candidates, graced })
    }
    // A watched torrent stopped on a refused write restarts into the room now, not at its backoff's
    // next try, which can be minutes away.
    if (gaveUp) for (const h of viewers.keys()) recovery.retry(h, Date.now())
    replanAll()
    // Out of torrents it may give up, but bytes nothing owns are always fair game and are exactly
    // what an account switch leaves behind, so sweep before calling the origin full.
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
 * While a read waits on pieces, or a player waits on a torrent's file list, the engine is pumped every
 * FAST_PUMP_MS and not only by the 500 ms pass: a read learns its pieces are in only from a status a pump
 * drains, and a page learns a file list only from a state message. A film already on the device played its first
 * frame 452 ms after the add with this and 1,176 ms without (medians, n=12 each, alternated, 2026-11-14).
 *
 * The WebRTC swarm is not refreshed here. It reads the statuses a pump leaves, and the 500 ms pass refreshes
 * it when it always did, with statuses at least as fresh.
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

  /**
   * The library, sent before the engine exists, because it does not need the engine.
   *
   * MEASURED, and the gap is the whole reason this line is here. On a reload the list is readable
   * from IndexedDB in ONE millisecond, and it used to be posted at 1555ms because it sat behind
   * `createSession`. That call is not slow for the reason it looks: the engine chunk fetches in 13ms
   * and the wasm compiles in about 115, while the remaining ~1.36 SECONDS is the relay port
   * reservation, two round trips to whichever region the tunnel landed in.
   *
   * The engine genuinely has to wait for that: libtorrent snapshots a listen socket's endpoint
   * between bind and listen and never refreshes it, so a port discovered later can never be
   * announced, which is why the reservation happens up front rather than in the background. The
   * LIBRARY has no such excuse, so it goes out now and the rows render while the engine is starting.
   *
   * Deliberately not awaited. Nothing on the path to `ready` may block: every command in every tab
   * parks behind that message, so a slow or broken IndexedDB here must cost a late list and nothing
   * else.
   *
   * An empty library is sent as well: the question about a link waits to hear that its torrent is not here.
   */
  void firstList()
    .then((list) => { post({ type: 'list', list }) })
    .catch(() => { /* the post-restore list below is the second chance */ })

  // Started before the session is built so the read overlaps the wasm load, and bounded, because
  // nothing on the path to `ready` may hang: every command in every tab parks behind that message,
  // so a blocked IndexedDB here would freeze the whole app rather than merely lose a setting. A
  // timeout means unlimited, which is the same thing a first run means.
  const storedLimits = Promise.race([
    get(RATE_LIMITS_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])
  const storedSeedingPolicy = Promise.race([
    get(SEEDING_POLICY_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])

  // persistent storage is asked for on the main thread, in use-storage-usage.ts: a worker's StorageManager has no persist
  storage = createHybridStorage(createResilientStorage(admit), () => folders, (savePath) => sourceHandles.get(savePath) ?? null, cache, (savePath) => placesByPath.get(savePath), doesWithout, asChecked)
  session = await createSession(relay
    // the relay looks names up: with no `dnsLookup` the engine asks 1.1.1.1 itself, from the person's own address
    ? { net: relay.net, dgram: relay.dgram, dnsLookup: (name, options) => lookup(name, { ...options, ...FKN_SERVERS }), storage, utpReceiveBufferBytes: 4_194_304 }
    : { ...offlineHost(), storage, enableDht: false, reserveListenPort: false })
  for (let i = 0; i < 30; i++) session.tick()

  // before the restore loop below adds anything, so a stored ceiling is in force from the first byte
  // rather than from a tick later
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
      /*
       * A created torrent is NOT added here, whatever its entry says.
       *
       * It can only be read through a permission grant that does not survive a reload, and regaining
       * one needs a user gesture, which a worker does not have. Adding it before the grant is back
       * would not degrade, it would go actively wrong: the first read throws, and native reads do not
       * pass through the retry guard in `createResilientStorage` (that wraps the OPFS delegate only),
       * so the throw reaches libtorrent as a FATAL disk error. `recovery` then latches that error
       * text and renders a red retrying row on a backoff up to five minutes, about a torrent where
       * nothing is wrong except that nobody has clicked Allow yet.
       *
       * So the page owns starting these: it holds the stored handle, it can ask for the grant, and it
       * sends `start-source` once it has one.
       */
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
        // a ghost, which can be removed or given its .torrent file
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
      /*
       * The ENTRY decides, both ways.
       *
       * A resume blob carries libtorrent's own `paused` flag and `addTorrentWithResume` restores
       * it, so a torrent that was stopped when its blob was written comes back stopped. That is
       * right for a pause the user asked for and wrong for every other kind: an idle-parked cache
       * torrent, or one parked and later kept, has `paused: false` in the list and a paused blob on
       * disk, and nothing here used to reconcile the two. Ten seconds later, exactly the hold
       * placed below, `recovery` read that as a torrent that had stopped on its own.
       *
       * Ephemeral entries are started too rather than left as they are. `applyViewing` re-parks
       * them on the first pump that has their layout and no check running, which costs a fraction
       * of a second of downloading, and it needs them running to get that layout at all: a paused torrent
       * connects to nobody, so one restored paused with no metadata could never fetch any and
       * would sit stopped for the life of the session.
       */
      if (e.paused) { setStopReason(h, 'user'); wantPause(h) }
      else if (e.seedStopped) { setStopReason(h, 'seed-policy'); wantPause(h) }
      else wantStart(h)
      if (e.resumed) setCtrlFlag(h, 'userStarted', true)
      if (e.forced && !e.paused) { setCtrlFlag(h, 'forced', true); run(h) }
      if (e.seedBypass && !e.paused && !e.seedStopped) setCtrlFlag(h, 'seedBypass', true)
      recovery.hold(h, Date.now())
      // Held like a page's add until the pump at its layout, or past its check, which parks it or, for one the person
      // started, only releases it: it comes back running, with no saved state or one saved while it ran, and asked a
      // web source for up to 16 MiB before that pump (swarm rig, 2026-11-14). A saved state only under
      // /cache, and none in a folder, as releasing the hold would clear its upload mode.
      if (e.ephemeral && !isNativeSavePath(savePath) && (!resumed || isCacheSavePath(savePath))) {
        holdingUpload.add(h)
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
      }
    }
    // one that fails leaves the others alone
    for (const e of list) await restore(session, e).catch((err) => { console.error('[worker] restore failed', err) })
    if (changed) await set(LIST_KEY, list)
  } catch (err) { console.error('[worker] restore failed', err) }

  // ready posts before any IndexedDB read: a blocked or corrupted list read would leave every command queued behind a promise that never settles
  post({ type: 'ready' })
  readyPosted = true
  post({ type: 'list', list: await loadList().catch(() => []) })

  // One state straight away, with each restored torrent's status and files in it: the loop below brings those half a
  // second and a second from now, and until then a finished film would read as a download at 0%.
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

    // both of these need the file layout, which only exists once the torrent-ready record has been
    // decoded, so they wait here rather than being dropped at the call that wanted them
    for (const h of [...needsPriorityReset]) {
      if (!session.files(h)) continue
      needsPriorityReset.delete(h)
      // applyViewing, not clearStreamWindow alone: a restored cache torrent nobody is watching has
      // to be stopped here too, or every reload restarts the whole set at full speed.
      //
      // ACTIVE viewers, because a download page holds a claim from the moment its handle exists and
      // a plain size check would read that as "somebody is watching" and skip the very pass the
      // hold was asked for.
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

    /*
     * The engine's counters as they were when this torrent joined the session.
     *
     * Captured here rather than at the add, because a status does not exist until the alert pump
     * has reported on the torrent. Everything after this is a delta against it, which is what keeps
     * a resume-restored counter from being counted a second time.
     */
    for (const h of handles) {
      if (uptimeAtAdd.has(h)) continue
      const st = session.status(h)
      if (!st) continue
      uptimeAtAdd.set(h, readingOf(st))
      totalsAtWrite.set(h, readingOf(st))
    }

    /*
     * Metadata lands here, once, and is written to the library entry.
     *
     * `rootEntry` is what the torrent occupies inside its save path, so the orphan sweep can
     * account for it later even when it is no longer in the session to be asked. The rest is what
     * the torrent IS, and it is recorded for a reader that has no engine: another device signed
     * into the same account restores the list from the cloud and has only the magnet, so without
     * this its rows show eight hex characters and a size of zero.
     */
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
        /*
         * CONTENT bytes. `totalSize` is what the pieces cover, pads included, and this used to
         * write that over the content total `create-source` had already stored. A created hybrid
         * torrent then failed its own size check on the next load, threw inside `startFrom`, and sat
         * at "needs access" forever with the Allow button doing nothing and saying nothing.
         */
        size: files?.contentSize,
        /*
         * Capped, because this is mirrored into ONE json blob holding the whole library and a
         * torrent with thousands of files would dominate it. A reader must therefore treat a list
         * of exactly the cap as possibly incomplete, which is why `size` is stored separately
         * rather than summed from the list: the total stays right even when the list is cut.
         */
        // pads excluded, so a file after one says its number in the engine's list, by which a share link and a plugin name it
        files: files?.files.map((f, index) => ({ ...f, index })).filter((f) => !f.pad).slice(0, SYNCED_FILE_CAP)
          .map(({ path, size, index }, place) => ({ name: path, size, ...(index === place ? {} : { index }) })),
        ...(session.isPrivate?.(h) === true ? { private: true } : {}),
        // Announced, not quiet. It was quiet while this wrote only rootEntry, which nothing renders
        // and no other device reads. It now carries the name, size and file list, and the cloud
        // write is scheduled off this broadcast: without it the metadata sits on disk until the
        // next page load, which is exactly the device that already knew it.
      })
    }
    // one write for all of them: a start learns them all in one pass, and each write has every tab draw the whole list again
    if (landed.size) void patchEntries(landed).catch(() => {})

    applySeedingPolicy()

    for (const h of wantPaused) {
      const st = session.status(h)
      /*
       * The pump leaves a check to finish before it pauses the torrent. A pause stops a check where
       * it is, and a torrent restored with no resume blob knows what it holds only once checked.
       * Every such restore checks, so this is not an exotic path.
       */
      if (!st || CHECKING_STATES.has(st.state)) continue
      /*
       * QUEUED IS NOT PAUSED, and reading it as such loses the pause.
       *
       * libtorrent's own queue parks whatever sits past its active limits, and a parked torrent
       * reports `paused` with `autoManaged` still set. Ripple's pause clears auto-management, so
       * `paused && !autoManaged` is the shape being asked for while `paused && autoManaged` is the
       * queue, which libtorrent unparks again a tick later.
       *
       * Treating a queue park as satisfying the want drops it, and then nothing pauses the torrent
       * when the queue starts it again: the row goes back to Downloading on its own.
       */
      if (pauseLanded(st)) wantPaused.delete(h)
      else session.pauseTorrent(h)
    }
    for (const h of wantStarted) {
      // Stopped on purpose since the want was recorded, so the want is stale. Asked here rather
      // than withdrawn at every pause site, so this reads the same stop state `recovery.observe` sees.
      if (isStoppedOnPurpose(h)) { wantStarted.delete(h); continue }
      const st = session.status(h)
      // the state it came back in is not known before the engine reports on it, and a check waiting
      // its turn reports itself paused until libtorrent's queue starts it
      if (!st || CHECKING_STATES.has(st.state)) continue
      if (!st.paused) { wantStarted.delete(h); continue }
      /*
       * Auto-management off and no error is the shape a stale blob comes back in, MEASURED: a
       * torrent restored from a blob written while it was parked reports `paused` with
       * `autoManaged` false and an empty error. Only that shape is corrected here.
       *
       * The other two are not Ripple's to undo. libtorrent's queue parks whatever sits past its
       * active limits and starts it again itself, so resuming that would fight it every half second
       * and jump the queue. An errored torrent belongs to `recovery`, which retries it on a growing
       * backoff rather than twice a second against a disk that is already refusing.
       */
      if (st.autoManaged || st.errorCode) { wantStarted.delete(h); continue }
      session.resumeTorrent(h)
    }

    // a stalled torrent needs the stop first, since that is what makes libtorrent announce to its trackers again instead of waiting out the interval
    recovery.retain(new Set(handles))
    for (const h of handles) {
      const st = session.status(h)
      // an idle-paused cache torrent or policy-stopped library torrent is stopped on purpose too, so recovery must not read it as a
      // failure and start it again five seconds later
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
      if (reason === 'stalled') session.pauseTorrent(handle)
      run(handle)
    }

    // the limits ride the existing broadcast rather than getting a channel of their own, so every
    // tab renders the value actually in force. idb-keyval has no change notification, so without
    // this two settings panels would silently disagree.
    /*
     * The live inbound count, which the engine cannot be asked for directly.
     *
     * `Reachability.inbound` is a running total since the session started, by its own definition, and
     * it was read as a live peer count and reported as a bug twice. There is no session-level live
     * figure, so it is counted off the peer lists here, in the one place that already has every
     * handle.
     */
    if (now - peersPolledAt >= PEER_POLL_MS) {
      peersPolledAt = now
      for (const h of handles) void session.peers(h)
    }
    inboundNow = countInbound(handles.map((h) => session!.lastPeers(h)))
    if (now - dhtReadAt >= 1_000) {
      dhtReadAt = now
      dhtNodes = session.dhtNodes()
    }
    // timed from the first viewer, so a torrent whose trackers already answered shows its count at once
    if (viewers.size && now - swarmPolledAt >= TRACKER_POLL_MS) {
      swarmPolledAt = now
      for (const h of viewers.keys()) void session.trackers(h)
    }

    postState()
    for (const h of handles) {
      const st = session.status(h)
      /*
       * Once per pause state, not once per torrent.
       *
       * A finished torrent's PIECES never change, which is what made one snapshot and then silence
       * look safe. Its `paused` flag does change, and the blob carries that too, so a torrent
       * parked as cache and then kept by the user had a blob still saying paused with nothing left
       * that would ever rewrite it: the 15s saver below is for state 3 alone. Every later reload
       * brought it back stopped, which is what made this bug repeat on every single refresh rather
       * than once.
       */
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
    /*
     * Fold this session's run time into the library, and REBASE.
     *
     * Both halves matter. Writing the total without moving the base would count the same seconds
     * again on the next write, and moving the base without writing would lose them. Done together
     * the invariant holds either side of it: total is always stored plus the delta since the last
     * rebase.
     *
     * Quiet, because a run time nobody is looking at changing by thirty seconds is not news any tab
     * needs re-rendering for, and every `list` broadcast arms a debounced cloud write.
     */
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

    /*
     * One LOUD broadcast every few minutes, which is the only thing that gets a counter into the cloud.
     *
     * The writes above are quiet on purpose: a run time nobody is looking at is not worth re-rendering
     * for, and every `list` message arms a debounced full-library upload. But the cloud hook only ever
     * learns the list from a `list` message, so with every counter write quiet it uploads whatever the
     * numbers were at the last add or pause. A torrent left seeding for a week would publish the
     * totals it had when it was added, and would go on doing so forever.
     *
     * Rare rather than never: a whole-library upload every five minutes while something is running is
     * a cost worth paying to have the figures agree between devices, where one per thirty seconds per
     * torrent is not. Nothing here is lost by the delay, because the numbers are on disk locally
     * either way and the merge that receives them takes a maximum.
     *
     * With every torrent paused too: the pass it arms also brings a page left open the groups, looks and order of
     * the account's other devices, and the next few pictures and .torrent files.
     */
    if (wroteCounters && Date.now() - lastCounterBroadcast >= COUNTER_BROADCAST_MS) {
      lastCounterBroadcast = Date.now()
      void loadList().then((list) => post({ type: 'list', list })).catch(() => {})
    }
  }, 15000)

  setInterval(() => { void runStorageBudget() }, EVICT_INTERVAL_MS)
  void runStorageBudget()

  // the first pass waits for metadata to land, or every magnet still resolving reads as a torrent
  // that cannot be accounted for and the shared root is skipped for nothing
  setTimeout(() => {
    void runOrphanSweep()
    setInterval(() => { void runOrphanSweep() }, SWEEP_INTERVAL_MS)
  }, SWEEP_FIRST_MS)

  self.addEventListener('online', () => recovery.retryNow(Date.now()))
}

/**
 * Whether a row this device is not running fetches into browser storage rather than at its save path: a folder and picked
 * files take no writes, and a synced row carries the other device's path. A torrent made here reads its own files, unless
 * it is not started: the browser could keep no way back to them.
 */
const fetchesToBrowser = (e: Persisted) => isGrantedSavePath(e.savePath) && (e.saveTo !== 'source' || e.started === false)
// one meant for the folder keeps that choice, and moves there once it finishes; a page's own only where it was chosen
// here, as another device's folder says nothing of what to keep on this one
const keptSaveTo = (e: Persisted, ephemeral = false) =>
  e.saveTo === 'source' ? undefined : e.saveTo ?? (isNativeSavePath(e.savePath) && !ephemeral ? 'folder' : undefined)

/**
 * Download on rows this device is not running, in the order asked: one read of the list, one state and one write of it
 * for any number of rows, so Download all of a large group has each tab draw the list once rather than once per torrent.
 *
 * With `places`, from the files the person has in a folder instead, some of them found elsewhere than at their path there.
 */
const startEntries = async (session: Session, infoHashes: unknown[], places?: Places) => {
  const byHash = new Map((await loadList()).map((e) => [e.infoHash, e]))
  const patches = new Map<string, Partial<Persisted>>()
  for (const infoHash of infoHashes) {
    const e = typeof infoHash === 'string' ? byHash.get(infoHash) : undefined
    if (!e) continue
    /*
     * A CREATED SOURCE IS NOT FETCHABLE, and adding one here is worse than doing nothing.
     *
     * Its bytes were never in a swarm: this device was the only seed, and its `savePath` is
     * `/source/<hash>`, which is not a directory but a key into handles the page registers for one
     * session through `create-source`. This handler registers none, so the storage resolves with
     * `handles: null` and the first read throws a FATAL disk error, which is a red retrying row
     * backing off to five minutes. Then the write below sets `started: true`, which hides the
     * entry from every list again, this time with the Remove option that was on its row gone with
     * it. The restore loop refuses these for the same reason; see the note there.
     *
     * The UI does not offer the button for one of these, and this is the second lock on the same
     * door: the message can also arrive from a stale tab or a keyboard shortcut.
     */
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
    // Pressing Download is the user claiming this torrent, so it stops being cache. Without the
    // promotion an evicted item re-downloads straight back into the front of the eviction queue
    // and the button spends the user's metered quota in a loop. A Start it had as cache goes too:
    // the entry of one deleted for room or cleared by the browser still carries `resumed`.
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
  // post state before flipping the entries so the live rows dedup the ghosts in the same render
  postState()
  // a patch, as an upsert keeps the save path the entry had
  await patchEntries(patches)
}

/**
 * Adds a listed torrent that does not run here from the files the person pointed at, when each one it needs is found by
 * its place, its path or a search, and says whether it runs. The check that follows decides whether they are the right ones.
 */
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

// an add a plugin made carries an id, and its answer names it, so the tab that asked can settle it and no tab shows it;
// `already` says the library kept the torrent before this add
const answerAdd = (m: { addId?: unknown }, msg: { type: 'added' | 'add-failed', [key: string]: unknown }, already = false) =>
  post(typeof m.addId === 'string' ? { ...msg, addId: m.addId, ...(already && { already }) } : msg)

// a deliberate re-add promotes a cache entry to a library one, which is the only gesture there is for keeping
// something the budget pass would otherwise be free to reclaim
const keepInLibrary = async (
  h: number,
  ih: string,
  options?: { paused?: boolean, patch?: Partial<Persisted> },
) => {
  ephemeralHandles.delete(h)
  clearStopReason(h, 'seed-policy')
  setCtrlFlag(h, 'seedBypass', false)
  /**
   * And it has to START it, because a cache torrent is very likely parked.
   *
   * `applyViewing` idle-pauses an ephemeral torrent as soon as its last viewer leaves, and
   * promotion cleared the flag that made it a cache entry without touching the pause that
   * flag had already caused. So watching something in /watch, closing it, and then adding
   * the same magnet to the library gave a row that sat at Queued for good: not user-paused,
   * so no Resume was offered, and `recovery` reads `cache-idle` as stopped on purpose and
   * leaves it alone.
   */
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
        // bytes already on disk stay where they were written, so a re-add never moves a torrent to
        // a fresh directory and orphans the old one
        const known = asked ? (await loadList()).find((e) => sameInfoHash(e.infoHash, asked)) : undefined
        // the entry keeps its own spelling of the hash, and its magnet with it: the page joins a running torrent to its
        // entry by the hash the running torrent's magnet names
        const ih = known?.infoHash ?? asked
        const magnet = known && known.infoHash !== asked ? known.magnet : m.magnet
        // `known`, not the incoming flag alone: a torrent already in the library is not cache,
        // whatever opened it. The list has always applied this rule through mergeEntry; the engine
        // did not, so a watch link on a torrent the user owns used to hand its handle to
        // ephemeralHandles and get it idle-parked the moment the player closed.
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
        /**
         * A hold settles this torrent's priorities the moment its layout lands.
         *
         * That happens in the first pump after the metadata; `holdingUpload` covers the gap before
         * it. What it buys is the pass at the bottom of the pump: with no viewer it calls
         * `applyViewing`, which writes the stored plan and, for a CACHE torrent, parks it. That is
         * what makes a page-opened torrent fetch its file list and then stop, instead of pulling
         * the whole release at full speed while a Download button sits unpressed.
         *
         * Asked for rather than applied to every add, because a torrent somebody is about to WATCH
         * wants none of it: the player claims its viewer a round trip after the same pump publishes
         * the layout, so a park here would land in between and cost the swarm it had just built for
         * nothing anybody would ever see.
         */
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
        // started/paused written explicitly: this add is what clears an eviction's tombstone
        if (ih) await upsertList({ infoHash: ih, magnet, savePath, addedAt: at, lastUsedAt: at, ephemeral, started: true, paused: false }, elsewhere ? { savePath, saveTo: keptSaveTo(known, ephemeral) } : undefined)
        answerAdd(m, { type: 'added', handle: h, magnet })
        // listed now rather than on the next pass: a player claims a torrent from a state, and its claim is what
        // starts the torrent past the engine's queue (494 ms of a first watch's 588 ms from the add to the first
        // connection on the swarm rig, 2026-11-17)
        postState()
        findWebrtcPeers()
        void runStorageBudget()
      }
    } else if (m.type === 'create-source') {
      /*
       * A torrent the person just made from their own file or folder.
       *
       * The metainfo arrives finished: the page walked the pick, hashed it, built the bencode and
       * checked the result back through the share dialog's own decoder before sending it. Nothing
       * here re-derives any of that, and nothing here writes to the source.
       *
       * The `.torrent` bytes are stored, and they are the only copy of this torrent's metadata that
       * will ever exist: a created torrent has no swarm to fetch metadata from, so a magnet alone
       * could never resolve it on the next load.
       */
      const ih: string = m.infoHash
      // named for what it holds: `handles` alone means ENGINE handles everywhere else in this file
      const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
      const bytes = m.bytes as Uint8Array
      if (typeof ih !== 'string' || !ih || !fileHandles.length || !bytes?.byteLength) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be created', defaultMessage: 'That torrent could not be created' }) })
        return
      }
      // a `null` here is a PAD FILE and is expected; the page throws before sending if a real file
      // is missing, so what this guards against is a message with nothing usable in it at all
      if (!fileHandles.some((handle) => handle)) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
        return
      }
      // The handle count is NOT compared against `m.files` here: that list is capped when it is
      // written, so it is not the whole of the torrent. The comparison that matters happens in
      // hybrid-storage against libtorrent's own file list, which is authoritative and complete.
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
        // never cache, never evicted, and never moved: `saveTo: 'source'` is what says so
        ephemeral: false,
        /*
         * `started: false` for a source the page could NOT keep a handle for, which is what makes it
         * a ghost on the next load instead of nothing at all.
         *
         * A source entry is excluded from every live row on purpose, because the waiting list is
         * meant to carry it and offer the access button. That list reads the stored handle, so an
         * entry without one is dropped from it too and renders nowhere: not live, not starting, not
         * a ghost, and with no row there is nothing to remove it from the library with. Absent means
         * true, so an older client that does not send this keeps the behaviour it had.
         */
        started: m.reopenable !== false,
        paused: false,
        saveTo: 'source',
        // the format decides where the pads fall, and a later load has to rebuild the same file
        // list to keep the handle array index-aligned with libtorrent's
        format: m.format ?? 'v1',
        pieceLength: typeof m.pieceLength === 'number' ? m.pieceLength : undefined,
        ...syncedMetadata({ name: m.name, size: m.size, files: m.files }),
        ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}),
      })
      post({ type: 'added', handle: h, magnet: m.magnet })
    } else if (m.type === 'start-source') {
      /*
       * The same torrent on a later load, once the page has a live read grant again.
       *
       * The page drives this rather than the restore loop, because a picker grant does not survive a
       * reload and getting it back needs a user gesture that a worker cannot make. See the restore
       * loop for what adding one without a grant does, which is worse than not adding it.
       */
      const ih: string = m.infoHash
      // named for what it holds: `handles` alone means ENGINE handles everywhere else in this file
      const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
      if (typeof ih !== 'string' || !ih || !fileHandles.length) return
      // as in create-source above, a `null` is a pad file rather than a file that failed to open
      if (!fileHandles.some((handle) => handle)) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
        return
      }
      // Already running with its files is not an error. Every tab holding the stored handle regains the grant on
      // its own and asks, so the second and third asks are ordinary; answering with the handle it
      // already has lets the caller carry on without a special case.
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
      // its own link was opened before its files were allowed again, and what that link added has none of them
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
      // `saveTo` here rather than through a following `set-location`: this handler is UNQUEUED, so a
      // command sent after it would run first and find no entry to patch. See client.addTorrentFile.
      const saveTo = m.saveTo === 'browser' || m.saveTo === 'folder' ? { saveTo: m.saveTo as SaveLocation } : {}
      // somebody answered, so what it was set to before goes: with every file ticked, none left out earlier stays out
      const answered = typeof m.firstLast === 'boolean'
      // The engine answers a torrent it already holds with that torrent's handle, whose entry stays as it is. The page is
      // told, since its own check cannot see a torrent whose hash the poll below has not found yet. A non-temporary add
      // keeps one the player holds, as a magnet's add does.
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
      // ephemeral is passed through: the first-run sample belongs in the cache the budget pass may
      // reclaim rather than in the library for good
      // Its hashes alone, which are what its file's magnet starts with. Known from the first state on, since the page
      // draws a torrent without them beside its own entry, as two.
      let made = file?.magnet.replace(/&dn=.*/, '') ?? ''
      track(h, made, named, savePath, m.ephemeral === true)
      // The add dialog's answers, as a restore applies an entry's: nothing could be sent for this handle before it existed.
      // Held in upload mode until the pump writes the plan, as a page's magnet is: a .torrent has its layout from the
      // add, so libtorrent would ask for pieces before that pump, which is also where the pause lands.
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
      // a tick brings its add alert, and with that its files, so its row has its name at once
      session.tick()
      pumpAlerts(session)
      // the alert has the infohash too, for a file only the engine can read
      let hash = named
      for (let i = 0; i < 40 && !hash && !(hash = session.infohash(h)); i++) await new Promise((r) => setTimeout(r, 250))
      // read before the check below, as nothing may wait between that check and the track
      const known = (await loadList()).find((e) => sameInfoHash(e.infoHash, hash))
      // a remove or an account switch during the poll already tore this handle down, and re-tracking would resurrect a torrent with no persisted entry
      if (!handles.includes(h)) return
      if (!hash) {
        session.removeTorrent(h, true)
        untrack(h)
        answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'Could not read that torrent', defaultMessage: 'Could not read that torrent' }) })
        return
      }
      // under the listed spelling of its hash, else the one it was asked for by, as an add by magnet is
      const asked = typeof m.magnet === 'string' ? magnetInfoHash(m.magnet) : null
      const ih = known?.infoHash ?? (asked && sameInfoHash(asked, hash) ? asked : hash)
      /*
       * The magnet is the torrent's identity everywhere (list, /watch URL, player match): the one it came
       * by, else the listed one, for the name and the trackers they carry. The page joins a running torrent
       * to its entry by the hash its magnet names, so one spelled otherwise will not do.
       *
       * Without either it is made of the hashes, and has to be a magnet a client can actually resolve.
       *
       * `session.infohash` answers with the v1 hash when there is one and the v2 hash otherwise, so a
       * V2-ONLY torrent comes back as 64 hex characters. Pasting those after `urn:btih:` produces a
       * string libtorrent's own parser rejects (`parse_magnet_uri` takes 40 hex or 32 base32 and
       * nothing else), which is silent until something feeds the magnet back in: pressing Download on
       * a second device, which has the list and no `.torrent` bytes, answers "could not be read",
       * permanently.
       *
       * The v1 form is left EXACTLY as it was, because every entry already in somebody's library
       * carries that string and it is compared, not re-derived.
       */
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
      /*
       * Released HERE and not by the page, because the gap is between the two.
       *
       * The page cannot know when to let go: this handler is unqueued and spends up to ten seconds
       * polling for the infohash, so a release sent right after the add runs on the command queue
       * FIRST, and the directory would sit unclaimed for that whole poll. The entry above is what
       * makes it claimed, so the reservation ends on the line after it and not before.
       */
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
      // The engine reuses a handle number for the same infohash, so a read that arrives after the
      // budget pass evicted its torrent would otherwise attach to whatever is added under it next.
      if (!handles.includes(m.handle)) {
        post({ type: 'read-error', id: m.id, error: TORRENT_REMOVED })
        return
      }
      // Wanting bytes the disk lacks is what puts a torrent back to work, whether or not the reader is a
      // player. A read of bytes on disk leaves a parked one parked: the library's pictures and its Save
      // woke every one, and a 276 MB film downloaded its last 56 MB (swarm rig, 2026-11-14). A quiet
      // read of bytes not on disk is refused below.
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
        // Bound each attempt so stalled requests can be reassigned while the rest keeps downloading.
        for (let attempt = 0; ; attempt++) {
          // A partial read waits on just its first missing piece. Reassigning the
          // rest of the original request too would interrupt the next reads.
          const len = m.partial ? partialLen(m.handle, m.fileIndex, m.offset, m.len) : m.len
          try {
            /*
             * `deadlineMs: null` for a bulk reader, and it is the larger half of the fix.
             *
             * The default is 0, which asks libtorrent to treat every piece covering this read as due
             * NOW. An export reads 8 MiB at a time, so that is dozens of pieces marked maximally
             * urgent at once, and the time-critical rescue answers by requesting them from several
             * peers each and discarding the copies that arrive second. MEASURED on a 1446 MB torrent:
             * turning this one option off took the waste from 879 MB to 148 MB. The window ladder
             * above accounts for the rest.
             *
             * A player keeps the deadline. It is reading 2.5 MB at the playhead with a frame due, and
             * a duplicated block that arrives in time is exactly the trade the rescue exists to make.
             */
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
            // Take the blocking pieces back from whatever peers are sitting on them.
            //
            // Nothing else does, and that is the whole reason a read can stall while the torrent
            // runs at full speed. Once every block of a piece is outstanding, libtorrent's rescue
            // for a late time-critical piece is gated behind `m_average_piece_time > 0`, which
            // stays 0 until a deadlined piece has completed ONCE, so it is inert for exactly the
            // first pieces of a file. `cancel_non_critical` would reclaim them but deliberately
            // skips pieces with a deadline, i.e. the ones playback is blocked on. And the sequential
            // walk cannot cover for it either: `piece_picker::pick_pieces` skips `top_priority`
            // pieces in its in-order loop, and a deadline sets exactly that priority, so the walk
            // steps over the window and downloads the rest of the file instead. That is what
            // "168 MB downloaded, still 0:00" is: the head is stranded, everything after it is not.
            //
            // Cancelling only drops OUTSTANDING requests, so no received block is thrown away, and
            // it is done after a full attempt has already elapsed rather than on a merely slow peer.
            for (const piece of missing.slice(0, CANCEL_PER_STALL)) {
              session.cancelPieceRequests(m.handle, piece)
            }
            // Keep the current playhead: a stalled index probe or an old read must not undo a seek.
            const claim = m.viewer ? viewers.get(m.handle)?.get(m.viewer) : undefined
            if (m.prioritize !== false && m.viewer && claim && !claim.held) {
              applyViewing(m.handle)
            }
          }
        }
      // the handle check keeps a torrent that was given up mid-read from leaving an entry behind
      } finally { inFlight.delete(m.id); if (!m.viewer && handles.includes(m.handle)) lastReadAt.set(m.handle, Date.now()) }
    } else if (m.type === 'cancel-read') {
      waitingReads.delete(m.id)
      /**
       * The reader has gone away, so the read stops rather than going on planning the swarm.
       *
       * Dropping the id is the whole mechanism: the read loop above re-checks `inFlight` after every
       * attempt and returns the moment its id is missing, which happens at most one attempt later.
       *
       * What that prevents is not wasted work, it is a claim coming back from the dead. A stalled
       * read re-anchors its viewer between attempts, and an export's reads travel under the PAGE's
       * viewer id, so an abandoned read promoted the page's held claim back to an active one and the
       * torrent carried on downloading a file somebody had already cancelled.
       */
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
      // A page offers the folders it may read. Last one wins, deliberately, because the newest offer is the one whose
      // grants were checked most recently. A page of an older version offers one or null, and knows of no film elsewhere.
      folders = m.folders ?? (m.folder ? [m.folder] : [])
      waiting = m.waiting !== false
      nextLook.clear()
      // what stopped for want of a folder goes on at once
      if (folders.length) recovery.retryNow(Date.now())
    } else if (m.type === 'find-files') {
      post({ type: 'answer', id: m.id, value: await startFromFolders(session, m.infoHash) })
    } else if (m.type === 'set-temporary') {
      /**
       * The one place a PERSON changes this, and the only writer that has to move both halves.
       *
       * The list entry and the engine's `ephemeralHandles` are two records of one fact, and the last
       * two bugs here were both of them drifting apart. So this writes both, in one handler, with no
       * await between them that a page could observe half of.
       *
       * `staysEphemeral` cannot serve this and must not be wired into it. That function answers
       * "does an ADD leave this in the cache", so it can clear the flag and can never set it:
       * routing a demote through it would be a silent no-op that looks like a working button.
       */
      if (typeof m.infoHash === 'string') {
        const temporary = m.temporary === true
        const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
        if (h !== undefined) {
          if (temporary) { ephemeralHandles.add(h); setCtrlFlag(h, 'seedBypass', false) }
          else {
            ephemeralHandles.delete(h)
            // Kept, so the reason it was parked no longer applies. `wake` is what a read or a viewer
            // already uses for this: it clears the idle pause, resumes, and holds off recovery.
            // Without it a promoted torrent would sit paused for a rule it is no longer under, which
            // is the exact state this whole feature exists to make visible.
            wake(h)
          }
          if (activeViewers(h).length) applyViewing(h)
        }
        await patchList(m.infoHash, { ephemeral: temporary, ...(temporary ? { seedBypass: false } : {}) })
      }
    } else if (m.type === 'export-start') {
      // a fresh blob for the metadata and the chunk files holding bytes; only a chunked cache torrent
      // can be handed over, since the tab keeps what it receives as the same chunk files, and not a held
      // one, whose blob would bring the tab's copy back in upload mode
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
      // the row a tab shows while it copies a torrent in from the player, which also keeps the orphan
      // sweep off the directory it copies into, so the tab writes nothing before this answers
      if (typeof m.infoHash !== 'string' || typeof m.magnet !== 'string') throw new Error('nothing to list')
      const at = Date.now()
      await upsertList({ infoHash: m.infoHash, magnet: m.magnet, savePath: cacheSavePathFor(m.infoHash), addedAt: at, lastUsedAt: at, ephemeral: false, started: true, paused: false })
      post({ type: 'answer', id: m.id, value: true })
    } else if (m.type === 'import') {
      // the copy that landed, added with a blob claiming only the pieces the tab checked, which
      // libtorrent believes without reading the files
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
      // a page is about to write into `/dl/<infoHash>` before any torrent exists there; see
      // `reservedHashes`. Idempotent, and releasing one that was never held is not an error.
      if (typeof m.infoHash === 'string' && m.infoHash) {
        if (m.on === false) reservedHashes.delete(m.infoHash)
        else reservedHashes.add(m.infoHash)
      }
    } else if (m.type === 'set-location') {
      // intent only. The move that follows is decided by a page, which is the realm that can see
      // whether the torrent has finished and whether the folder is reachable right now.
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
            /*
             * Already here, so this device's entry wins: everything else on it describes what THIS
             * browser is doing and must not be replaced by another machine's view.
             *
             * Metadata is the exception, and only to FILL A GAP. An entry added before metadata was
             * synced, or on a device that never reached the swarm, has no name and no size, and the
             * incoming copy is the only place either exists. Never an overwrite: a local value was
             * read off the torrent itself and is at least as good as a mirrored one, but for a file
             * list stored before 2026-12-23, which does not say its files' numbers in the engine's list.
             */
            if (mine.name === undefined && meta.name !== undefined) { mine.name = meta.name; changed = true }
            if (mine.size === undefined && meta.size !== undefined) { mine.size = meta.size; changed = true }
            const numbered = (files?: Persisted['files']) => files?.some((f) => f.index !== undefined)
            if (meta.files && (!mine.files || (numbered(meta.files) && !numbered(mine.files)))) { mine.files = meta.files; changed = true }
            if (e.private === true && mine.private !== true) {
              mine.private = true
              newlyPrivate.push(mine.infoHash)
              changed = true
            }
            /*
             * THE COUNTERS ARE THE SECOND EXCEPTION, and they are merged rather than filled.
             *
             * Local-wins is right for everything that describes what this browser is doing, and wrong
             * for a total that both machines have been adding to: whichever device mounted last would
             * discard the other's count and then publish that discard, which is worse than not
             * syncing at all because there would be something to lose.
             *
             * `mergeTotals` takes the HIGHEST of each, which is the merge the owner asked for and the
             * only one that survives whole-file writes racing each other: a maximum is commutative,
             * associative and idempotent, so a write lost to a race is republished in full by the
             * next one. See uptime.ts.
             */
            const merged = mergeTotals(storedTotals(mine), storedTotals(e))
            const higher = TOTAL_KEYS.filter((key) => (mine[key] ?? 0) !== merged[key])
            // each pass of an open page imports, and starting a running torrent's count over at every one puts off its writes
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
          // a library entry from another device, never a cache one: the cache is device-local and is not backed up
          // ...including the counters it arrives with: this device has never run it, so the other
          // machine's totals are the whole of what is known about it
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
      // The list, its resume/torrent blobs AND the payload. This used to leave the bytes on disk so
      // that switching back to the account that owns them adopted the data instead of downloading
      // it again, but the list is the only record there is: once the entry is gone nothing can show
      // that data, restart it, export it or reclaim it, and it counts against the origin's budget
      // for good. The orphan sweep would take it minutes later regardless, so it goes here, at the
      // moment and for the reason a person could understand.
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
      // whatever happens next, it is the user's decision now and not an idle cache torrent's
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
      // the engine forgets every piece before it starts hashing, so the saved blob now describes a have-set that no longer exists
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await del(resumeKey(ih)).catch(() => {})
      // lets the finished torrent snapshot itself again after the check, rather than leaving the resume key deleted for good
      resumeSaved.delete(m.handle)
      failReads(m.handle, forPage.formatMessage({ id: 'torrent rechecking', defaultMessage: 'torrent rechecking' }))
      // pausing takes a torrent out of the only rotation that starts checks, so wantPaused has to go
      // too. Neither want is recorded in its place: forceRecheck clears the pause itself, and the
      // check is libtorrent's queue to start.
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
      // only the schedule moves: a stalled torrent is not paused, so resuming it here would do nothing at all
      recovery.retry(m.handle, Date.now())
    } else if (m.type === 'flush-resume') {
      // the page replaces this engine as soon as it is answered, and answered at once it left a download that
      // had just completed with the blob of before its first piece
      await Promise.all(handles.map(saveChanged))
      // a page that asked waits for this before it replaces the engine
      if (m.id !== undefined) post({ type: 'answer', id: m.id })
    } else if (m.type === 'watch') {
      // a move carrying a read length is a reader advancing, so it takes the same re-anchor test a read
      // takes; without one it is a user seek, which moves the anchor unconditionally
      if (m.readLen != null) anchorSequential(m.viewer, m.handle, m.fileIndex, m.fromOffset ?? 0, m.readLen)
      else watch(m.viewer, m.handle, typeof m.fileIndex === 'number' ? m.fileIndex : (m.prepare === true ? -1 : 0), m.fromOffset ?? 0, m.held === true, m.bulk === true ? true : undefined, m.prepare === true, Array.isArray(m.needs) ? m.needs : undefined)
      pumpWhileWaiting()
    } else if (m.type === 'unwatch') {
      unwatch((viewer) => viewer === m.viewer)
      await moveUnread(session)
    } else if (m.type === 'set-flags') {
      // The engine owns the result, not the caller: some combinations are refused and `paused` is
      // also driven by auto-management, so nothing is echoed back here. The next status broadcast
      // carries the torrent's real flags and the UI reads its checkboxes from that.
      setSwitches(m.handle, m.flags >>> 0, m.mask >>> 0)
      // a flag change is worth persisting, and the engine sets need_save_resume for exactly that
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
      // nothing else would: they are no part of what tells a blob from the one before it
      void saveChanged(m.handle)
      post({ type: 'answer', id: m.id, value: refused })
    } else if (m.type === 'queue-move') {
      session.moveInQueue(m.handle, m.where)
      await keepQueueOrder(session)
    } else if (m.type === 'set-limits') {
      // Stored as well as applied, for the same reason the piece plan is: the engine's copy does not
      // outlive the session, and a handle names a different torrent after a handover, so a ceiling
      // kept only in libtorrent's head is gone on the next reload with nothing on screen to say so.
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
      // When a worker runs, it is the sole writer of RATE_LIMITS_KEY on the serialized command lane so two tabs cannot
      // interleave a read-modify-write; settings sync writes IDB only when no engine session is running.
      // Persist to IndexedDB before updating `sessionLimits` and pushing `postState()`, ignoring an IDB write error so live rate limits still apply.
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
      // a panel closing must clear this, or the engine keeps paying for a list nobody reads
      const next = typeof m.handle === 'number' ? m.handle : null
      if (next !== inspecting) {
        inspecting = next
        // the new subject's trackers are wanted immediately rather than up to TRACKER_POLL_MS later
        trackersPolledAt = 0
      }
    } else if (m.type === 'torrent-detail') {
      // Per-asker peers and trackers, without touching `inspecting` so an open details panel keeps its own torrent.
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
      // viewer ids are prefixed with the id of the tab that handed them out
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

// command handlers read, modify and write one shared IndexedDB list across awaits, so two of them interleaving can drop an entry or post a stale list
// add-torrent-file is unqueued because its infohash poll can hold the lane for ten seconds; it guards itself instead, with the handle re-check after the poll
// read, export-chunk and torrent-detail are unqueued because reads are pure, and playback must never wait behind a list mutation
// read-magnet too, which waits minutes for a magnet nobody shares, find-files, whose walk may take as long, and serve,
// which touches no list
// set-folders, so that a find-files sent after it looks in the folders it names
const UNQUEUED = new Set(['read', 'cancel-read', 'add-torrent-file', 'export-chunk', 'torrent-detail', 'read-magnet', 'find-files', 'set-folders', 'set-folder', 'serve'])
let commands: Promise<void> = Promise.resolve()
/** A step of the engine's own in the commands' lane. */
const inLane = (step: () => Promise<void>) =>
  (commands = commands.then(step).catch((err) => console.error('[worker] a step of the engine failed', err)))
// Queued resume/force-start (and any trailing watch on that handle) that an unqueued `read` must wait behind.
const resumingCommands = new Map<number, Promise<void>>()
// Read ids currently parked awaiting `resumingCommands`, so `cancel-read` can drop them before `readsByHandle` is populated.
const waitingReads = new Set<number>()

self.addEventListener('message', (e: MessageEvent) => {
  const m = e.data
  if (!m || typeof m !== 'object' || typeof m.type !== 'string' || !OWN.has(m.type)) return
  // Ahead of every command and of an engine still starting, which may hold its port already: the page ends this
  // worker as soon as it is answered, and the relay keeps whatever is still open then.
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
  // on arrival rather than once done, as a command may wait in the queue: the answer is how a page tells this engine
  // from an older one, which drops the command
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

// before ready no session will ever exist here, so the page has to be told; after ready it is one command's problem, not the engine's
init().catch((e: any) => post({ type: readyPosted ? 'error' : 'fatal', message: String(e?.stack ?? e) }))
