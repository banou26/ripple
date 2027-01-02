import type { Persisted, Reachability as EngineReachability, TorrentDetail, TorrentSnapshot as WorkerTorrentSnapshot } from './worker'
import type { TrackerInfo } from 'libtorrent-wasm'
import type { PeerInfo, PluginServe } from './plugin-peers'
import type { NntpServerConfig, StoredNntpServer, WebSeedInfo } from './worker'
import type { RateLimits } from './rate-limits'
import type { InboundNow } from './inbound'

import { NO_INBOUND } from './inbound'

import { normalizeLimits } from './rate-limits'
import { normalizeNetworkSettings, type NetworkSettings } from './network-settings'
import type { Removal, SaveLocation } from './library'
import type { Chunk, Offer } from './handover'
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
import { knowsMobileData, onWaitingForWifi, waitingForWifi } from './wifi'
import { ENGINE_STORE_MS, addRunning, pageWorkNeedsEngine } from '../utils/page-work'

export type { Persisted, TorrentDetail }
/** `healingLong`: healing with no listener up for a minute, by this page's clock, since the engine sends no time. */
export type Reachability = EngineReachability & { healingLong?: boolean }
export type TorrentSnapshot = WorkerTorrentSnapshot & { displayDownloadRate: number }

// above the worker's longest read (READ_ATTEMPTS and READ_RECONNECTING_ATTEMPTS in worker.ts); every caller retries
const READ_TIMEOUT = 240_000
const ASK_TIMEOUT = 120_000
// may go through every file of the person's folders first
const FIND_FILES_TIMEOUT = 600_000
const FLUSH_TIMEOUT = 2_000
// above the worker's own limit of 1 s
const CLOSE_TIMEOUT = 1_500
// an engine on an older build, in another tab, drops a command it does not know, and the player waits as long
const IMPORT_START_TIMEOUT = 30_000
const START_MANY_TIMEOUT = 5_000
// the engine posts its state every 500 ms
const REACHABLE_STALE_MS = 10_000
const HEALING_LONG_MS = 60_000

/**
 * What the person answered about an add. Sent with it: `add-torrent-file` is unqueued in the engine, so a `set-location`
 * sent after it runs first, finds no entry and does nothing, silently. `firstLast`, true or false, says that they were
 * asked, and the answers replace what was set before.
 */
export type AddAnswers = {
  saveTo?: SaveLocation
  /** Left out for every file. */
  wanted?: number[]
  firstLast?: boolean
  sequential?: boolean
  paused?: boolean
  top?: boolean
}

