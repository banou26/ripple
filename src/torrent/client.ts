import type { Persisted, Reachability as EngineReachability, TorrentDetail, TorrentSnapshot as WorkerTorrentSnapshot } from './worker'
import type { TrackerInfo } from 'libtorrent-wasm'
import type { PeerInfo, PluginServe } from './plugin-peers'
import type { RateLimits } from './rate-limits'
import type { InboundNow } from './inbound'

import { NO_INBOUND } from './inbound'

import { normalizeLimits } from './rate-limits'
import type { Removal, SaveLocation } from './library'
import type { Chunk, Offer } from './handover'
import type { TorrentFormat } from './make-torrent'
import type { Transport, TransportFactory, TransportHost } from './engine-protocol'
import type { SourceRef } from './walk-source'
import type { EngineTransport } from './vpn-config'
import type { StorageFull } from './storage-budget'

import { RTCPeerConnection } from '@banou/ponyfill/webrtc'
import { relayWorker } from '@fkn/lib'
import { servePeerLinks } from 'libtorrent-wasm/webtorrent/page'

import { intl, wordsOf } from '../i18n'

import { createChannelTransport, serveFollowers } from './engine-share'
import { createRecentRateTracker } from './recent-rate'
import { CHECKING_STATES } from './recovery'
import type { Election } from './engine-election'
import { elect } from './engine-election'
import { ASKS, ENGINE_LOCK, ENGINE_RESET, hasWebLocks, isSessionScoped, newClientId } from './engine-protocol'
import { createGate } from './gate'
import { ICE_SERVERS } from './vpn-config'
import { vpnFollower } from './vpn-follow'
import { engineVpnState } from './vpn-status'
import { onVpnStored, storeVpn, vpnOn } from './vpn-setting'
import { hasStoredSeedingPolicy, normalizeSeedingPolicy, onSeedingPolicyStored, readSeedingPolicy } from './seeding-policy'
import type { SeedingPolicy } from './seeding-policy'
import { pageWorkRunning } from '../utils/page-work'

export type { Persisted, TorrentDetail }
/**
 * The engine's reachability as this page holds it. `healingLong` is the page's own: a listener has been healing with
 * none up for a minute without a break, by this page's clock, since the engine sends no time.
 */
export type Reachability = EngineReachability & { healingLong?: boolean }
export type TorrentSnapshot = WorkerTorrentSnapshot & { displayDownloadRate: number }

// a read waits for the covering pieces to land, which never settles if they never arrive; every caller retries.
// Above the worker's longest read (READ_ATTEMPTS and READ_RECONNECTING_ATTEMPTS in worker.ts).
const READ_TIMEOUT = 240_000
// how long any other question to the engine waits for its answer
const ASK_TIMEOUT = 120_000
// and find-files, which may go through every file of the person's folders first
const FIND_FILES_TIMEOUT = 600_000
// how long the engine gets to write its resume data before a change of the VPN replaces it
const FLUSH_TIMEOUT = 2_000
// how long an engine worker gets to close what it holds at the relay before it is ended, its own limit being 1 s
const CLOSE_TIMEOUT = 1_500
// how long a tab waits to hear its copy is listed: an engine on an older build drops a command it
// does not know, and the player stops sending after as long without an answer
const IMPORT_START_TIMEOUT = 30_000
// how long a Download on many rows waits for the engine to say it knows the command, which it answers on arrival
const START_MANY_TIMEOUT = 5_000
// the engine posts its state every 500 ms, so a reading this old is no longer known: no readout keeps a stale word
const REACHABLE_STALE_MS = 10_000
const HEALING_LONG_MS = 60_000

