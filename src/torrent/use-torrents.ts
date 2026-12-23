import type { Torrent, TorrentState } from './types'
import type { InboundNow } from './inbound'
import type { Persisted, Reachability, TorrentClient, TorrentSnapshot } from './client'
import type { IntlShape } from 'react-intl'
import type { EngineTransport } from './vpn-config'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useIntl } from 'react-intl'

import { intl } from '../i18n'
import { getTorrentClient } from './client'
import { DEMO_MAGNET, DEMO_SAVE_PATH, DEMO_SEEDED_KEY } from './constants'
import { isNativeSavePath } from './hybrid-storage'
import { NO_INBOUND } from './inbound'
import { magnetInfoHash, magnetName } from './magnet'
import { noPeersFound } from './no-peers'
import { unavailableFound } from './unavailable'
import { CHECKING_STATES, pauseLanded } from './recovery'
import { heldBytes } from './downloaded-ranges'
import { cloudRestoreSettled } from './use-cloud-backup'
import { keepSyncedTorrentFile } from './torrent-file-sync'
import { chosenFiles } from './types'
import { holdWhileStored } from '../utils/page-work'
import { writeDuration } from './uptime'

// keys are libtorrent torrent_status state_t; 4 is `finished`, every chosen file and not every piece, which uploads what it has
const STATE: Record<number, TorrentState> = {
  1: 'checking',
  2: 'downloading',
  3: 'downloading',
  4: 'seeding',
  5: 'seeding',
  7: 'checking',
}

// libtorrent's `finished` and `seeding`, which a pause does not reset. Not `totalDone >= totalWanted`: a streaming plan
// shrinks `totalWanted` to the watched file while `totalDone` counts every piece held, so a pack with one episode passes.
const COMPLETE = new Set([4, 5])

// Bytes of the selection still to come. Not `totalWanted - totalDone`, except for an engine of a build before
// `totalWantedDone`, which a tab can borrow during a rollout: `totalDone` counts a skipped file that is held.
const leftOf = (status: NonNullable<TorrentSnapshot['status']>): number =>
  status.totalWanted - (status.totalWantedDone ?? status.totalDone)

/**
 * The chosen files' bytes and how many are held, or undefined to go by the engine's totals. Only for a padded torrent
 * with files left out, outside a check: libtorrent counts the padding in the chosen pieces in `totalWanted` and never in
 * `totalWantedDone`, so a finished hybrid of 16 KiB pieces read 87%.
 */
const chosenContent = (s: TorrentSnapshot, wanted: number[] | undefined): { size: number, held: number } | undefined => {
  const { files, bitfield, status } = s
  if (!wanted || !files || !bitfield || !status || CHECKING_STATES.has(status.state) || !files.files.some((f) => f.pad)) return undefined
  const chosen = new Set(wanted)
  const content = files.files.filter((f, index) => !f.pad && chosen.has(index))
  return { size: content.reduce((sum, f) => sum + f.size, 0), held: content.reduce((sum, f) => sum + heldBytes(bitfield, f), 0) }
}

/** Undefined for no estimate, so that a sort can put those last. The same rules as `fmtEta`. */
const etaSecondsOf = (status: TorrentSnapshot['status'], remain: number): number | undefined => {
  if (!status || status.state === 5 || status.state === 4 || CHECKING_STATES.has(status.state)) return undefined
  if (remain <= 0 || status.downloadRate <= 0) return undefined
  return Math.round(remain / status.downloadRate)
}

const fmtEta = (status: TorrentSnapshot['status'], remain: number, words: IntlShape): string => {
  if (!status || status.state === 5 || status.state === 4 || CHECKING_STATES.has(status.state)) return '-'
  if (remain <= 0) return '-'
  if (status.downloadRate <= 0) return words.formatMessage({ id: 'queued', defaultMessage: 'queued' })
  const s = Math.round(remain / status.downloadRate)
  if (s < 60) return writeDuration({ seconds: s })
  if (s < 3600) return writeDuration({ minutes: Math.floor(s / 60), seconds: s % 60 })
  return writeDuration({ hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60) })
}

export const snapshotState = (s: TorrentSnapshot): TorrentState => {
  const st = s.status
  const retrying = s.recovery && !s.userPaused
  // A finished torrent that does not run is `completed` whoever stopped it: the person, libtorrent's queue past
  // `active_seeds`, or `applyViewing`. The person's pause counts before the engine applies it: a reload brings a torrent
  // back running, or unreported, until the next pump.
  const complete = !!st && COMPLETE.has(st.state)
  const stopped: TorrentState = complete ? 'completed' : s.userPaused ? 'paused' : 'queued'
  // A check waiting its turn reports itself paused with auto-management on, and is still a check. A pause that landed
  // clears auto-management and holds the check until a resume, so that one reads as stopped.
  const base: TorrentState = st
    ? (CHECKING_STATES.has(st.state) && !pauseLanded(st) ? 'checking' : st.paused || s.userPaused ? stopped : (STATE[st.state] ?? 'downloading'))
    : (s.userPaused ? 'paused' : s.files ? 'queued' : 'downloading')
  return retrying ? 'retrying' : base
}