export type TorrentClient = {
  ready: Promise<void>
  onState: (cb: (torrents: TorrentSnapshot[]) => void) => () => void
  /** `synced` marks a list the account's sync wrote (an import, or another account's), rather than an edit here. */
  onList: (cb: (list: Persisted[], synced: boolean) => void) => () => void
  onStorageUnavailable: (cb: () => void) => () => void
  onStorageFull: (cb: (full: StorageFull) => void) => () => void
  onWorkerError: (cb: (error: { message: string, fatal: boolean }) => void) => () => void
  /** A failed add this tab or another made without an `addId`. */
  onAddFailed: (cb: (message: string) => void) => () => void
  /** The engine's answer, in every tab, to an add sent with an `addId`; `already` when the library kept it before. */
  onAddAnswer: (cb: (answer: { addId: string, added: boolean, already: boolean }) => void) => () => void
  /** Latched. Null once the engine has said nothing for 10 s. */
  onReachable: (cb: (reachable: Reachability | null) => void) => () => void
  /** Peers dialled in right now, where the counts on `Reachability` are totals since the session started. */
  onInboundNow: (cb: (inbound: InboundNow) => void) => () => void
  /** 0 while the DHT is off. Latched, and silent until an engine has said. */
  onDhtNodes: (cb: (nodes: number) => void) => () => void
  /** What the running engine uses, which follows the stored choice a moment later. Latched. */
  onTransport: (cb: (transport: EngineTransport) => void) => () => void
  /** For the one torrent {@link inspect} named. Not latched: a new panel would show the previous torrent's peers. */
  onDetail: (cb: (detail: TorrentDetail | null) => void) => () => void
  /** One torrent at a time, the last caller wins. Clear it with null on close, or the engine goes on computing it. */
  inspect: (handle: number | null) => void
  /** Answered to this caller alone, without disturbing {@link inspect}. Null when `handle` is not running. */
  torrentDetail: (handle: number) => Promise<{ peers: PeerInfo[], trackers: TrackerInfo[] } | null>
  /** Makes a plugin a peer of a torrent. Only from the tab that {@link owns} the engine, since a port reaches no other. */
  serve: (serve: PluginServe) => void
  /**
   * `mask` names the `TORRENT_FLAG` bits to touch, `flags` their new value. The engine refuses some combinations and
   * drives `paused` itself, so read the result off the next state.
   */
  setFlags: (handle: number, flags: number, mask: number) => void
  reannounce: (handle: number) => void
  /**
   * Kept with the resume data. Answers the urls the engine did not take: any that is not http, https, udp, ws or wss.
   * Rejects when the engine was replaced before it was asked.
   */
  addTrackers: (handle: number, urls: string[]) => Promise<string[]>
  addWebSeeds: (handle: number, urls: string[]) => Promise<string[]>
  removeWebSeed: (handle: number, url: string) => Promise<boolean>
  addNzbWebSeed: (handle: number, req: { name: string, xml: string, server: NntpServerConfig }) => Promise<{ uri: string, matchedFiles: number }>
  removeNzbWebSeed: (handle: number, uri: string) => Promise<boolean>
  getNntpServer: () => Promise<StoredNntpServer | null>
  moveInQueue: (handle: number, where: 'top' | 'up' | 'down' | 'bottom') => void
  /** Bytes per second, 0 for unlimited; an omitted side is left alone. Kept across reloads. */
  setLimits: (handle: number, limits: { down?: number, up?: number }) => void
  /** Bytes per second, 0 for unlimited; an omitted side is left alone. {@link onRateLimits} says what is in force. */
  setSessionLimits: (limits: { down?: number, up?: number }) => void
  setNetworkSettings: (settings: NetworkSettings) => void
  setSeedingPolicy: (policy: SeedingPolicy) => void
  onRateLimits: (cb: (limits: RateLimits) => void) => () => void
  latestRateLimits: () => RateLimits | null
  onOwnership: (cb: (owned: boolean) => void) => () => void
  owns: () => boolean
  onEngineReset: (cb: () => void) => () => void
  /** `removed` is the cloud's removals, applied to both the incoming list and this browser's own. */
  importList: (list: Persisted[], removed?: Removal[]) => void
  clearList: () => void
  /**
   * `ephemeral` marks a torrent the player asked for, or the sample: the engine may reclaim its bytes for room.
   * `hold` fetches the file list, then transfers nothing until somebody watches or reads it.
   */
  addMagnet: (
    magnet: string,
    options?: AddAnswers & { savePath?: string, ephemeral?: boolean, hold?: boolean, addId?: string },
  ) => void
  /**
   * The bytes of a magnet's .torrent, without adding it. Waits until its files are known or `signal` aborts. Null for a
   * magnet the engine refuses, which it has said.
   */
  readMagnet: (magnet: string, signal: AbortSignal) => Promise<Uint8Array | null>
  addTorrentFile: (
    bytes: Uint8Array,
    options?: AddAnswers & {
      /** Never one made from a private .torrent's own trackers. */
      magnet?: string
      savePath?: string
      ephemeral?: boolean
      created?: boolean
      addId?: string
    },
  ) => void
  /**
   * Adds and seeds a torrent made from the person's own files. `handles` is in the torrent's own file order, with null
   * for a pad file: without the nulls, every file after the first pad would be served from another one.
   */
  createSource: (torrent: {
    infoHash: string
    magnet: string
    bytes: Uint8Array
    handles: (SourceRef | null)[]
    name: string
    size: number
    files: { name: string, size: number }[]
    /** False lists the entry as a ghost, which can be removed, since nothing can open its files after a reload. */
    reopenable?: boolean
  }) => void
  /** For a created torrent on a later load: getting its picker grant back needs a user gesture, so the page starts it. */
  startSource: (infoHash: string, handles: (SourceRef | null)[]) => void
  start: (infoHash: string) => void
  /** An engine on an older build, in another tab, does not answer it: each row is then started on its own. */
  startMany: (infoHashes: string[]) => void
  removeMissing: (infoHash: string) => void
  /**
   * `signal` cancels the read in the worker too, which would otherwise retry it and claim the file again for a viewer
   * that has left. `partial` takes a shorter answer once the first piece is in.
   */
  read: (handle: number, fileIndex: number, offset: number, len: number, prioritize?: boolean, viewer?: string, signal?: AbortSignal, partial?: boolean) => Promise<Uint8Array>
  newViewerId: () => string
  /**
   * `readLen` says the move came from a read, so small moves and a demuxer's probe of the file's tail are not followed.
   * `held` keeps the torrent from being reclaimed and asks for no bytes. `bulk` is a save: no piece deadlines, sticky
   * for the viewer, 1.011x the payload fetched against 1.617x without it. `needs` names the files a save is to read, in
   * order: short of room, those it has read give theirs up.
   */
  watch: (viewer: string, handle: number, fileIndex: number, fromOffset?: number, readLen?: number, held?: boolean, bulk?: boolean, needs?: number[]) => void
  /**
   * Claims a file's head and tail ahead of playing it, until `unwatch`. Without `fileIndex` the worker takes the largest
   * video. Another torrent starts at once under a download cap, one in the playing torrent waits for the active players.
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
  /** A resume blob is the only copy of a torrent's info dictionary outside libtorrent: a .torrent is rebuilt from it. */
  flushResume: () => void
  /**
   * The caller has already copied the files there. By info hash, since that copy takes minutes and an engine started
   * meanwhile gives the handle to another torrent.
   */
  relocate: (infoHash: string, to: SaveLocation) => void
  /** Moves nothing: a folder cannot hold a download in progress, so the choice is carried out once it finishes. */
  setLocation: (infoHash: string, to: SaveLocation) => void
  /**
   * Keeps the orphan sweep off `/dl/<infoHash>` while this page copies files there for a torrent the list does not have
   * yet. Release on failure. A successful add releases it when the entry reaches the list.
   */
  reserveStorage: (infoHash: string, on: boolean) => void
  /** Whether the engine may delete this torrent's bytes to make room. */
  setTemporary: (infoHash: string, temporary: boolean) => void
  /** The files to download when nobody is watching. Leaving out `wanted` means all of them, an empty array none. */
  setPlan: (handle: number, plan: { wanted?: number[], firstLast?: boolean }) => void
  /**
   * Pieces shared with a file still chosen stay. Only for a torrent in its own directory in browser storage, and never
   * for the last file chosen.
   */
  deleteFile: (handle: number, fileIndex: number) => void
  /** Keeps the library entry. Never touches files in a user folder or a created source. */
  deleteLocalFiles: (handle: number) => void
  /**
   * The directories this page may read now, the one new films are saved to first. The newest offer of any tab wins.
   * `waiting` while the browser has yet to allow one again: the engine then gives up on no missing file.
   */
  setFolders: (folders: FileSystemDirectoryHandle[], waiting: boolean) => void
  /**
   * Shares a listed torrent from the person's own files, found by path or by size. False when one it needs is in none of
   * the folders offered. Whether they are the right ones shows only in the check that follows.
   */
  findFiles: (infoHash: string) => Promise<boolean>
  /** Null when there is nothing to hand over. Until `exportEnd` the torrent's window drops no chunk. */
  exportStart: (infoHash: string) => Promise<Offer | null>
  exportChunk: (infoHash: string, chunk: Chunk) => Promise<Uint8Array>
  exportEnd: (infoHash: string) => void
  /** Settles once the entry is written, and rejects when the engine has not answered within 30 s. */
  importStart: (infoHash: string, magnet: string) => Promise<unknown>
  /** `resume` claims only the pieces that were checked. */
  importTorrent: (infoHash: string, magnet: string, resume: Uint8Array) => void
  destroy: () => void
}