export type TorrentClient = {
  ready: Promise<void>
  onState: (cb: (torrents: TorrentSnapshot[]) => void) => () => void
  /** `synced` marks a list the account's sync wrote (an import, or another account's), rather than an edit here. */
  onList: (cb: (list: Persisted[], synced: boolean) => void) => () => void
  onStorageUnavailable: (cb: () => void) => () => void
  /** The origin is out of room and the engine has nothing left it is allowed to reclaim. See `stopsTorrent`. */
  onStorageFull: (cb: (full: StorageFull) => void) => () => void
  onWorkerError: (cb: (error: { message: string, fatal: boolean }) => void) => () => void
  /** A failed add this tab or another made without an `addId`. */
  onAddFailed: (cb: (message: string) => void) => () => void
  /** The engine's answer, in every tab, to an add sent with an `addId`; `already` when the library kept it before. */
  onAddAnswer: (cb: (answer: { addId: string, added: boolean, already: boolean }) => void) => () => void
  /**
   * Where inbound peers can reach this session. Latched, so a late subscriber gets the last value; null once the
   * engine has said nothing for 10 s.
   */
  onReachable: (cb: (reachable: Reachability | null) => void) => () => void
  /**
   * How many peers are dialled IN right now, split by transport.
   *
   * Separate from `onReachable` rather than a field on it, because `Reachability` is the engine's own
   * type and every number on it is a running total since the session started. This one is counted in
   * the worker off the peer lists and is a different kind of fact, so it travels as one.
   */
  onInboundNow: (cb: (inbound: InboundNow) => void) => () => void
  /** How many nodes the engine's DHT knows, 0 while it is off. Latched, and silent until an engine has said. */
  onDhtNodes: (cb: (nodes: number) => void) => () => void
  /**
   * What the running engine reaches its peers through, which is what a readout shows: the stored choice says what
   * was asked for, and the engine follows it a moment later. Latched.
   */
  onTransport: (cb: (transport: EngineTransport) => void) => () => void
  /**
   * Peers and trackers for the one torrent {@link inspect} named, on every state broadcast.
   *
   * Not latched, unlike onReachable: a latched value would hand a newly opened panel the previous
   * torrent's peers, and a stale peer list is indistinguishable from a live one.
   */
  onDetail: (cb: (detail: TorrentDetail | null) => void) => () => void
  /**
   * Name the torrent whose detail should be computed, or null for none.
   *
   * The engine does the work for exactly one torrent, so this is not a subscription that stacks:
   * the last caller wins. A panel must clear it on close or the engine keeps paying for a list
   * nobody is reading.
   */
  inspect: (handle: number | null) => void
  /**
   * One-shot peers and trackers for `handle`, answered to this caller alone without disturbing {@link inspect}.
   * Resolves to null when `handle` is not running in this session.
   */
  torrentDetail: (handle: number) => Promise<{ peers: PeerInfo[], trackers: TrackerInfo[] } | null>
  /** Makes a plugin a peer of a torrent. Only from the tab that {@link owns} the engine, since a port reaches no other. */
  serve: (serve: PluginServe) => void
  /**
   * Turn libtorrent flags on and off: `mask` names the bits to touch, `flags` their new value.
   *
   * Fire and forget by design. The engine owns the outcome (it refuses some combinations, and
   * drives `paused` itself), so a caller reads the result off the next state broadcast rather than
   * assuming its request landed. Use `TORRENT_FLAG` from libtorrent-wasm for the bits.
   */
  setFlags: (handle: number, flags: number, mask: number) => void
  /** Announce to this torrent's trackers now. libtorrent rate limits it internally. */
  reannounce: (handle: number) => void
  /**
   * Add trackers to a torrent, running or not, kept with its resume data. Answers the urls the engine did not take:
   * any that is not an http, https, udp, ws or wss url. Rejects when the engine was replaced before it was asked.
   */
  addTrackers: (handle: number, urls: string[]) => Promise<string[]>
  moveInQueue: (handle: number, where: 'top' | 'up' | 'down' | 'bottom') => void
  /** Bytes per second, 0 for unlimited. Omit a side to leave it alone. Kept across reloads. */
  setLimits: (handle: number, limits: { down?: number, up?: number }) => void
  /**
   * The ceilings for everything at once, bytes per second, 0 for unlimited. Omit a side to leave it
   * alone.
   *
   * Held by the engine's own worker rather than by any page, so it survives the engine moving to
   * another tab. There is no getter to pair with this: subscribe with {@link onRateLimits} instead,
   * which reports what is actually in force.
   */
  setSessionLimits: (limits: { down?: number, up?: number }) => void
  setSeedingPolicy: (policy: SeedingPolicy) => void
  /** The session ceilings in force, replayed immediately to a new subscriber once anything is known. */
  onRateLimits: (cb: (limits: RateLimits) => void) => () => void
  latestRateLimits: () => RateLimits | null
  onOwnership: (cb: (owned: boolean) => void) => () => void
  owns: () => boolean
  onEngineReset: (cb: () => void) => () => void
  /** `removed` is the cloud's removals, applied to both the incoming list and this browser's own. */
  importList: (list: Persisted[], removed?: Removal[]) => void
  clearList: () => void
  /**
   * `ephemeral` marks a torrent the PLAYER asked for, or the first-run sample. Its bytes become a
   * cache the engine may reclaim under storage pressure; an add a person confirms leaves it off and
   * clears it for good.
   */
  /**
   * `hold` fetches the torrent's file list and then stops, transferring nothing until somebody
   * watches or reads it. For a page that offers a Download button rather than starting one.
   */
  addMagnet: (magnet: string, options?: { savePath?: string, ephemeral?: boolean, hold?: boolean, addId?: string }) => void
  /**
   * The bytes of a magnet's .torrent, to ask a person about it first: nothing is added, and a torrent that runs is left
   * as it is. Waits until its files are known, or `signal` aborts. Null for a magnet the engine refuses, which it has said.
   */
  readMagnet: (magnet: string, signal: AbortSignal) => Promise<Uint8Array | null>
  addTorrentFile: (
    bytes: Uint8Array,
    options?: {
      /** The magnet it came by, whose name and trackers the library keeps. Never one made from a private .torrent's own trackers. */
      magnet?: string
      savePath?: string
      ephemeral?: boolean
      /**
       * Where this torrent's files BELONG, written with the entry rather than set after it.
       *
       * `setLocation` cannot be used for this. `add-torrent-file` is deliberately unqueued, because
       * its infohash poll can hold the command lane for ten seconds, so a `set-location` sent after
       * it runs FIRST, finds no entry to patch, and does nothing at all. Silently: `patchList` on an
       * absent infohash is a no-op by design.
       *
       * It matters for a torrent created from a copied pick, whose bytes were just written into
       * browser storage. Leaving it unset means the global default applies, and somebody whose
       * default is a folder would have the app immediately copy the whole thing again.
       */
      saveTo?: SaveLocation
      /** Made on this device from the person's own files. See `Persisted.created`. */
      created?: boolean
      /**
       * The add dialog's answers, carried with the add for the reason `saveTo` is: the files to download (all when
       * absent), their first and last pieces first, in order, held paused, first in the queue. A `firstLast`, true or
       * false, says somebody answered, and what the torrent was set to before is then replaced.
       */
      wanted?: number[]
      firstLast?: boolean
      sequential?: boolean
      paused?: boolean
      top?: boolean
      addId?: string
    },
  ) => void
  /**
   * Publish a torrent the page just built from the user's own file or folder, and seed it from
   * there. `handles` is one entry per file, in the torrent's own file order, which is what the
   * storage backend indexes reads by; see `SourceLookup` in hybrid-storage.ts for why not by path.
   *
   * `null` marks a PAD FILE, which a hybrid or v2 torrent inserts between the person's files to push
   * each one onto a piece boundary. A pad has no file behind it and reads as zeroes. The nulls
   * occupy their positions rather than being filtered out, because libtorrent's file list carries
   * the pads and a dense array would serve one file's bytes for another from the first pad onward.
   */
  createSource: (torrent: {
    infoHash: string
    magnet: string
    bytes: Uint8Array
    handles: (SourceRef | null)[]
    name: string
    size: number
    format?: TorrentFormat
    /** The chosen piece length, which decides where the pads fall and so must survive a reload. */
    pieceLength?: number
    files: { name: string, size: number }[]
    /**
     * Whether the page managed to keep a handle that can re-open this source after a reload.
     *
     * False makes the entry a GHOST rather than an invisible row. `saveTo: 'source'` means the bytes
     * live outside the origin and the page holds the way back to them; where it does not, the entry
     * has to be something the list can show and somebody can remove, or it is stuck in the library
     * with no way out. See the ghost branch in `use-torrents.ts`.
     */
    reopenable?: boolean
  }) => void
  /**
   * Start a created torrent that is already in the library, on a later load, now that its source is
   * readable again. A picker grant does not survive a reload and regaining one needs a user gesture,
   * so this is the page's job rather than the restore loop's.
   */
  startSource: (infoHash: string, handles: (SourceRef | null)[]) => void
  start: (infoHash: string) => void
  /**
   * `start` for many rows in one command. An engine on an older build, in another tab, does not answer it, and each row
   * is then started on its own.
   */
  startMany: (infoHashes: string[]) => void
  removeMissing: (infoHash: string) => void
  /**
   * `signal` cancels the read IN THE WORKER, not just here.
   *
   * Abandoning a read page-side is not enough and the difference is visible: the worker retries a
   * stalled read for up to eighteen attempts, and re-anchors the viewer's claim between them, which
   * silently resurrects a claim the page has already handed back. So a reader that has gone away has
   * to say so.
   *
   * `partial` takes a shorter answer as soon as the first piece is in, for a reader that asks again for the rest.
   */
  read: (handle: number, fileIndex: number, offset: number, len: number, prioritize?: boolean, viewer?: string, signal?: AbortSignal, partial?: boolean) => Promise<Uint8Array>
  newViewerId: () => string
  /**
   * Move a viewer's anchor. Pass `readLen` when the move came from a read rather than from a user seek:
   * it routes through the same re-anchor test a read takes, which debounces small moves and refuses to
   * follow a demuxer index probe at the file's tail. A seek has neither of those and wants neither.
   */
  /**
   * `held` registers the claim WITHOUT asking for any bytes: nothing is prioritised and a cache
   * torrent stays parked. It is how a page says "this is open in front of somebody" so the storage
   * budget does not reclaim a torrent whose page is still on screen.
   */
  /**
   * `bulk` says this claim is a SAVE rather than playback, so the torrent is planned for throughput
   * and given no piece deadlines. Sticky: the worker carries it across the re-anchors a long export
   * makes, so it is passed once when the claim is taken. See the note on `Viewer` in worker.ts for
   * what it is worth (measured 1.617x the payload fetched without it, 1.011x with).
   */
  /**
   * `needs` names the files a save is to read, in its order: where the browser runs short of room, the ones it has read
   * give theirs to the ones to come.
   */
  watch: (viewer: string, handle: number, fileIndex: number, fromOffset?: number, readLen?: number, held?: boolean, bulk?: boolean, needs?: number[]) => void
  /**
   * Claim a file's head and tail ahead of playing it. Separate torrents start under a download cap
   * until active players finish their remaining bytes; same-torrent packs wait until then. Omitting
   * `fileIndex` lets the worker pick the largest video file once metadata arrives. The claim belongs
   * to `viewer`, so `unwatch` drops it and a player opening the file claims it as any other.
   */
  prepare: (viewer: string, handle: number, fileIndex?: number) => void
  unwatch: (viewer: string) => void
  pause: (handle: number) => void
  /** Hands the torrent back to libtorrent's queue, which starts it when a slot is free. */
  resume: (handle: number) => void
  /** Runs the torrent outside libtorrent's queue, across reloads, until a pause or resume. */
  forceStart: (handle: number) => void
  retry: (handle: number) => void
  recheck: (handle: number) => void
  remove: (handle: number, deleteFiles?: boolean) => void
  /**
   * Point a torrent at the other storage, with its files already copied there.
   *
   * The copy is the CALLER's job, because the code that writes into the user's folder lives in the
   * page along with the directory handle and already verifies what it wrote. This is only the engine
   * half: drop the old copy where dropping it is ours to do, forget the resume data, and re-add
   * against the new path so the storage is asked what it holds.
   */
  /**
   * Named by INFO HASH, unlike its neighbours, and that is the whole point.
   *
   * Every other command here is issued the instant somebody clicks, so the handle in it is at most
   * milliseconds old and the guard in `send` covers the rest. A move is not: the copy in front of
   * this runs in the page and takes MINUTES, and the out-of-folder direction never touches the
   * engine at all, so it sails through a handover the guard has no way to see. By the time this is
   * sent the epoch matches and the engine has listed its torrents, so it looks like any ordinary
   * command, and the number in it names whatever the new session assigned it.
   */
  /**
   * Ask the engine to write every torrent's resume blob now.
   *
   * Already sent on pagehide, and public because a resume blob is the only copy of a torrent's info
   * dictionary outside libtorrent's own memory, so rebuilding a .torrent needs one to exist. Cheap,
   * idempotent, and it writes to IndexedDB rather than to torrent storage, so it does not disturb a
   * page that has deliberately written nothing.
   */
  flushResume: () => void
  relocate: (infoHash: string, to: SaveLocation) => void
  /**
   * Record where a torrent's files belong, without moving anything.
   *
   * Separate from `relocate` because the two answer different questions. This is the user's intent,
   * which is worth remembering the moment they express it even when it cannot be acted on yet: a
   * folder cannot hold a download in progress, so choosing one for something still downloading is
   * stored now and carried out when it finishes.
   */
  setLocation: (infoHash: string, to: SaveLocation) => void
  /**
   * Keep the orphan sweep off `/dl/<infoHash>` while this page writes into it.
   *
   * Needed by exactly one caller: the copy that a created torrent's bytes go through before the
   * torrent exists. For the whole of that copy the directory has no list entry and no live handle,
   * which is precisely what the sweep deletes, recursively. Released in a `finally`, and re-asserted
   * automatically if the engine moves to another tab, whose worker starts with an empty set.
   */
  reserveStorage: (infoHash: string, on: boolean) => void
  /**
   * Whether Ripple may delete this torrent's bytes to make room, which is what "temporary" means.
   *
   * Keyed by infoHash rather than handle, like `setLocation` and unlike the flag calls: this is a
   * property of the library entry, and it has to be settable on a torrent whose handle this tab has
   * not seen yet. The engine moves its own record in the same handler, so the two halves cannot be
   * observed disagreeing.
   */
  setTemporary: (infoHash: string, temporary: boolean) => void
  /**
   * How this torrent should be downloaded when nobody is watching it: which files, and whether to
   * take the head and tail of each ahead of the middle.
   *
   * `wanted` is file indices, and leaving it out means all of them, which is NOT the same as an
   * empty array. Both are stored on the library entry as well as applied, because the engine's copy
   * does not survive a reload: the pass that hands a torrent back to ordinary downloading rewrites
   * the whole priority map.
   */
  setPlan: (handle: number, plan: { wanted?: number[], firstLast?: boolean }) => void
  /**
   * Stops downloading the file and deletes the bytes only it holds; the pieces it shares with a file still chosen
   * stay. Only for a torrent kept in its own directory in browser storage, and never the last file chosen.
   */
  deleteFile: (handle: number, fileIndex: number) => void
  /**
   * Deletes this torrent's local bytes in browser storage while keeping the library entry (`started: false`)
   * so it can be downloaded again later. Never touches files in a user folder or a created source.
   */
  deleteLocalFiles: (handle: number) => void
  /**
   * Offer the engine the directories this page may read now, the one new films are saved to first.
   *
   * The engine reads a folder-backed torrent through these, so they have to reach the realm the engine
   * runs in, which is not necessarily the tab the user clicked Allow in. Every tab with permitted
   * handles offers them, and the newest offer wins.
   *
   * `waiting` while the browser has yet to allow one of them, or a file in `placesKey` of a listed torrent, again. A
   * file the engine does not find may be there, so it looks for none and gives up on none until an offer without it.
   */
  setFolders: (folders: FileSystemDirectoryHandle[], waiting: boolean) => void
  /**
   * Share a listed torrent that does not run here from the person's own files: those in its `placesKey`, at its paths in
   * the folders offered, or found there by size. False when a file it needs is in none of them. Whether they are the right
   * ones is seen in the check that follows, which ends in Files missing when they are not.
   */
  findFiles: (infoHash: string) => Promise<boolean>
  /**
   * Hand a cache torrent to Ripple's own tab: its resume blob and the chunk files holding bytes, or
   * null when there is none to hand over. From here until `exportEnd` its window drops no chunk.
   */
  exportStart: (infoHash: string) => Promise<Offer | null>
  /** One chunk file of a torrent `exportStart` offered, as it is on disk now. */
  exportChunk: (infoHash: string, chunk: Chunk) => Promise<Uint8Array>
  exportEnd: (infoHash: string) => void
  /**
   * List a torrent being copied in from the player, before any of it is in the engine. Settles once
   * the entry is written, and rejects when the engine has not answered within 30 s.
   */
  importStart: (infoHash: string, magnet: string) => Promise<unknown>
  /** Add the copied torrent with a resume blob claiming only the pieces that were checked. */
  importTorrent: (infoHash: string, magnet: string, resume: Uint8Array) => void
  destroy: () => void
}