/** Whether it moves bytes, for the strip's Active count. A check moves none. */
export const isActive = (state: TorrentState): boolean =>
  state === 'downloading' || state === 'seeding'

// a clock that moves every second would draw every row again for words that change by the minute
const toMinute = (seconds: number) => (seconds < 60 ? seconds : seconds - seconds % 60)

/** `s` as a row, its figures counted over `wanted`, the files its library entry chose. */
export const snapshotToTorrent = (s: TorrentSnapshot, now = Date.now(), words = intl, wanted?: number[]): Torrent => {
  const st = s.status
  const name = magnetName(s.magnet) ?? s.files?.files[0]?.path.split('/')[0] ?? words.formatMessage({ id: 'Fetching metadata…', defaultMessage: 'Fetching metadata…' })
  const content = chosenContent(s, wanted)
  const progress = content ? (content.size ? content.held / content.size : 1) : (st?.progress ?? 0)
  const left = content ? content.size - content.held : st ? leftOf(st) : 0
  return {
    id: String(s.handle),
    magnet: s.magnet,
    infoHash: magnetInfoHash(s.magnet) ?? undefined,
    name,
    // not `totalSize`, which counts the pads of a v2 or hybrid torrent while `downloaded` does not
    size: s.files?.contentSize ?? s.bitfield?.length ?? 0,
    downloaded: st?.totalDone ?? 0,
    progress,
    state: snapshotState(s),
    down: s.displayDownloadRate,
    up: st?.uploadRate ?? 0,
    peers: st?.numPeers ?? 0,
    seeds: st?.numSeeds ?? 0,
    eta: fmtEta(st, left, words),
    etaSeconds: etaSecondsOf(st, left),
    // the engine's are seconds, 0 for never
    addedAt: st?.addedAt ? st.addedAt * 1000 : undefined,
    flags: st?.flags ?? 0,
    queuePosition: st?.queuePosition ?? -1,
    stats: st
      ? {
        // The stored totals win over the engine's, here and for the seconds below: libtorrent's ride in resume data that a
        // finished torrent is no longer given, so they start over on every reload. See `uptime.ts`.
        allTimeDownload: s.totals?.downloaded ?? st.allTimeDownload,
        allTimeUpload: s.totals?.uploaded ?? st.allTimeUpload,
        // an engine of an older build sends only its own count
        sessionDownload: s.sessionUptime?.downloaded ?? st.sessionDownload,
        sessionUpload: s.sessionUptime?.uploaded ?? st.sessionUpload,
        wasted: s.totals?.wasted ?? st.wasted,
        swarmSeeds: st.swarmSeeds,
        swarmPeers: st.swarmPeers,
        numConnections: st.numConnections,
        connectionsLimit: st.connectionsLimit,
        availability: st.availability,
        activeSeconds: toMinute(s.uptime?.activeSeconds ?? st.activeSeconds),
        seedingSeconds: toMinute(s.uptime?.seedingSeconds ?? st.seedingSeconds),
        // absent from an engine of an older build
        sessionActiveSeconds: toMinute(s.sessionUptime?.activeSeconds ?? 0),
        sessionSeedingSeconds: toMinute(s.sessionUptime?.seedingSeconds ?? 0),
        completedAt: st.completedAt,
        lastSeenComplete: st.lastSeenComplete,
        hadIncoming: st.hadIncoming,
        savePath: st.savePath,
        pieceLength: s.files?.pieceLength ?? s.bitfield?.pieceLength ?? 0,
        numPieces: st.numPiecesTotal,
        numPiecesHave: st.numPiecesHave,
        // a padded torrent with files left out and no stored selection, such as a player's, never reaches its totalWanted
        remaining: COMPLETE.has(st.state) ? 0 : Math.max(0, left),
      }
      : null,
    bitfield: s.bitfield ?? undefined,
    // pads stay in, so that `files[i]` is the engine's file i; see `contentFiles`
    files: s.files?.files.map((f, index) => ({ name: f.path, size: f.size, offset: f.offset, index, pad: f.pad })),
    noPeers: noPeersFound(s, now),
    unavailable: unavailableFound(s, now),
    retry: s.recovery && !s.userPaused
      ? {
        reason: s.recovery.reason,
        attempt: s.recovery.attempt,
        retryInSeconds: Math.max(0, Math.round((s.recovery.retryAt - now) / 1000)),
        message: s.refused ? intl.formatMessage({ id: 'Out of storage space', defaultMessage: 'Out of storage space' }) : s.recovery.message,
      }
      : undefined,
  }
}