export type EngineClient = TorrentClient & {
  sendRaw: (msg: any) => void
  /** Only for a type in `ASKS`. The leader forwards a follower's through this. */
  ask: (msg: { type: string, [key: string]: unknown }, ms?: number) => Promise<unknown>
  onRaw: (cb: (msg: any) => void) => () => void
  latestList: () => Persisted[] | null
  latestState: () => WorkerTorrentSnapshot[] | null
  latestReachable: () => Reachability | null
  latestInboundNow: () => InboundNow | null
  latestDhtNodes: () => number | null
  latestTransport: () => EngineTransport | null
  latestRateLimits: () => RateLimits | null
  started: () => boolean
  /** What the engine said as it ended, for a tab that was not there to hear it. */
  ended: () => { type: 'storage-unavailable' | 'fatal', message?: string } | null
  useTransport: (factory: TransportFactory, owns: boolean) => void
  /**
   * Until `release`, an engine about to be replaced is sent nothing that the next one can do: it would wait behind the
   * save of its resume data and end with it, after the page said it was done.
   */
  hold: () => void
  release: () => void
  /**
   * The relay keeps a worker's sockets when the worker is only ended. Sent past the gate: an engine still starting may
   * hold its port already. Resolves within 1.5 s and never rejects.
   */
  closeSockets: () => Promise<void>
}