export type EngineClient = TorrentClient & {
  sendRaw: (msg: any) => void
  /** Send one of `ASKS` and wait for its answer; the leader forwards a follower's through this. */
  ask: (msg: { type: string, [key: string]: unknown }, ms?: number) => Promise<unknown>
  onRaw: (cb: (msg: any) => void) => () => void
  latestList: () => Persisted[] | null
  latestState: () => WorkerTorrentSnapshot[] | null
  latestReachable: () => Reachability | null
  latestInboundNow: () => InboundNow | null
  latestDhtNodes: () => number | null
  latestTransport: () => EngineTransport | null
  /** For the leader replaying state to a follower that just joined. Null before the first broadcast. */
  latestRateLimits: () => RateLimits | null
  started: () => boolean
  /** What the engine said as it ended, for a tab that was not there to hear it. Null while there is one to wait for. */
  ended: () => { type: 'storage-unavailable' | 'fatal', message?: string } | null
  useTransport: (factory: TransportFactory, owns: boolean) => void
  /**
   * Has this page's engine worker close every socket it holds at the relay, which keeps them when a worker is
   * only ended. Asked past the gate: an engine still starting may hold its port already. Resolves once the worker
   * has, or after 1.5 s, and never rejects.
   */
  closeSockets: () => Promise<void>
}

