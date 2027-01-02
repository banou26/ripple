import type { TorrentFiles, TorrentStatus, TrackerInfo } from 'libtorrent-wasm'
import type { RecoveryState } from './recovery'
import type { Totals, Uptime } from './uptime'
import type { PeerInfo } from './plugin-peers'
import type { WebSeedInfo } from './nzb-peers'
import { normalizePeers } from './inbound'
import { magnetExtras } from './torrent-export'
import { transport, session, plugins, nzb, storage, handles, magnetByHandle, initialWebSeedsByHandle, recovery, post, ephemeralHandles, isRefused } from './worker-state'
import { isUserPaused, stopReasonOf } from './worker-control'
import { sessionLimits, totalsOf, sessionUptimeOf } from './worker-entry'
import { noPeersSince, unavailableSince, TRACKER_POLL_MS, inboundNow, dhtNodes, withWebrtcTrackers } from './worker-peers'
import { windows, tooBig } from './worker-viewing'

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
  /** Stopped until the device is on Wi-Fi again. */
  waitsForWifi?: boolean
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
  webSeeds?: WebSeedInfo[]
  canEditWebSeeds?: boolean
  /** Bytes it takes in browser storage, absent before the first measure and for a torrent in a folder. */
  storageBytes?: number
  /**
   * How many connected peers have each piece, seeds included, one entry a piece. Absent before the file list, and
   * while libtorrent keeps no count: for a torrent that has every piece, or one checking its files. Transferred.
   */
  availability?: Uint16Array
}

export const webSeedsOf = (handle: number, peers: readonly PeerInfo[]): { webSeeds: WebSeedInfo[], canEditWebSeeds: boolean } => {
  const live = session
  const readLive = live ? Reflect.get(live, 'urlSeeds') : undefined
  const canEditWebSeeds = typeof readLive === 'function' && typeof Reflect.get(live!, 'addUrlSeed') === 'function'
  const urls = canEditWebSeeds
    ? (readLive as (h: number) => string[]).call(live, handle)
    : [...new Set([...(initialWebSeedsByHandle.get(handle) ?? []), ...magnetExtras(magnetByHandle.get(handle) ?? '').webSeeds])]
  const urlActive = urls.length === 1 && peers.some((p) => p.connectionType === 1 || p.connectionType === 2)
  const urlRows: WebSeedInfo[] = urls.map((url) => ({
    url,
    kind: 'url',
    protocol: /^https:/i.test(url) ? 'https' : 'http',
    active: urlActive,
    removable: canEditWebSeeds,
  }))
  return { webSeeds: [...urlRows, ...nzb.list(handle)], canEditWebSeeds }
}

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
      ...(stopReasonOf(h) === 'mobile-data' ? { waitsForWifi: true } : {}),
      windowed: windows.has(h),
      ephemeral: ephemeralHandles.has(h),
      ...(tooBig.has(h) ? { tooBig: true } : {}),
      ...(stopped?.message && isRefused(h) ? { refused: true } : {}),
      ...(noPeersSince.has(h) ? { noPeersSince: noPeersSince.get(h) } : {}),
      ...(unavailableSince.has(h) ? { unavailableSince: unavailableSince.get(h) } : {}),
      swarmDownloads: Math.max(-1, ...(session?.lastTrackers(h).map((t) => t.downloaded) ?? [])),
      uptime: totals,
      sessionUptime: sessionUptimeOf(h),
      totals,
    }
  })

let inspecting: number | null = null
let trackersPolledAt = 0
/** The torrent whose peers and trackers ride on the state, or none. */
export const inspect = (handle: number | null) => {
  if (handle === inspecting) return
  inspecting = handle
  trackersPolledAt = 0
}
/** With the next state, not up to {@link TRACKER_POLL_MS} later. */
export const pollTrackersSoon = () => { trackersPolledAt = 0 }

// measured on that poll, as a measure reads every file with no handle open
let inspectedBytes: { handle: number, bytes: number | null } | null = null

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
  const peers = plugins.mark(normalizePeers(session!, session!.lastPeers(handle)))
  const availability = session?.pieceAvailability(handle)
  const seeds = webSeedsOf(handle, peers)
  return {
    handle,
    peers,
    trackers: withWebrtcTrackers(handle, own),
    webSeeds: seeds.webSeeds,
    canEditWebSeeds: seeds.canEditWebSeeds,
    storageBytes: inspectedBytes?.handle === handle ? inspectedBytes.bytes ?? undefined : undefined,
    ...(availability?.length ? { availability } : {}),
  }
}

// Every state message is built here: the page reads a missing `detail` as none, which empties an open panel. The limits
// ride it so that every tab shows those in force, as idb-keyval has no change notification.
export const postState = () => {
  const detail = inspectDetail(Date.now())
  post({
    type: 'state', torrents: snapshot(), transport: transport(), reachable: session!.reachable(), inboundNow, dhtNodes,
    detail, rateLimits: { ...sessionLimits },
  }, detail?.availability ? [detail.availability.buffer] : [])
}
