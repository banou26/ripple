import type { PieceBitfield, TorrentStatus } from 'libtorrent-wasm'
import type { SaveLocation } from './library'

import { TORRENT_FLAG, TORRENT_STATE } from 'libtorrent-wasm'

import { isGrantedSavePath } from './hybrid-storage'

// `starting` is a library row the ENGINE has not reported yet, which on a reload is its state for
// well over a second: the session cannot be built until the relay grants a listen port, and that is
// two round trips. It is not `missing`, which means the files are not on this device at all, and it
// is not `queued`, which is a real position in libtorrent's queue. It is "we know this torrent, ask
// again in a moment", and everything that needs an engine handle is unavailable while it lasts.
export type TorrentState = 'downloading' | 'seeding' | 'paused' | 'queued' | 'completed' | 'error' | 'missing' | 'retrying' | 'checking' | 'starting'

export type TorrentFile = {
  name: string
  size: number
  /** Where the file starts in the torrent's pieces, in bytes. Absent for a list synced from another device. */
  offset?: number
  /**
   * This file's index in the ENGINE's file list, which is what every read is addressed by.
   *
   * Carried explicitly rather than left as the array position, because a v2 or hybrid torrent's
   * list holds pad files that no list a person sees should include. Filtering them out of a copy of
   * this array is then safe: the entries still know where they are.
   */
  index: number
  /**
   * A PAD FILE: zeroes a v2 or hybrid torrent inserts to push the next file onto a piece boundary.
   *
   * Kept in this list rather than filtered from it, so `files[i]` and the engine's index i stay the
   * same thing for every caller that already relies on it. Anything a person SEES, anything copied
   * to their folder and anything put in an archive uses `contentFiles` instead.
   */
  pad?: boolean
}

/** The person's own files: this list without the padding a v2 or hybrid torrent carries. */
export const contentFiles = <F extends { pad?: boolean }>(files: F[] | undefined): F[] =>
  (files ?? []).filter((file) => !file.pad)

/** The content files this torrent downloads: every one, unless the person left some out. */
export const chosenFiles = (t: { files?: TorrentFile[], wantedFiles?: number[] }): TorrentFile[] => {
  const wanted = t.wantedFiles && new Set(t.wantedFiles)
  return contentFiles(t.files).filter((file) => !wanted || wanted.has(file.index))
}

/** What a save of the torrent gives: this file, the only one it downloads, or with undefined a zip of its chosen files. */
export const onlyChosenFile = (t: { files?: TorrentFile[], wantedFiles?: number[] }): TorrentFile | undefined => {
  const chosen = chosenFiles(t)
  return chosen.length === 1 ? chosen[0] : undefined
}

/** Whether the engine asks peers for pieces of it right now: no pause, no place in its queue and no error keeps it from that. */
export const isDownloading = (status: TorrentStatus | null | undefined): boolean =>
  status?.state === TORRENT_STATE.downloading && !status.paused && !status.errorCode && !(status.flags & TORRENT_FLAG.uploadMode)

export const leavesFilesOut = (t: { files?: TorrentFile[], wantedFiles?: number[] }): boolean =>
  chosenFiles(t).length < contentFiles(t.files).length

export type TorrentStats = {
  /** Bytes moved across every session. What a share ratio must be computed from. */
  allTimeDownload: number
  allTimeUpload: number
  /** Of those two, what this session moved. */
  sessionDownload: number
  sessionUpload: number
  /** Bytes that arrived and could not be used: failed hashes plus data already held. */
  wasted: number
  /** The whole SWARM per the tracker, as opposed to who we are connected to. -1 before an answer. */
  swarmSeeds: number
  swarmPeers: number
  numConnections: number
  connectionsLimit: number
  /** Complete copies the reachable peers add up to. Below 1 means nobody visible has all of it. */
  availability: number
  activeSeconds: number
  seedingSeconds: number
  /**
   * Of the two totals above, what THIS session contributed.
   *
   * Shown beside them the way `sessionDownload` sits beside `allTimeDownload`, and derived the same
   * way the totals are: a delta against the engine's reading when the torrent was added, never the
   * engine's reading itself, which a resume blob may have started part way up. See uptime.ts.
   */
  sessionActiveSeconds: number
  sessionSeedingSeconds: number
  /** Unix seconds, 0 for something that has not happened. */
  completedAt: number
  lastSeenComplete: number
  hadIncoming: boolean
  savePath: string
  pieceLength: number
  numPieces: number
  numPiecesHave: number
  /** Bytes of the chosen files still to come, which is what the time left is counted from. */
  remaining: number
}