/** Whether the engine worker this page last started has the relay behind it. Null before it started one. */
let workerOnVpn: boolean | null = null

const workerTransport: TransportFactory = (host: TransportHost): Transport => {
  const onVpn = workerOnVpn = vpnOn()
  // the name tells the worker which engine to start. Two literals, since the bundler reads the options
  const worker = onVpn
    ? new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'direct' })
  // the abort on destroy is load-bearing: a leaked relay neuters MessagePorts meant for the next worker
  const relayAbort = new AbortController()
  // Caught, since without the bridge every socket call in the worker parks with no error. With the VPN off it carries the
  // engine's question for the person's own connection alone (`ownSockets`), and the engine runs on without an answer.
  relayWorker(worker, { unregisterSignal: relayAbort.signal })
    .catch((e: unknown) => { if (onVpn) host.error(`relayWorker: ${e instanceof Error ? e.message : String(e)}`, true) })
  // a worker has no WebRTC, so with the VPN off it asks this page for its connections
  let closeLinks = () => {}
  const onError = (e: ErrorEvent) => host.error(`${e.message} (${e.filename}:${e.lineno})`, false)
  const onMessage = (e: MessageEvent) => {
    if (e.data?.type !== 'peer-links') { host.message(e.data); return }
    // never behind the relay, whatever the worker asks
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

/** Whether a command is for the engine of its moment alone: its handles, what it is asked, and its own save. */
const endsWithEngine = (type: unknown) =>
  isSessionScoped(type) || type === 'flush-resume' || (typeof type === 'string' && ASKS.has(type))

/** Exported for tests only: the app takes its one client from `getTorrentClient`. */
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
  // asks wait here too
  const reads = new Map<number, {
    resolve: (value: unknown) => void, reject: (e: unknown) => void, timer: number,
    off?: AbortController,
  }>()
  const recentRate = createRecentRateTracker()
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
  let lastRateLimits: RateLimits | null = null
  let storageIsUnavailable = false
  let storageIsFull: StorageFull = false
  let fatalMessage: string | null = null

  const settleRead = (id: number) => {
    const pending = reads.get(id)
    if (pending) {
      clearTimeout(pending.timer)
      // an export shares one signal across every chunk, so each read takes its listener off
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

  // Bumped by every reset, so a command that waited in the gate can tell that its engine is gone.
  let epoch = 0

  let held: (() => void)[] | null = null
  const release = () => {
    const waiting = held ?? []
    held = null
    for (const attempt of waiting) attempt()
  }

  // Whether this engine has sent a `state`, the only message that names handles. Until then, every handle a page holds
  // is its predecessor's: the worker posts its stored list before its engine has started.
  let listed = false

  // Asked again of every new engine, which starts with none and would sweep a copy this page is still writing.
  const reserved = new Set<string>()

  // A page that may read no folder yet offers none: the newest offer wins, and would undo another tab's.
  let offeredFolders = false

  const resetEngineState = (reason: string) => {
    failReads(new Error(reason))
    epoch++
    listed = false
    started = false
    // left set, it would swallow every later command
    fatal = null
    fatalMessage = null
    storageIsUnavailable = false
    // an engine speaks of the storage only once it is full, so nothing else would take this back
    if (storageIsFull) storageFullCbs.forEach((cb) => cb(false))
    storageIsFull = false
    lastState = null
    lastRawState = null
    lastReachable = null
    healingSince = null
    lastTransport = null
    lastList = null
    // keyed by handle, so across a handover it would credit one torrent's bytes to another
    recentRate.retain(new Set())
    gate.arm()
    engineResetCbs.forEach((cb) => cb())
  }

  const reportWorkerError = (message: string, isFatal: boolean) => {
    if (isFatal) fatalMessage = message
    // the first callback is getTorrentClient's repair, which resets the engine and so clears the message for the rest
    workerErrorCbs.forEach((cb) => cb({ message, fatal: isFatal && fatalMessage !== null }))
  }

  // waits on the gate again rather than once: a command caught mid-handover has to reach the new engine, not the gap between them
  const send = (msg: any, transfer?: Transferable[]) => {
    // Taken here and not in `attempt`, which runs after a handover: a handle is good only for the engine that named it.
    // `epoch` catches an engine replaced since, `listed` one replaced before this page had its new handles.
    const issued = epoch
    const aimed = listed
    const attempt = () => {
      if (fatal) return
      if (held && !endsWithEngine(msg?.type)) { held.push(attempt); return }
      if (!started) { gate.wait(attempt); return }
      // sent on, it would act on whichever torrent the new engine gave that number, and `remove` deletes files
      if ((epoch !== issued || !aimed) && isSessionScoped(msg?.type)) {
        // awaited, so a silent drop would park its caller until the timeout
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
        // Protect the unfinished copies before the gate releases any queued adds.
        if (!started) for (const infoHash of reserved) transport?.post({ type: 'reserve-storage', infoHash, on: true }, [])
        started = true
        resolveReady()
        gate.open()
        if (owned && hasStoredSeedingPolicy()) send({ type: 'set-seeding-policy', policy: readSeedingPolicy() })
        if (owned && knowsMobileData()) send({ type: 'wait-for-wifi', on: waitingForWifi() })
      } else if (m.type === ENGINE_RESET) {
        resetEngineState('the engine was taken over by another tab')
      } else if (m.type === 'storage-unavailable') {
        storageIsUnavailable = true
        die(new Error('storage unavailable'))
        storageUnavailableCbs.forEach((cb) => cb())
      } else if (m.type === 'storage-full') {
        // recoverable, so never die(): the engine goes on and says when there is room again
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
        // absent when an older engine or a synthesized reply omits it: the last value stays
        if (m.inboundNow) { lastInboundNow = m.inboundNow; inboundNowCbs.forEach((cb) => cb(m.inboundNow)) }
        if (typeof m.dhtNodes === 'number') { lastDhtNodes = m.dhtNodes; dhtNodesCbs.forEach((cb) => cb(m.dhtNodes)) }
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
      } else if (m.type === 'list') {
        lastList = m.list
        // The worker has claimed the copied directory. A replacement engine needs only the unfinished copies.
        if (reserved.size && lastList) for (const entry of lastList) if (entry.created) reserved.delete(entry.infoHash)
        listCbs.forEach((cb) => cb(m.list, m.synced === true))
      } else if (m.type === 'read-result') settleRead(m.id)?.resolve(m.data)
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
  const stopWaiting = onWaitingForWifi((on) => { if (owned) send({ type: 'wait-for-wifi', on }) })

  return {
    ready,
    // each replays its latched value synchronously, so subscribe from inside an effect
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
    torrentDetail: (handle) => ask({ type: 'torrent-detail', handle }) as Promise<{ peers: PeerInfo[], trackers: TrackerInfo[], webSeeds?: WebSeedInfo[], canEditWebSeeds?: boolean } | null>,
    serve: (serve) => send({ type: 'serve', ...serve }, [serve.port]),
    setFlags: (handle, flags, mask) => send({ type: 'set-flags', handle, flags, mask }),
    reannounce: (handle) => send({ type: 'reannounce', handle }),
    addTrackers: (handle, urls) => ask({ type: 'add-trackers', handle, urls }) as Promise<string[]>,
    addWebSeeds: (handle, urls) => ask({ type: 'add-web-seeds', handle, urls }) as Promise<string[]>,
    removeWebSeed: (handle, url) => ask({ type: 'remove-web-seed', handle, url }) as Promise<boolean>,
    addNzbWebSeed: (handle, req) => ask({ type: 'add-nzb-webseed', handle, ...req }) as Promise<{ uri: string, matchedFiles: number }>,
    removeNzbWebSeed: (handle, uri) => ask({ type: 'remove-nzb-webseed', handle, uri }) as Promise<boolean>,
    getNntpServer: () => ask({ type: 'get-nntp-server' }) as Promise<StoredNntpServer | null>,
    moveInQueue: (handle, where) => send({ type: 'queue-move', handle, where }),
    setLimits: (handle, limits) => send({ type: 'set-limits', handle, ...limits }),
    setSessionLimits: (limits) => send({ type: 'set-session-limits', ...limits }),
    setNetworkSettings: (settings) => send({ type: 'set-network-settings', settings: normalizeNetworkSettings(settings) }),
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
    hold: () => { held ??= [] },
    release,
    useTransport: (factory, owns) => {
      const previous = transport
      // Taken before the reset: what this tab asked for while it had no leader, such as the addMagnet of `/watch`, would
      // otherwise be lost silently.
      const carried = previous?.pending?.() ?? []
      resetEngineState('the engine behind this tab was replaced')
      transport = factory(host, docId)
      owned = owns
      previous?.destroy()
      ownershipCbs.forEach((cb) => cb(owned))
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
    addMagnet: (magnet, options) => send({ type: 'add-magnet', magnet, ...options, ephemeral: options?.ephemeral === true, hold: options?.hold === true }),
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
    // not transferred, unlike above: the page offers these bytes as a .torrent afterwards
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
      if (started) send({ type: 'reserve-storage', infoHash, on })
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
      stopWaiting()
      die(new Error('torrent client destroyed'))
      transport?.destroy()
      transport = null
    },
  }
}

let leaveElection: (() => void) | null = null
let stopServing: (() => void) | null = null
let followVpn: (() => Promise<void>) | null = null
let stopFollowingVpn: (() => void) | null = null

let shared: EngineClient | null = null

/**
 * A page about to take over asks the current owner to save its progress now. A pagehide message alone can die
 * with the worker, losing up to 15 seconds. An older owner that cannot answer still has its periodic saves.
 */
export const saveForHandover = async () => {
  if (shared?.started() && !shared.owns()) await shared.ask({ type: 'save-progress' }, FLUSH_TIMEOUT).catch(() => {})
}

/** This page's client once a page has asked for it, or null; unlike {@link getTorrentClient}, never makes one. */
export const runningTorrentClient = (): TorrentClient | null => shared

/**
 * Stores the choice, and replaces the engine in whichever page runs it, once no page's work needs it. Resolves once
 * this page has done its part, which for one that only borrows the engine is storing the choice.
 */
export const setVpn = async (on: boolean): Promise<void> => {
  if (storeVpn(on)) await followVpn?.()
}

// a libtorrent session holds an exclusive OPFS lock on each file it is writing, so exactly one may run per browser
export const getTorrentClient = (): TorrentClient => {
  if (shared) return shared
  const client = createTorrentClient()
  shared = client

  const startEngine = () => {
    if (hasWebLocks()) {
      // before the transport swap: followers learn from the worker's `ready` that the engine is up
      stopServing?.()
      stopServing = serveFollowers(client)
    }
    client.useTransport(workerTransport, true)
  }

  const follower = vpnFollower({
    wanted: vpnOn,
    running: () => shared === client && client.owns() ? workerOnVpn : null,
    busy: pageWorkNeedsEngine,
    flush: async () => {
      client.hold()
      // an add that the engine has yet to store ends with it, so then it gets the longest that takes
      const bound = await addRunning() ? ENGINE_STORE_MS : FLUSH_TIMEOUT
      if (client.started()) await client.ask({ type: 'flush-resume' }, bound)
    },
    restart: async () => {
      if (workerOnVpn) await client.closeSockets()
      startEngine()
    },
  })
  // to the new engine, or to the old one when the choice went back while it saved
  const follow = followVpn = () => follower().finally(client.release)
  stopFollowingVpn = onVpnStored(() => { void follow() })

  // a page without Web Locks has no storage for the engine either: it starts only to say so
  if (!hasWebLocks()) {
    startEngine()
    return client
  }

  client.useTransport(createChannelTransport, false)

  // bounded: a browser without OPFS fails the same way in every tab, and would pass the lock around forever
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
    leaveElection = election.abandon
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
  leaveElection?.()
  leaveElection = null
}