/** Whether the engine worker this page last started has the relay behind it. Null before it started one. */
let workerOnVpn: boolean | null = null

const workerTransport: TransportFactory = (host: TransportHost): Transport => {
  const onVpn = workerOnVpn = vpnOn()
  // the name tells the worker which engine to start, before it runs. Two literals, since the bundler reads the options
  const worker = onVpn
    ? new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'direct' })
  // the abort on destroy is load-bearing: a leaked relay neuters MessagePorts meant for the next worker
  const relayAbort = new AbortController()
  // relayWorker returns a promise, and this is the ONE call that bridges the worker's osra
  // transport to the broker. Dropping its rejection leaves a worker whose every socket call parks
  // with no listening, no error and nothing on screen, which is precisely the state that made a
  // missing relay port present as a transport fault and cost a long diagnosis.
  //
  // Not with the VPN off: that engine has no relay, and unbridged its worker cannot reach one.
  if (onVpn) {
    relayWorker(worker, { unregisterSignal: relayAbort.signal })
      .catch((e: unknown) => host.error(`relayWorker: ${e instanceof Error ? e.message : String(e)}`, true))
  }
  // with the VPN off the worker asks this page for its WebRTC connections, a worker having none
  let closeLinks = () => {}
  const onError = (e: ErrorEvent) => host.error(`${e.message} (${e.filename}:${e.lineno})`, false)
  const onMessage = (e: MessageEvent) => {
    if (e.data?.type !== 'peer-links') { host.message(e.data); return }
    // never for an engine behind the relay, whatever its worker asks: its page makes no connection of the browser
    if (!onVpn) closeLinks = servePeerLinks(e.data.port, { RTCPeerConnection, iceServers: ICE_SERVERS })
  }
  worker.addEventListener('error', onError)
  worker.addEventListener('message', onMessage)
  return {
    post: (msg, transfer) => worker.postMessage(msg, transfer),
    destroy: () => {
      worker.removeEventListener('error', onError)
      worker.removeEventListener('message', onMessage)
      relayAbort.abort()
      closeLinks()
      worker.terminate()
    },
  }
}

/**
 * Exported for tests ONLY. The app takes its client from `getTorrentClient`, which keeps exactly one
 * per browser because a libtorrent session holds an exclusive OPFS lock on every file it writes.
 * A second client built here talks to whatever transport the test hands it and opens no session.
 */