export type Torrent = {
  id: string
  magnet?: string
  infoHash?: string
  name: string
  size: number
  downloaded: number
  progress: number
  state: TorrentState
  down: number
  up: number
  peers: number
  seeds: number
  eta: string
  /**
   * When this torrent was added, in MILLISECONDS, or absent where nothing recorded it.
   *
   * Taken from the library entry rather than from the engine's add time, which is unix SECONDS, is 0
   * for something that never happened, starts again whenever a reload adds the torrent to a new
   * session, and does not exist for a ghost. The entry has it for every row a person
   * can see, which is what a sort needs: a key that exists for live rows and not for ghosts would
   * quietly bunch every ghost together at one end for a reason nobody could read off the screen.
   */
  addedAt?: number
  /**
   * The same answer as `eta`, as a NUMBER, or absent when there is nothing to estimate.
   *
   * `eta` is formatted for a person and sorts like nonsense: as text, "10m 00s" comes before "9s".
   * Absent for anything complete, paused or stalled, which is correct rather than a gap; those sort
   * last on this key because "no estimate" is not "arriving soon".
   */
  etaSeconds?: number
  /**
   * libtorrent's flag word for this torrent, read through `TORRENT_FLAG` from libtorrent-wasm.
   *
   * 0 for a library ghost, which is a torrent this device knows about but has not added to the
   * session, so it has no flags to have. Anything offering a control per flag has to treat that as
   * "no torrent here" rather than as "every option off".
   */
  flags: number
  /** Position in libtorrent's queue, or -1 when the torrent is not queued at all. */
  queuePosition: number
  /**
   * Everything a details pane shows and a row does not, straight off the engine. Null for a
   * library ghost, which has no engine state to report.
   */
  stats: TorrentStats | null
  /** The pieces on disk, as the engine last reported them. Absent for a row the engine has not reported. */
  bitfield?: PieceBitfield
  /**
   * Where this torrent's files are meant to live, when it has said something of its own.
   *
   * Absent means "whatever the global default is", which is a different fact from choosing browser
   * storage explicitly, so it is not filled in with a default here. It is also not where the files
   * ARE: that is `stats.savePath`, and the two disagree for as long as a move is pending.
   */
  saveTo?: SaveLocation
  /** True for a torrent made on this device from the person's own files. See `Persisted.created`. */
  created?: boolean
  /** True when the torrent is known to be private (BEP 27). See `Persisted.private`. */
  private?: boolean
  /**
   * True for a torrent a PAGE asked for rather than the person: its bytes are a cache the engine may
   * reclaim, and it is not part of the library.
   *
   * The engine's own distinction, surfaced rather than re-derived, because "did this row exist before
   * I touched it" cannot be answered by watching the list: an ephemeral add lands in it too, and a
   * moment later the two are indistinguishable.
   */
  ephemeral?: boolean
  /** File indices this torrent is downloading, absent meaning all of them. */
  wantedFiles?: number[]
  /** qBittorrent's "Download first and last pieces first". */
  firstLast?: boolean
  /** The person's Force start: it runs outside libtorrent's queue. See `Persisted.forced`. */
  forced?: boolean
  /**
   * This torrent's own speed ceilings in bytes per second, absent where it has never been given one.
   *
   * Remembered rather than reported. The engine has no readable answer for these: its getters are
   * sync calls into a context that only runs inside a tick, so what is shown is what was asked for.
   * Absent and 0 are different, and 0 is a torrent deliberately exempted from a limit.
   */
  downloadLimit?: number
  uploadLimit?: number
  files?: TorrentFile[]
  /**
   * The chosen files of a torrent the engine does not run, where they were in a folder of the person's, on this device
   * or another, so they may point at them. Empty where this device has no list of them, and absent for any other torrent.
   */
  lost?: TorrentFile[]
  /** True once a download has gone long enough with nobody connected for its row to say so. See `no-peers.ts`. */
  noPeers?: boolean
  /** True once connected peers have gone long enough without holding every needed piece. See `unavailable.ts`. */
  unavailable?: boolean
  retry?: {
    reason: 'stopped' | 'stalled'
    attempt: number
    retryInSeconds: number
    message?: string
  }
}

/**
 * Not running, so its row, its options and the bar for selected rows offer to start it. A Queued torrent counts only
 * where Ripple parked it (paused, auto-management off): one libtorrent's queue holds, or one the engine has not reported
 * on yet, offers Pause, which takes it out of the queue until a resume hands it back.
 */
export const stopped = (t: Torrent): boolean =>
  t.state === 'paused' || t.state === 'completed'
  || (t.state === 'queued' && (t.flags & TORRENT_FLAG.paused) !== 0 && (t.flags & TORRENT_FLAG.autoManaged) === 0)

/** Every chosen file on disk, so the control that pauses or resumes it says Stop or Start, as qBittorrent's does. */
export const finished = (t: Pick<Torrent, 'state'>): boolean => t.state === 'seeding' || t.state === 'completed'

/**
 * Whether a finished torrent holds only part of its data: files deleted or left out,
 * or earlier chunks dropped during windowed playback (excluding granted-folder and source torrents).
 */
export const isIncomplete = (t: Pick<Torrent, 'state' | 'files' | 'wantedFiles' | 'stats' | 'saveTo'>): boolean =>
  finished(t)
  && t.saveTo !== 'source'
  && !isGrantedSavePath(t.stats?.savePath)
  && (
    leavesFilesOut(t)
    || (!!t.stats && t.stats.numPieces > 0 && Number.isFinite(t.stats.numPiecesHave) && t.stats.numPiecesHave < t.stats.numPieces)
  )