/**
 * Whether the waiting list of `useCreatedSources` carries this entry, so that it gets no row here: a torrent made from
 * the person's own files, which waits for a click to grant access to them. `started: false` marks one the page kept no
 * handle for: that list drops it, so without a row here it could not be seen or removed.
 */
export const waitsForItsSource = (e: Persisted): boolean =>
  e.saveTo === 'source' && e.started !== false

/** Ghosts (`started` false, not on this device) and rows still starting, less the sources of {@link waitsForItsSource}. */
export const rowsForEntriesNotInTheEngine = (
  list: Persisted[],
  liveHashes: Set<string | undefined>,
): Torrent[] => {
  const absent = list.filter((e) => !waitsForItsSource(e) && !liveHashes.has(e.infoHash))
  const byAge = (a: Persisted, b: Persisted) => a.addedAt - b.addedAt
  return [
    ...absent.filter((e) => e.started !== false).sort(byAge).map(startingToTorrent),
    ...absent.filter((e) => e.started === false).sort(byAge).map(ghostToTorrent),
  ]
}

// the stored list has no pads, and an entry after one carries its own index
const listedFiles = (e: Persisted) => e.files?.map((f, place) => ({ name: f.name, size: f.size, index: f.index ?? place }))

export const ghostToTorrent = (e: Persisted): Torrent => ({
  id: 'missing:' + e.infoHash,
  magnet: e.magnet,
  infoHash: e.infoHash,
  // an entry from another device often has no `dn` on its magnet, and older entries have only `rootEntry`
  name: e.name ?? magnetName(e.magnet) ?? e.rootEntry ?? e.infoHash.slice(0, 8),
  size: e.size ?? 0,
  downloaded: 0,
  progress: 0,
  state: 'missing',
  down: 0,
  up: 0,
  peers: 0,
  seeds: 0,
  eta: '-',
  addedAt: e.addedAt,
  flags: 0,
  queuePosition: -1,
  stats: null,
  saveTo: e.saveTo,
  created: e.created === true,
  ...(e.private === true ? { private: true } : {}),
  files: listedFiles(e),
  ...(isNativeSavePath(e.savePath) ? { lost: chosenFiles({ files: listedFiles(e), wantedFiles: e.wantedFiles }) } : {}),
})

// The prefix keeps the id from parsing into a handle: every control of a live row does `Number(t.id)`.
const startingToTorrent = (e: Persisted): Torrent => ({
  ...ghostToTorrent(e),
  id: 'starting:' + e.infoHash,
  state: 'starting',
})

/** What the engine runs, with what its library entry knows, then the entries it does not run. */
export const libraryRows = (snaps: TorrentSnapshot[], list: Persisted[], words: IntlShape, now = Date.now()): Torrent[] => {
  const entryByHash = new Map(list.map((e) => [e.infoHash, e]))
  const live = snaps.map((s) => {
    const hash = magnetInfoHash(s.magnet)
    const entry = hash ? entryByHash.get(hash) : undefined
    const t = snapshotToTorrent(s, now, words, entry?.wantedFiles)
    return entry
      ? {
        ...t,
        saveTo: entry.saveTo,
        created: entry.created === true,
        ...(entry.private === true ? { private: true } : {}),
        ephemeral: entry.ephemeral === true,
        // the entry's clock, not the engine's: it survives a restart, and a ghost has it too
        addedAt: entry.addedAt ?? t.addedAt,
        wantedFiles: entry.wantedFiles,
        firstLast: entry.firstLast === true,
        forced: entry.forced === true,
        downloadLimit: entry.downloadLimit,
        uploadLimit: entry.uploadLimit,
      }
      : t
  })
  const liveHashes = new Set(live.map((t) => t.infoHash).filter(Boolean))
  return [...live, ...rowsForEntriesNotInTheEngine(list, liveHashes)]
}

export type UseTorrents = {
  torrents: Torrent[]
  list: Persisted[]
  addMagnet: TorrentClient['addMagnet']
  addTorrentFile: TorrentClient['addTorrentFile']
  start: (infoHash: string) => void
  startMany: (infoHashes: string[]) => void
  storageUnavailable: boolean
  workerError: string | null
  /** Null until the engine has reported once. */
  reachable: Reachability | null
  /** Null until an engine has said. */
  transport: EngineTransport | null
  /** Peers dialled in right now, not the running total `reachable` carries. */
  inboundNow: InboundNow
  /** Null until an engine has said. */
  dhtNodes: number | null
  /** A first visit in this browser, with an empty library. */
  sampleOffered: boolean
  /** Answers the offer for good in this browser; true adds the sample. */
  answerSample: (add: boolean) => void
  client: TorrentClient
}