export const createTorrentClient = (): EngineClient => {
  const stateCbs = new Set<(t: TorrentSnapshot[]) => void>()
  const listCbs = new Set<(l: Persisted[], synced: boolean) => void>()
  const storageUnavailableCbs = new Set<() => void>()
  const storageFullCbs = new Set<(full: StorageFull) => void>()
  const workerErrorCbs = new Set<(error: { message: string, fatal: boolean }) => void>()
  const addFailedCbs = new Set<(message: string) => void>()
  const addAnswerCbs = new Set<(answer: { addId: string, added: boolean, already: boolean }) => void>()
  const ownershipCbs = new Set<(owned: boolean) => void>()
  const engineResetCbs = new Set<() => void>()
  const rawCbs = new Set<(msg: any) => void>()
  const reachableCbs = new Set<(r: Reachability | null) => void>()
  const inboundNowCbs = new Set<(i: InboundNow) => void>()
  let lastInboundNow: InboundNow | null = null
  const dhtNodesCbs = new Set<(nodes: number) => void>()
  let lastDhtNodes: number | null = null
  const transportCbs = new Set<(t: EngineTransport) => void>()
  let lastTransport: EngineTransport | null = null
  const rateLimitsCbs = new Set<(limits: RateLimits) => void>()
  const detailCbs = new Set<(d: TorrentDetail | null) => void>()
  // the reads waiting on the engine, and the asks with them, by id
  const reads = new Map<number, {
    resolve: (value: unknown) => void, reject: (e: unknown) => void, timer: number,
    /** Removes this read's abort listener from a signal an entire export shares. */
    off?: AbortController,
  }>()
  const recentRate = createRecentRateTracker()
  // names this tab to the others, and prefixes the viewer ids its players hand out
  const docId = newClientId()
  let readId = 0
  let viewerId = 0
  let resolveReady!: () => void
  const ready = new Promise<void>((r) => { resolveReady = r })
  const gate = createGate()
  let fatal: Error | null = null
  let started = false
  let transport: Transport | null = null
  let owned = false
  let lastList: Persisted[] | null = null
  let lastState: TorrentSnapshot[] | null = null
  let lastRawState: WorkerTorrentSnapshot[] | null = null
  let lastReachable: Reachability | null = null
  let reachableHeard: ReturnType<typeof setTimeout> | undefined
  let healingSince: number | null = null
  const hearReachable = (reachable: Reachability | null) => {
    lastReachable = reachable
    reachableCbs.forEach((cb) => cb(reachable))
  }
  // the engine is the only place these are true, and it cannot be asked, so this latches whatever
  // the last broadcast said rather than mirroring a copy the page keeps
  let lastRateLimits: RateLimits | null = null
  let storageIsUnavailable = false
  let storageIsFull: StorageFull = false
  let fatalMessage: string | null = null

  const settleRead = (id: number) => {
    const pending = reads.get(id)
    if (pending) {
      clearTimeout(pending.timer)
      // the abort listener is removed with it: an export shares ONE signal across every chunk, so a
      // listener left behind per read is thousands of retained closures on a large save
      pending.off?.abort()
      reads.delete(id)
    }
    return pending
  }

  const failReads = (error: Error) => {
    for (const id of [...reads.keys()]) settleRead(id)?.reject(error)
  }

  // only for an engine that is genuinely gone for good: `fatal` is permanent and silently swallows every later command
  const die = (error: Error) => {
    if (fatal) return
    fatal = error
    resolveReady()
    gate.open()
    failReads(error)
  }

  /*
   * Which engine this command was written for.
   *
   * Every reset bumps it, so a command that parked in the gate before a handover can see that it
   * woke up talking to a different engine than the one whose handle it is holding.
   */
  let epoch = 0

  /*
   * Whether THIS engine has named its torrents yet, which only a `state` does: the worker posts its stored list before
   * its engine has started. A handle exists only because some engine named it, so until then every handle a page still
   * holds was minted by its predecessor. That window is the seconds a new engine takes to open a session and restore the
   * library.
   */
  let listed = false

  // clearing `fatal` is the load-bearing part: without it a tab that saw one leader fail stays dead for good
  /**
   * Save directories this page has asked the engine not to sweep, so they can be asked again.
   *
   * The worker's own set is memory, so a handover to another tab starts with none of them and the
   * new leader would sweep a copy this page is still writing. Kept here rather than inferred there
   * because only the page knows it is mid-write.
   */
  const reserved = new Set<string>()

  // A page that never offered a folder has none to take back. One that may read none yet offers none, and the newest offer
  // wins, so that would take the folders from the tab that gave them.
  let offeredFolders = false

  const resetEngineState = (reason: string) => {
    failReads(new Error(reason))
    // Bumped before anything else, so a command parked in the gate can tell that the engine it was
    // aimed at is gone by the time the gate lets it through.
    epoch++
    listed = false
    started = false
    fatal = null
    fatalMessage = null
    storageIsUnavailable = false
    // an engine speaks of the storage only once it is full, so nothing else would take this back
    if (storageIsFull) storageFullCbs.forEach((cb) => cb(false))
    storageIsFull = false
    lastState = null
    lastRawState = null
    // a new engine reserves its own port, so the old one describes a session that no longer exists
    lastReachable = null
    healingSince = null
    // and may run on the other transport
    lastTransport = null
    lastList = null
    // keyed by handle, so across a handover it would credit one torrent's bytes to another
    recentRate.retain(new Set())
    gate.arm()
    engineResetCbs.forEach((cb) => cb())
  }

  const reportWorkerError = (message: string, isFatal: boolean) => {
    if (isFatal) fatalMessage = message
    // The first to hear is getTorrentClient's repair, which makes way for another engine and so clears the message. The
    // rest would keep it: when another tab runs that engine, no second reset comes to take it back.
    workerErrorCbs.forEach((cb) => cb({ message, fatal: isFatal && fatalMessage !== null }))
  }

  // waits on the gate again rather than once: a command caught mid-handover has to reach the new engine, not the gap between them
  const send = (msg: any, transfer?: Transferable[]) => {
    /*
     * Both halves are taken HERE, when the caller had the handle in its hand, rather than in
     * `attempt` below, which runs after the handover it is trying to survive.
     *
     * A session-scoped command is safe only if the engine that minted its handle is the engine that
     * will receive it. That fails in two ways and they need separate answers: the command was written
     * for this engine and then the engine was replaced under it, which `epoch` catches; or the engine
     * was already replaced and the number came off a row the page had not repainted yet, which only
     * `listed` catches, because by then the epoch has already settled on the new one.
     */
    const issued = epoch
    const aimed = listed
    const attempt = () => {
      if (fatal) return
      if (!started) { gate.wait(attempt); return }
      /*
       * Dropping this loses a click. Sending it acts on whatever torrent the new session happened to
       * give that number to, and `remove` carries `deleteFiles`. See SESSION_SCOPED.
       */
      if ((epoch !== issued || !aimed) && isSessionScoped(msg?.type)) {
        // A read or an ask is awaited, so dropping it in silence parks that caller for the whole
        // READ_TIMEOUT or ASK_TIMEOUT. Every caller already retries a failed read; none survives a
        // promise that never settles.
        if (msg?.type === 'read' || ASKS.has(msg?.type)) {
          settleRead(msg.id)?.reject(new Error(intl.formatMessage({
            id: 'the engine was replaced while this read was waiting',
            defaultMessage: 'the engine was replaced while this read was waiting',
          })))
        }
        return
      }
      transport?.post(msg, transfer ?? [])
    }
    gate.wait(attempt)
  }

  const ask = (msg: { type: string, [key: string]: unknown }, ms = msg.type === 'find-files' ? FIND_FILES_TIMEOUT : ASK_TIMEOUT) => new Promise<unknown>((resolve, reject) => {
    if (fatal) { reject(fatal); return }
    const id = ++readId
    const timer = window.setTimeout(() => settleRead(id)?.reject(new Error(`${msg.type} timed out after ${ms}ms`)), ms)
    reads.set(id, { resolve, reject, timer })
    send({ ...msg, id })
  })

  const host: TransportHost = {
    error: (message, isFatal) => {
      console.warn('[torrent engine] load/runtime error:', message)
      const permanent = isFatal || !started
      if (permanent) die(new Error(message))
      else failReads(new Error(message))
      reportWorkerError(message, permanent)
    },
    message: (m) => {
      if (!m || typeof m !== 'object') return
      rawCbs.forEach((cb) => cb(m))
      if (m.type === 'ready') {
        started = true
        resolveReady()
        gate.open()
        if (owned && hasStoredSeedingPolicy()) send({ type: 'set-seeding-policy', policy: readSeedingPolicy() })
        // a fresh engine, including one in another tab, holds none of this page's reservations
        for (const infoHash of reserved) send({ type: 'reserve-storage', infoHash, on: true })
      } else if (m.type === ENGINE_RESET) {
        resetEngineState('the engine was taken over by another tab')
      } else if (m.type === 'storage-unavailable') {
        storageIsUnavailable = true
        die(new Error('storage unavailable'))
        storageUnavailableCbs.forEach((cb) => cb())
      } else if (m.type === 'storage-full') {
        // recoverable, unlike storage-unavailable: the engine keeps running and says so again when
        // room appears, so this must never reach die()
        storageIsFull = m.full === 'kept' ? 'kept' : !!m.full
        storageFullCbs.forEach((cb) => cb(storageIsFull))
      } else if (m.type === 'state') {
        if (m.reachable) {
          const now = Date.now()
          healingSince = engineVpnState(m.reachable) === 'healing' ? healingSince ?? now : null
          clearTimeout(reachableHeard)
          reachableHeard = setTimeout(() => { healingSince = null; hearReachable(null) }, REACHABLE_STALE_MS)
          hearReachable({ ...m.reachable, healingLong: healingSince !== null && now - healingSince >= HEALING_LONG_MS })
        }
        if (m.transport && m.transport !== lastTransport) { lastTransport = m.transport; transportCbs.forEach((cb) => cb(m.transport)) }
        // absent rather than empty when an older engine or a synthesized reply omits it, so the strip
        // keeps the last real count instead of blinking to nothing
        if (m.inboundNow) { lastInboundNow = m.inboundNow; inboundNowCbs.forEach((cb) => cb(m.inboundNow)) }
        if (typeof m.dhtNodes === 'number') { lastDhtNodes = m.dhtNodes; dhtNodesCbs.forEach((cb) => cb(m.dhtNodes)) }
        // absent rather than unlimited when a synthesized state reply omits it, so a tab that has
        // just joined keeps showing the last real answer instead of flashing "Unlimited"
        if (m.rateLimits) {
          lastRateLimits = normalizeLimits(m.rateLimits)
          rateLimitsCbs.forEach((cb) => cb(lastRateLimits!))
        }
        // null is a real answer: it means nothing is inspected, and a panel reads it as "no data yet"
        detailCbs.forEach((cb) => cb(m.detail ?? null))
        const handles = new Set<number>()
        const at = performance.now()
        listed = true
        lastRawState = m.torrents as WorkerTorrentSnapshot[]
        const torrents = lastRawState.map((torrent): TorrentSnapshot => {
          handles.add(torrent.handle)
          const status = torrent.status
          // a check adds every piece it verifies to totalDone, which downloads nothing
          const stopped = status?.paused || status?.state === 4 || status?.state === 5 || (!!status && CHECKING_STATES.has(status.state))
          if (stopped) recentRate.reset(torrent.handle)
          return {
            ...torrent,
            displayDownloadRate: stopped
              ? 0
              : status
                ? recentRate.sample(torrent.handle, status.totalDone, at) ?? status.downloadRate
                : 0,
          }
        })
        recentRate.retain(handles)
        lastState = torrents
        stateCbs.forEach((cb) => cb(torrents))
      } else if (m.type === 'list') { lastList = m.list; listCbs.forEach((cb) => cb(m.list, m.synced === true)) }
      else if (m.type === 'read-result') settleRead(m.id)?.resolve(m.data)
      else if (m.type === 'read-error') settleRead(m.id)?.reject(new Error(wordsOf(m.error)))
      else if (m.type === 'answer') {
        const pending = settleRead(m.id)
        if (typeof m.error === 'string') pending?.reject(new Error(m.error)); else pending?.resolve(m.value)
      }
      else if ((m.type === 'added' || m.type === 'add-failed') && typeof m.addId === 'string') {
        addAnswerCbs.forEach((cb) => cb({ addId: m.addId, added: m.type === 'added', already: m.already === true }))
      } else if (m.type === 'add-failed') addFailedCbs.forEach((cb) => cb(wordsOf(m.message)))
      else if (m.type === 'fatal') {
        die(new Error(m.message))
        reportWorkerError(m.message, true)
      } else if (m.type === 'error' || m.type === 'worker-error') console.warn('[torrent engine]', m.message ?? m.args)
    },
  }

  const onOnline = () => { if (owned) send({ type: 'retry-now' }) }
  window.addEventListener('online', onOnline)

  // last chance to snapshot fast-resume state: without it a tab close mid-download costs up to 15s of progress
  const onPageHide = () => { if (owned) send({ type: 'flush-resume' }) }
  window.addEventListener('pagehide', onPageHide)

  const stopSeedingPolicy = onSeedingPolicyStored((policy) => { if (owned) send({ type: 'set-seeding-policy', policy }) })

  return {
    ready,
    // each replays its latched value to a new subscriber synchronously, which is safe only because every caller subscribes from inside a useEffect body
    onState: (cb) => { stateCbs.add(cb); if (lastState) cb(lastState); return () => { stateCbs.delete(cb) } },
    onList: (cb) => { listCbs.add(cb); if (lastList) cb(lastList, false); return () => { listCbs.delete(cb) } },
    onStorageUnavailable: (cb) => { storageUnavailableCbs.add(cb); if (storageIsUnavailable) cb(); return () => { storageUnavailableCbs.delete(cb) } },
    onStorageFull: (cb) => { storageFullCbs.add(cb); if (storageIsFull) cb(storageIsFull); return () => { storageFullCbs.delete(cb) } },
    onWorkerError: (cb) => { workerErrorCbs.add(cb); if (fatalMessage) cb({ message: fatalMessage, fatal: true }); return () => { workerErrorCbs.delete(cb) } },
    onAddFailed: (cb) => { addFailedCbs.add(cb); return () => { addFailedCbs.delete(cb) } },
    onAddAnswer: (cb) => { addAnswerCbs.add(cb); return () => { addAnswerCbs.delete(cb) } },
    onReachable: (cb) => { reachableCbs.add(cb); if (lastReachable) cb(lastReachable); return () => { reachableCbs.delete(cb) } },
    onInboundNow: (cb) => { inboundNowCbs.add(cb); cb(lastInboundNow ?? NO_INBOUND); return () => { inboundNowCbs.delete(cb) } },
    onDhtNodes: (cb) => { dhtNodesCbs.add(cb); if (lastDhtNodes !== null) cb(lastDhtNodes); return () => { dhtNodesCbs.delete(cb) } },
    onTransport: (cb) => { transportCbs.add(cb); if (lastTransport) cb(lastTransport); return () => { transportCbs.delete(cb) } },
    onDetail: (cb) => { detailCbs.add(cb); return () => { detailCbs.delete(cb) } },
    inspect: (handle) => send({ type: 'inspect', handle }),
    torrentDetail: (handle) => ask({ type: 'torrent-detail', handle }) as Promise<{ peers: PeerInfo[], trackers: TrackerInfo[] } | null>,
    serve: (serve) => send({ type: 'serve', ...serve }, [serve.port]),
    setFlags: (handle, flags, mask) => send({ type: 'set-flags', handle, flags, mask }),
    reannounce: (handle) => send({ type: 'reannounce', handle }),
    addTrackers: (handle, urls) => ask({ type: 'add-trackers', handle, urls }) as Promise<string[]>,
    moveInQueue: (handle, where) => send({ type: 'queue-move', handle, where }),
    setLimits: (handle, limits) => send({ type: 'set-limits', handle, ...limits }),
    setSessionLimits: (limits) => send({ type: 'set-session-limits', ...limits }),
    setSeedingPolicy: (policy) => send({ type: 'set-seeding-policy', policy: normalizeSeedingPolicy(policy) }),
    onRateLimits: (cb) => { rateLimitsCbs.add(cb); if (lastRateLimits) cb(lastRateLimits); return () => { rateLimitsCbs.delete(cb) } },
    onOwnership: (cb) => { ownershipCbs.add(cb); cb(owned); return () => { ownershipCbs.delete(cb) } },
    onEngineReset: (cb) => { engineResetCbs.add(cb); return () => { engineResetCbs.delete(cb) } },
    onRaw: (cb) => { rawCbs.add(cb); return () => { rawCbs.delete(cb) } },
    latestList: () => lastList,
    latestState: () => lastRawState,
    latestReachable: () => lastReachable,
    latestInboundNow: () => lastInboundNow,
    latestDhtNodes: () => lastDhtNodes,
    latestTransport: () => lastTransport,
    latestRateLimits: () => lastRateLimits,
    started: () => started,
    ended: () => (storageIsUnavailable ? { type: 'storage-unavailable' } : fatalMessage === null ? null : { type: 'fatal', message: fatalMessage }),
    owns: () => owned,
    sendRaw: (msg) => send(msg),
    ask,
    useTransport: (factory, owns) => {
      const previous = transport
      // Taken BEFORE the reset and before the swap: a follower queues every command until a leader
      // speaks, and this call is what happens when THIS document becomes that leader. Dropping the
      // backlog here loses whatever the page asked for during its own election, silently and with no
      // error anywhere. `/watch` calls addMagnet on mount, which is inside that window, so losing it
      // means the engine never hears about the torrent and the player waits on metadata forever.
      const carried = previous?.pending?.() ?? []
      resetEngineState('the engine behind this tab was replaced')
      transport = factory(host, docId)
      owned = owns
      previous?.destroy()
      ownershipCbs.forEach((cb) => cb(owned))
      // Same rule as `send`: the backlog was written for the engine this call is replacing, so
      // anything holding one of its handles is dropped rather than re-aimed at the new one.
      for (const msg of carried) if (!isSessionScoped(msg?.type)) transport.post(msg, [])
    },
    closeSockets: () => new Promise<void>((resolve) => {
      if (!transport || !owned) { resolve(); return }
      const id = ++readId
      const timer = window.setTimeout(() => { settleRead(id); resolve() }, CLOSE_TIMEOUT)
      reads.set(id, { resolve: () => resolve(), reject: () => resolve(), timer })
      transport.post({ type: 'close-sockets', id }, [])
    }),
    importList: (list, removed = []) => send({ type: 'import-list', list, removed }),
    clearList: () => send({ type: 'clear-list' }),
    addMagnet: (magnet, options) => send({ type: 'add-magnet', magnet, savePath: options?.savePath, ephemeral: options?.ephemeral === true, hold: options?.hold === true, addId: options?.addId }),
    readMagnet: async (magnet, signal) => {
      while (!signal.aborted) {
        try {
          return await ask({ type: 'read-magnet', magnet }) as Uint8Array | null
        } catch { /* nobody has sent its files yet, or the engine was replaced: asked again while somebody waits for it */ }
        await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      return null
    },
    addTorrentFile: (bytes, options) => send({
      type: 'add-torrent-file', bytes, magnet: options?.magnet, savePath: options?.savePath, ephemeral: options?.ephemeral === true, saveTo: options?.saveTo, created: options?.created === true,
      wanted: options?.wanted, firstLast: options?.firstLast, sequential: options?.sequential === true, paused: options?.paused === true, top: options?.top === true,
      addId: options?.addId,
    }, [bytes.buffer]),
    // The bytes are NOT transferred here, unlike addTorrentFile above: the page keeps them so it can
    // offer the .torrent as a download afterwards, and a transferred buffer would be detached.
    createSource: (torrent) => send({ type: 'create-source', ...torrent }),
    startSource: (infoHash, handles) => send({ type: 'start-source', infoHash, handles }),
    start: (infoHash) => send({ type: 'start', infoHash }),
    // asked only once an engine is up, so an engine slow to start is not taken for an older one
    startMany: (infoHashes) => {
      const go = () => {
        if (fatal) return
        if (!started) { gate.wait(go); return }
        ask({ type: 'start-many', infoHashes }, START_MANY_TIMEOUT)
          .catch(() => { for (const infoHash of infoHashes) send({ type: 'start', infoHash }) })
      }
      gate.wait(go)
    },
    removeMissing: (infoHash) => send({ type: 'remove-missing', infoHash }),
    read: (handle, fileIndex, offset, len, prioritize = true, viewer, signal, partial) => {
      if (fatal) return Promise.reject(fatal)
      if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return new Promise<Uint8Array>((resolve, reject) => {
        const id = ++readId
        const timer = window.setTimeout(
          () => settleRead(id)?.reject(new Error(intl.formatMessage({ id: 'read timed out after {ms}ms', defaultMessage: 'read timed out after {ms}ms' }, { ms: READ_TIMEOUT }))),
          READ_TIMEOUT,
        )
        const off = signal ? new AbortController() : undefined
        reads.set(id, { resolve: (data) => resolve(data as Uint8Array), reject, timer, off })
        signal?.addEventListener('abort', () => {
          // the worker first, because that is the half that has an effect on the engine
          send({ type: 'cancel-read', id, handle })
          settleRead(id)?.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }, { once: true, signal: off!.signal })
        send({ type: 'read', id, handle, fileIndex, offset, len, prioritize, viewer, partial })
      })
    },
    pause: (handle) => send({ type: 'pause', handle }),
    resume: (handle) => send({ type: 'resume', handle }),
    forceStart: (handle) => send({ type: 'force-start', handle }),
    retry: (handle) => send({ type: 'retry', handle }),
    recheck: (handle) => send({ type: 'recheck', handle }),
    remove: (handle, deleteFiles = false) => send({ type: 'remove', handle, deleteFiles }),
    flushResume: () => send({ type: 'flush-resume' }),
    relocate: (infoHash, to) => send({ type: 'relocate', infoHash, to }),
    setLocation: (infoHash, to) => send({ type: 'set-location', infoHash, to }),
    reserveStorage: (infoHash, on) => {
      if (on) reserved.add(infoHash)
      else reserved.delete(infoHash)
      send({ type: 'reserve-storage', infoHash, on })
    },
    setTemporary: (infoHash, temporary) => send({ type: 'set-temporary', infoHash, temporary }),
    setPlan: (handle, plan) => send({ type: 'set-plan', handle, wanted: plan.wanted, firstLast: plan.firstLast === true }),
    deleteFile: (handle, fileIndex) => send({ type: 'delete-file', handle, fileIndex }),
    deleteLocalFiles: (handle) => send({ type: 'delete-local-files', handle }),
    setFolders: (folders, waiting) => {
      const offers = folders.length > 0 || !waiting
      if (!offers && !offeredFolders) return
      offeredFolders = offers
      send({ type: 'set-folders', folders, waiting })
    },
    findFiles: (infoHash) => ask({ type: 'find-files', infoHash }) as Promise<boolean>,
    exportStart: (infoHash) => ask({ type: 'export-start', infoHash }) as Promise<Offer | null>,
    exportChunk: (infoHash, { fileIndex, chunk }) => ask({ type: 'export-chunk', infoHash, fileIndex, chunk }) as Promise<Uint8Array>,
    exportEnd: (infoHash) => send({ type: 'export-end', infoHash }),
    importStart: (infoHash, magnet) => ask({ type: 'import-start', infoHash, magnet }, IMPORT_START_TIMEOUT),
    importTorrent: (infoHash, magnet, resume) => send({ type: 'import', infoHash, magnet, resume }, [resume.buffer]),
    newViewerId: () => `${docId}:${++viewerId}`,
    watch: (viewer, handle, fileIndex, fromOffset = 0, readLen, held, bulk, needs) => send({ type: 'watch', viewer, handle, fileIndex, fromOffset, readLen, held: held === true, bulk: bulk === true, needs }),
    prepare: (viewer, handle, fileIndex) => send({ type: 'watch', viewer, handle, ...(fileIndex === undefined ? {} : { fileIndex }), fromOffset: 0, prepare: true }),
    unwatch: (viewer) => send({ type: 'unwatch', viewer }),
    destroy: () => {
      clearTimeout(reachableHeard)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('pagehide', onPageHide)
      stopSeedingPolicy()
      die(new Error('torrent client destroyed'))
      transport?.destroy()
      transport = null
    },
  }
}

let stopServing: (() => void) | null = null
let followVpn: (() => Promise<void>) | null = null
let stopFollowingVpn: (() => void) | null = null

let shared: TorrentClient | null = null

/** This page's client once a page has asked for it, or null; unlike {@link getTorrentClient}, never makes one. */
export const runningTorrentClient = (): TorrentClient | null => shared

/**
 * Turns the VPN on or off for every torrent of this browser storage, and stores the choice there.
 *
 * The engine is replaced by one on the other transport, in whichever page runs it, once no page is saving a file
 * and its resume data is written. Rows keep their place and get new handles, as after any engine change. Resolves
 * once this page has done its part, which in a page that only borrows the engine is storing the choice: the page
 * that runs the engine hears of it from the storage.
 */
export const setVpn = async (on: boolean): Promise<void> => {
  if (storeVpn(on)) await followVpn?.()
}

// a libtorrent session holds an exclusive OPFS lock on each file it is writing, so exactly one may run per browser
export const getTorrentClient = (): TorrentClient => {
  if (shared) return shared
  const client = createTorrentClient()
  shared = client

  /** Starts this page's engine on the transport the stored choice asks for, in place of any it runs. */
  const startEngine = () => {
    if (hasWebLocks()) {
      // listen before the transport swap: the worker's `ready` is what tells followers the engine is up, and a server started after it would miss that message
      stopServing?.()
      stopServing = serveFollowers(client)
    }
    client.useTransport(workerTransport, true)
  }

  followVpn = vpnFollower({
    wanted: vpnOn,
    running: () => shared === client && client.owns() ? workerOnVpn : null,
    busy: pageWorkRunning,
    // an engine that is still starting has nothing new to write
    flush: async () => { if (client.started()) await client.ask({ type: 'flush-resume' }, FLUSH_TIMEOUT) },
    restart: async () => {
      // only an engine behind the relay holds anything there
      if (workerOnVpn) await client.closeSockets()
      startEngine()
    },
  })
  const follow = followVpn
  stopFollowingVpn = onVpnStored(() => { void follow() })

  // a page without Web Locks has no storage for the engine either: it starts only to say so
  if (!hasWebLocks()) {
    startEngine()
    return client
  }

  client.useTransport(createChannelTransport, false)

  // bounded, because a browser where OPFS is unavailable at all fails identically in every tab and would hand the lock around the origin forever
  const MAX_ATTEMPTS = 3
  let attempts = 0
  let election: Election

  const takeOver = () => {
    if (shared !== client) return
    attempts += 1
    startEngine()
  }

  const waitForLock = () => {
    election = elect(ENGINE_LOCK)
    // a browser that refuses the lock has no storage for the engine either: it starts only to say so
    void election.elected.then(takeOver, takeOver)
  }

  const standDown = () => {
    stopServing?.()
    stopServing = null
    election.abandon()
    client.useTransport(createChannelTransport, false)
    waitForLock()
  }

  client.onWorkerError(({ fatal }) => {
    if (!fatal || !client.owns() || shared !== client) return
    if (attempts >= MAX_ATTEMPTS) return
    standDown()
  })

  waitForLock()

  return client
}

export const destroyTorrentClient = () => {
  stopFollowingVpn?.()
  stopFollowingVpn = null
  followVpn = null
  stopServing?.()
  stopServing = null
  shared?.destroy()
  shared = null
}
