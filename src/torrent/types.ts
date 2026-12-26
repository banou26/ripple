import type { PieceBitfield, TorrentStatus } from 'libtorrent-wasm'
import type { SaveLocation } from './library'

import { TORRENT_FLAG, TORRENT_STATE } from 'libtorrent-wasm'

import { isGrantedSavePath } from './hybrid-storage'

// `starting` is a library row the engine has not reported yet, for over a second on a reload: nothing that needs an
// engine handle works on it. `missing` is a torrent this device does not run. `waiting` waits for Wi-Fi.
export type TorrentState = 'downloading' | 'seeding' | 'paused' | 'queued' | 'waiting' | 'completed' | 'error' | 'missing' | 'retrying' | 'checking' | 'starting'

export type TorrentFile = {
  name: string
  size: number
  /** Where the file starts in the torrent, in bytes. Absent for a list synced from another device. */
  offset?: number
  /** The index in the engine's file list, which every read uses. Not the place in a list the pads were filtered from. */
  index: number
  /** Zeroes that push the next file onto a piece boundary. Kept in the list, so that `files[i]` is the engine's file i. */
  pad?: boolean
}

/** The files a person sees, saves or archives. */
export const contentFiles = <F extends { pad?: boolean }>(files: F[] | undefined): F[] =>
  (files ?? []).filter((file) => !file.pad)

/** Every content file, unless the person left some out. */
export const chosenFiles = (t: { files?: TorrentFile[], wantedFiles?: number[] }): TorrentFile[] => {
  const wanted = t.wantedFiles && new Set(t.wantedFiles)
  return contentFiles(t.files).filter((file) => !wanted || wanted.has(file.index))
}

/** The only file it downloads. Undefined means a save gives a zip. */
export const onlyChosenFile = (t: { files?: TorrentFile[], wantedFiles?: number[] }): TorrentFile | undefined => {
  const chosen = chosenFiles(t)
  return chosen.length === 1 ? chosen[0] : undefined
}

/** Whether the engine asks peers for its pieces right now. */
export const isDownloading = (status: TorrentStatus | null | undefined): boolean =>
  status?.state === TORRENT_STATE.downloading && !status.paused && !status.errorCode && !(status.flags & TORRENT_FLAG.uploadMode)

export const leavesFilesOut = (t: { files?: TorrentFile[], wantedFiles?: number[] }): boolean =>
  chosenFiles(t).length < contentFiles(t.files).length

export type TorrentStats = {
  allTimeDownload: number
  allTimeUpload: number
  sessionDownload: number
  sessionUpload: number
  /** Bytes that failed their hash or were already held. */
  wasted: number
  /** The whole swarm, as the tracker counts it. -1 before an answer. */
  swarmSeeds: number
  swarmPeers: number
  numConnections: number
  connectionsLimit: number
  /** Complete copies the reachable peers add up to. Below 1, nobody in reach has all of it. */
  availability: number
  activeSeconds: number
  seedingSeconds: number
  /** This session's part of the two above, as a delta: see uptime.ts. */
  sessionActiveSeconds: number
  sessionSeedingSeconds: number
  /** Unix seconds, 0 for never, as is `lastSeenComplete`. */
  completedAt: number
  lastSeenComplete: number
  hadIncoming: boolean
  savePath: string
  pieceLength: number
  numPieces: number
  numPiecesHave: number
  /** Bytes of the chosen files still to come. */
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
  /** Milliseconds, from the library entry: the engine's is in seconds and starts over on a reload, and a ghost has none. */
  addedAt?: number
  /** `eta` as a number to sort by. Absent for no estimate, which sorts last. */
  etaSeconds?: number
  /** libtorrent's flags, read with `TORRENT_FLAG`. 0 for a row the engine does not have, not for "every option off". */
  flags: number
  /** -1 when it is not in libtorrent's queue. */
  queuePosition: number
  /** Null for a row the engine does not have. */
  stats: TorrentStats | null
  /** The pieces on disk. Absent until the engine has reported them. */
  bitfield?: PieceBitfield
  /** Where its files are meant to be, not where they are (`stats.savePath`). Absent means the global default. */
  saveTo?: SaveLocation
  /** Made on this device from the person's own files. See `Persisted.created`. */
  created?: boolean
  /** See `Persisted.private`. */
  private?: boolean
  /** A page asked for it, not the person: its bytes are a cache the engine may reclaim. */
  ephemeral?: boolean
  /** File indices, absent for all of them. */
  wantedFiles?: number[]
  firstLast?: boolean
  /** See `Persisted.forced`. */
  forced?: boolean
  /** Bytes per second, as last asked for: the engine cannot be asked. Absent was never set, 0 is exempt from a limit. */
  downloadLimit?: number
  uploadLimit?: number
  files?: TorrentFile[]
  /**
   * The chosen files of a torrent the engine does not run and that was in a folder of the person's, so they can point at
   * them. Empty where this device has no list of them.
   */
  lost?: TorrentFile[]
  /** See `no-peers.ts`. */
  noPeers?: boolean
  /** See `unavailable.ts`. */
  unavailable?: boolean
  retry?: {
    reason: 'stopped' | 'stalled'
    attempt: number
    retryInSeconds: number
    message?: string
    /** The browser had no room for it. */
    refused?: boolean
  }
}

/**
 * Not running, so its controls offer to start it. A Queued torrent counts only where Ripple parked it (paused with
 * auto-management off): one in libtorrent's queue, or not reported yet, offers Pause.
 */
export const stopped = (t: Torrent): boolean =>
  t.state === 'paused' || t.state === 'completed' || t.state === 'waiting'
  || (t.state === 'queued' && (t.flags & TORRENT_FLAG.paused) !== 0 && (t.flags & TORRENT_FLAG.autoManaged) === 0)

/** Every chosen file is on disk, so its controls say Stop or Start instead of Pause or Resume. */
export const finished = (t: Pick<Torrent, 'state'>): boolean => t.state === 'seeding' || t.state === 'completed'

/** A finished torrent without all its data: files left out or deleted, or chunks dropped by a windowed playback. */
export const isIncomplete = (t: Pick<Torrent, 'state' | 'files' | 'wantedFiles' | 'stats' | 'saveTo'>): boolean =>
  finished(t)
  && t.saveTo !== 'source'
  && !isGrantedSavePath(t.stats?.savePath)
  && (
    leavesFilesOut(t)
    || (!!t.stats && t.stats.numPieces > 0 && Number.isFinite(t.stats.numPiecesHave) && t.stats.numPiecesHave < t.stats.numPieces)
  )
