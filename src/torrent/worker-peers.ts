import type { Session, TorrentStatus, TrackerInfo } from 'libtorrent-wasm'
import type { SwarmSession } from 'libtorrent-wasm/webtorrent'
import type { ObservedStatus } from './recovery'
import { ACTIVE_STATES } from './recovery'
import { hasMissingWantedPiece } from './missing-pieces'
import { NO_INBOUND, countInbound, normalizePeers } from './inbound'
import type { WebrtcPeers } from './webrtc-peers'
import { WEBRTC_PEERS } from './vpn-config'
import { directPeers, relayPeers } from './webrtc-peers'
import { vpn, sockets, deviceSockets, transport, session, plugins, nzb, handles, byHandle, recovery, post, ephemeralHandles, planByHandle, viewers } from './worker-state'
import { isStoppedOnPurpose, run } from './worker-control'
import { reading } from './worker-magnet'
import { activeViewers } from './worker-viewing'

export const noPeersSince = byHandle<number>()
export const unavailableSince = byHandle<number>()

export const TRACKER_POLL_MS = 5_000

// for every watched torrent, whose download count the player shows: `inspect` has one subject per engine
let swarmPolledAt = 0

// Slower than the 500 ms pass, as it asks every torrent: thirty with forty peers each are over a thousand records
// across the wasm boundary. The last answer holds between polls.
const PEER_POLL_MS = 2_000
let peersPolledAt = 0
export let inboundNow = NO_INBOUND
export let dhtNodes = 0
let dhtReadAt = 0

export const pollPeers = (live: Session, now: number) => {
  // counted off the peer lists, as `Reachability.inbound` is a running total since the session began
  if (now - peersPolledAt >= PEER_POLL_MS) {
    peersPolledAt = now
    for (const h of handles) void live.peers(h)
  }
  inboundNow = countInbound(handles.map((h) => normalizePeers(live, live.lastPeers(h))))
  if (now - dhtReadAt >= 1_000) {
    dhtReadAt = now
    dhtNodes = live.dhtNodes()
  }
  if (viewers.size && now - swarmPolledAt >= TRACKER_POLL_MS) {
    swarmPolledAt = now
    for (const h of viewers.keys()) void live.trackers(h)
  }
}

// with no way to libtorrent's own trackers each ask fails at once, which says nothing about them
const notContacted = (tracker: TrackerInfo): TrackerInfo => ({ ...tracker, message: '', fails: -1, updating: false, nextAnnounceIn: -1 })
// the WebSocket trackers WebRTC peers are found through are no trackers of libtorrent's, so its list lacks them
export const withWebrtcTrackers = (h: number, own: TrackerInfo[]) => [...(transport() === 'direct' ? own.map(notContacted) : own), ...webrtc?.trackers(h) ?? []]

export let webrtc: WebrtcPeers | null = null
export let closing = false
/** The page asks for the relay's sockets back right before it ends this worker. */
export const closeSockets = async () => {
  closing = true
  webrtc?.close()
  nzb.closeAll()
  await sockets.close()
}

// pauseTorrent closes the peers immediately, but status can still say running on the swarm's next
// timer tick. Honor the worker's stop then, or the tracker gets another start before the next report.
const swarmSession = (live: Session): SwarmSession => ({
  status: (h) => {
    const status = live.status(h)
    return status && !status.paused && isStoppedOnPurpose(h) ? { ...status, paused: true } : status
  },
  torrents: () => live.torrents(),
  infohash: (h) => live.infohash(h),
  isPrivate: (h) => live.isPrivate(h),
  webSocketTrackers: (h) => live.webSocketTrackers(h),
  hasStreamWindow: (h) => live.hasStreamWindow(h),
  hangUps: (h) => live.hangUps(h),
  peers: (h, timeout) => live.peers(h, timeout),
  addPeerStream: (h, socket) => live.addPeerStream(h, socket),
})

/** Only once a torrent is to run: behind the relay it takes a 1 MB file, a socket and a connection. */
export const findWebrtcPeers = () => {
  if (!WEBRTC_PEERS || webrtc || closing || !session || !(reading.size || handles.some((h) => !isStoppedOnPurpose(h)))) return
  const swarm = swarmSession(session)
  webrtc = vpn ? relayPeers(swarm, sockets) : directPeers(swarm, post)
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

/**
 * How each torrent gets on with its swarm: one that stalled or failed is started again, and it is noted since when one has
 * nobody, or nobody with a piece it wants.
 */
export const observeSwarms = (live: Session, now: number) => {
  recovery.retain(new Set(handles))
  for (const h of handles) {
    const st = live.status(h)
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
        files: live.files(h),
        bitfield: live.bitfield(h),
        pieceAvailability: live.pieceAvailability?.(h) ?? null,
        wanted,
      })
      if (missing) {
        if (!unavailableSince.has(h)) unavailableSince.set(h, now)
      } else {
        unavailableSince.delete(h)
      }
    }
  }
  if (reading.size || noPeersSince.size) deviceSockets?.retryWhileSearching(now)
  for (const { handle, reason } of recovery.due(now)) {
    // a stalled one is stopped first, as that makes libtorrent announce to its trackers again
    if (reason === 'stalled') live.pauseTorrent(handle)
    run(handle)
  }
}