// its webseed carries the download with no peers, which the tests rely on
const DEMO_TORRENT_URL = new URL('../assets/sintel.torrent', import.meta.url)
// the longest wait for a stalled cloud restore before the sample is offered
const DEMO_GRACE = 8_000

// temporary, so that the budget pass may reclaim it and `backupOf` keeps it out of the synced library
const addDemo = (client: TorrentClient) =>
  fetch(DEMO_TORRENT_URL)
    .then(async (res) => {
      if (!res.ok) throw new Error(String(res.status))
      client.addTorrentFile(new Uint8Array(await res.arrayBuffer()), { savePath: DEMO_SAVE_PATH, ephemeral: true })
    })
    .catch(() => client.addMagnet(DEMO_MAGNET, { savePath: DEMO_SAVE_PATH, ephemeral: true }))

const sampleAnswered = () => { try { localStorage.setItem(DEMO_SEEDED_KEY, '1') } catch { } }

export const useTorrents = (): UseTorrents => {
  const client = getTorrentClient()
  // a row's text is written as the list is built, so a change of language builds it again
  const words = useIntl()
  const [snaps, setSnaps] = useState<TorrentSnapshot[]>([])
  const [list, setList] = useState<Persisted[]>([])
  const [storageUnavailable, setStorageUnavailable] = useState(false)
  const [workerError, setWorkerError] = useState<string | null>(null)
  const [reachable, setReachable] = useState<Reachability | null>(null)
  const [transport, setTransport] = useState<EngineTransport | null>(null)
  const [inboundNow, setInboundNow] = useState<InboundNow>(NO_INBOUND)
  const [dhtNodes, setDhtNodes] = useState<number | null>(null)
  const [sampleOffered, setSampleOffered] = useState(false)
  useEffect(() => {
    const offReachable = client.onReachable(setReachable)
    const offTransport = client.onTransport(setTransport)
    const offInbound = client.onInboundNow(setInboundNow)
    const offDht = client.onDhtNodes(setDhtNodes)
    const offUnavailable = client.onStorageUnavailable(() => setStorageUnavailable(true))
    const offWorkerError = client.onWorkerError(({ message, fatal }) => { if (fatal) setWorkerError(message) })
    // The snapshots go too: their handles name other torrents in the next engine. Every started entry then shows as
    // `starting` until that engine reports it. `list` stays, since it comes from IndexedDB and belongs to no engine.
    const offReset = client.onEngineReset(() => { setWorkerError(null); setStorageUnavailable(false); setSnaps([]) })
    let checkedDemo = false
    const offList = client.onList((l) => {
      setList(l)
      // a temporary torrent (the sample, or a film opened in the player) does not answer the offer
      if (l.some((e) => !e.ephemeral)) { sampleAnswered(); setSampleOffered(false) }
    })
    const offState = client.onState((s) => {
      setSnaps(s)
      if (checkedDemo) return
      // only the engine's tab decides, so one tab offers it
      if (!client.owns()) return
      checkedDemo = true
      void Promise.race([cloudRestoreSettled, new Promise<void>((r) => setTimeout(r, DEMO_GRACE))])
        .then(() => {
          try {
            if (!localStorage.getItem(DEMO_SEEDED_KEY)) setSampleOffered(true)
          } catch { }
        })
    })
    return () => { offReachable(); offTransport(); offInbound(); offDht(); offUnavailable(); offWorkerError(); offReset(); offList(); offState() }
  }, [client])

  const torrents = useMemo(() => libraryRows(snaps, list, words), [snaps, list, words])

  const addMagnet = useCallback<TorrentClient['addMagnet']>((magnet, options) => { holdWhileStored(); return client.addMagnet(magnet, options) }, [client])
  const addTorrentFile = useCallback<TorrentClient['addTorrentFile']>((bytes, options) => { holdWhileStored(); return client.addTorrentFile(bytes, options) }, [client])
  // the account's .torrent is kept first where this device has none, so the engine has the file list from the start
  const start = useCallback((infoHash: string) => { void keepSyncedTorrentFile(infoHash).then(() => client.start(infoHash)) }, [client])
  const startMany = useCallback((infoHashes: string[]) => {
    void Promise.all(infoHashes.map((infoHash) => keepSyncedTorrentFile(infoHash))).then(() => client.startMany(infoHashes))
  }, [client])
  const answerSample = useCallback((add: boolean) => {
    sampleAnswered()
    setSampleOffered(false)
    if (add) void addDemo(client)
  }, [client])
  return { torrents, list, inboundNow, dhtNodes, addMagnet, addTorrentFile, start, startMany, storageUnavailable, workerError, reachable, transport, sampleOffered, answerSample, client }
}
