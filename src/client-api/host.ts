import type { IncomingConnection, IncomingConnectionInfo } from '@fkn/lib/packages'
import { onConnect } from '@fkn/lib/packages'

import type { RippleErrorCode } from '../sdk/errors'
import type {
  RippleFileInfo, RippleHub, RippleTorrentState, RippleTorrentStatus, TorrentSource,
  WireAddOptions, WireAddResult, WireReadOptions,
} from '../sdk/protocol'
import {
  CLIENT_MAX_READ_BYTES, CLIENT_PROTOCOL_TAG, CLIENT_PROTOCOL_VERSION,
} from '../sdk/protocol'
import { describeAddRequest } from '../router/add-request'
import type { TorrentClient, TorrentSnapshot } from '../torrent/client'
import { getTorrentClient } from '../torrent/client'
import { heldShare } from '../torrent/downloaded-ranges'
import { cacheSavePathFor } from '../torrent/library'
import { hexInfoHash, magnetInfoHash, magnetParam, sameInfoHash } from '../torrent/magnet'
import { stopsTorrent } from '../torrent/storage-budget'
import type { StorageFull } from '../torrent/storage-budget'
import { readTorrentFile } from '../torrent/torrent-file'
import { snapshotState } from '../torrent/use-torrents'

/** How long an add waits for the worker's answer before failing. */
const ADD_ANSWER_MS = 60_000
/** Pairing window used if the package host copies info without symbol properties. */
const PAIR_WAIT_MS = 60_000

const HOST_HUB = Symbol('ripple-client-hub')

/** Host-side RPC handler bound to one `ripple-client@1` connection. */
export type ConnectionHub = RippleHub & {
  /** Releases every caller-owned viewer, subscription, and pending read on disconnect. */
  dispose: () => void
}

type ReadEntry = {
  readId: string
  abort: AbortController
  tempViewer?: string
}

type SubscriberEntry = {
  handleId: string
  listener: (status: RippleTorrentStatus) => void
  lastJson: string
  seq: number
}

type OwnedTorrent = {
  handleId: string
  infoHash: string
  fallbackName: string
  source: TorrentSource
  engineHandle: number | null
  anchorAttachedHandle: number | null
  selectedFiles: number[] | null
  sequential: boolean
  anchorViewer: string
  fileViewers: Map<number, string>
  reads: Set<ReadEntry>
  subscribers: Map<string, SubscriberEntry>
  released: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const fail = <T>(code: RippleErrorCode, message: string): { ok: false, code: RippleErrorCode, message: string } | T =>
  ({ ok: false, code, message })

const ok = <T>(value: T): { ok: true, value: T } => ({ ok: true, value })

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value)

const basename = (path: string): string => {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? path : path.slice(idx + 1) || path
}

const dedupeIndices = (raw: unknown): number[] | null => {
  if (!Array.isArray(raw)) return null
  const out: number[] = []
  const seen = new Set<number>()
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) return null
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

const contentEntries = (snap: TorrentSnapshot | undefined) =>
  snap?.files
    ? snap.files.files
      .map((file, index) => ({ ...file, index }))
      .filter((file) => !file.pad)
    : []

/**
 * Creates a strictly caller-scoped RPC hub for a single third-party connection.
 * Every torrent added here stays temporary (`ephemeral: true`), is isolated to `owned`,
 * and is cleaned up without disturbing the user's saved library when released or closed.
 */
export const createConnectionHub = (getClient: () => TorrentClient = getTorrentClient): ConnectionHub => {
  let client: TorrentClient | null = null
  let disposed = false
  let storageIsUnavailable = false
  let fatalError: string | null = null
  let storageFullState: StorageFull = false
  let latestSnapshots: TorrentSnapshot[] = []
  const clientOffs: (() => void)[] = []

  const owned = new Map<string, OwnedTorrent>()
  const subscriptions = new Map<string, SubscriberEntry>()
  const reads = new Map<string, AbortController>()
  const disposeWaiters = new Set<() => void>()

  const findSnapshot = (infoHash: string): TorrentSnapshot | undefined =>
    latestSnapshots.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash))

  const findEntrySnapshot = (entry: OwnedTorrent): TorrentSnapshot | undefined => {
    if (entry.engineHandle !== null) {
      const byHandle = latestSnapshots.find((s) => s.handle === entry.engineHandle)
      if (byHandle && sameInfoHash(magnetInfoHash(byHandle.magnet), entry.infoHash)) return byHandle
    }
    return findSnapshot(entry.infoHash)
  }

  const projectStatus = (entry: OwnedTorrent, snap: TorrentSnapshot | undefined): RippleTorrentStatus => {
    const rawFiles = contentEntries(snap)
    const metadataReady = Boolean(snap?.files)
    const selectedSet = entry.selectedFiles ? new Set(entry.selectedFiles) : null
    const snapState = snap ? snapshotState(snap) : 'starting'
    const engineComplete = snap?.status?.state === 4 || snap?.status?.state === 5 || snapState === 'seeding' || snapState === 'completed'

    const files: RippleFileInfo[] = rawFiles.map((file) => {
      const selected = !selectedSet || selectedSet.has(file.index)
      const progress = file.size === 0
        ? 1
        : snap?.bitfield
          ? clamp01(heldShare(snap.bitfield, { offset: file.offset, size: file.size }))
          : engineComplete
            ? 1
            : 0
      const downloaded = file.size === 0 ? 0 : Math.min(file.size, Math.round(progress * file.size))
      return {
        index: file.index,
        path: file.path,
        name: basename(file.path),
        size: file.size,
        downloaded,
        progress,
        selected,
      }
    })

    const selectedFiles = files.filter((file) => file.selected)
    const size = metadataReady ? selectedFiles.reduce((sum, file) => sum + file.size, 0) : 0
    const downloaded = metadataReady ? selectedFiles.reduce((sum, file) => sum + file.downloaded, 0) : 0
    const progress = !metadataReady
      ? 0
      : size > 0
        ? clamp01(downloaded / size)
        : selectedFiles.length > 0
          ? 1
          : 0

    const snapshotErr = snap?.status?.error
      ? snap.status.error
      : snap?.status?.errorCode
        ? `error ${snap.status.errorCode}`
        : null
    const error = fatalError ?? snapshotErr ?? (storageIsUnavailable ? 'browser storage is unavailable' : null)

    let state: RippleTorrentState
    if (error) state = 'error'
    else if (!metadataReady) state = 'metadata'
    else if (selectedFiles.length > 0 && progress >= 1 && snapState !== 'seeding') state = 'completed'
    else if (snapState === 'starting') state = 'metadata'
    else if (snapState === 'missing') state = 'error'
    else state = snapState

    const dn = snap ? magnetParam(snap.magnet, 'dn') : undefined
    const name = dn ?? snap?.files?.files[0]?.path.split('/')[0] ?? entry.fallbackName

    return {
      infoHash: entry.infoHash,
      name,
      state,
      metadataReady,
      size,
      downloaded,
      progress,
      downloadRate: snap?.displayDownloadRate ?? snap?.status?.downloadRate ?? 0,
      uploadRate: snap?.status?.uploadRate ?? 0,
      peers: snap?.status?.numPeers ?? 0,
      seeds: snap?.status?.numSeeds ?? 0,
      files,
      storageFull: stopsTorrent(storageFullState, true),
      tooBig: snap?.tooBig === true,
      storageUnavailable: storageIsUnavailable,
      error,
    }
  }

  const pushEntryStatus = (entry: OwnedTorrent) => {
    if (disposed || entry.released || entry.subscribers.size === 0) return
    const next = projectStatus(entry, findEntrySnapshot(entry))
    const nextJson = JSON.stringify(next)
    for (const sub of [...entry.subscribers.values()]) {
      if (sub.lastJson === nextJson) continue
      sub.lastJson = nextJson
      sub.seq += 1
      void Promise.resolve().then(() => sub.listener(next)).catch(() => {})
    }
  }

  const pushAllStatuses = () => {
    for (const entry of owned.values()) pushEntryStatus(entry)
  }

  const syncViewers = (entry: OwnedTorrent, snap: TorrentSnapshot | undefined) => {
    if (!client || disposed || entry.released || !snap) return
    entry.engineHandle = snap.handle
    if (entry.anchorAttachedHandle !== snap.handle) {
      entry.anchorAttachedHandle = snap.handle
      client.watch(entry.anchorViewer, snap.handle, 0, 0, undefined, true)
    }
    if (!snap.files) return
    const activeContent = contentEntries(snap).filter((file) => file.size > 0)
    const chosenSet = entry.selectedFiles ? new Set(entry.selectedFiles) : null
    const desired = activeContent
      .filter((file) => !chosenSet || chosenSet.has(file.index))
      .map((file) => file.index)
    const desiredSet = new Set(desired)
    for (const [idx, viewer] of [...entry.fileViewers]) {
      if (!desiredSet.has(idx)) {
        client.unwatch(viewer)
        entry.fileViewers.delete(idx)
      }
    }
    for (const idx of desired) {
      if (!entry.fileViewers.has(idx)) {
        const viewer = client.newViewerId()
        entry.fileViewers.set(idx, viewer)
        client.watch(viewer, snap.handle, idx, 0, undefined, false, !entry.sequential)
      }
    }
  }

  const ensureClient = (): TorrentClient => {
    if (client) return client
    const c = getClient()
    client = c
    clientOffs.push(
      c.onState((snaps) => {
        latestSnapshots = snaps
        for (const entry of owned.values()) {
          const snap = findEntrySnapshot(entry)
          syncViewers(entry, snap)
          pushEntryStatus(entry)
        }
      }),
      c.onStorageFull((full) => {
        storageFullState = full
        pushAllStatuses()
      }),
      c.onStorageUnavailable(() => {
        storageIsUnavailable = true
        pushAllStatuses()
      }),
      c.onWorkerError(({ message, fatal }) => {
        if (fatal) {
          fatalError = message
          pushAllStatuses()
        }
      }),
      c.onEngineReset(() => {
        // its numbers name other torrents in the next engine
        latestSnapshots = []
        // the next engine says these again when they still hold
        fatalError = null
        storageIsUnavailable = false
        storageFullState = false
        for (const entry of owned.values()) {
          if (entry.released) continue
          entry.engineHandle = null
          entry.anchorAttachedHandle = null
          entry.fileViewers.clear()
          if ('magnet' in entry.source && typeof entry.source.magnet === 'string') {
            c.addMagnet(entry.source.magnet, { ephemeral: true, hold: true })
          } else if ('torrentFile' in entry.source && entry.source.torrentFile.byteLength > 0) {
            c.addTorrentFile(entry.source.torrentFile.slice(), {
              ephemeral: true,
              savePath: cacheSavePathFor(entry.infoHash),
            })
          }
        }
      }),
    )
    return c
  }

  const releaseEntry = (entry: OwnedTorrent) => {
    if (entry.released) return
    entry.released = true
    owned.delete(entry.handleId)
    for (const readEntry of [...entry.reads]) {
      reads.delete(readEntry.readId)
      readEntry.abort.abort()
      if (client && readEntry.tempViewer) client.unwatch(readEntry.tempViewer)
    }
    entry.reads.clear()
    for (const subId of [...entry.subscribers.keys()]) {
      subscriptions.delete(subId)
    }
    entry.subscribers.clear()
    if (client) {
      client.unwatch(entry.anchorViewer)
      for (const viewer of entry.fileViewers.values()) client.unwatch(viewer)
    }
    entry.fileViewers.clear()
  }

  const waitForAddAndSnapshot = (
    c: TorrentClient,
    addId: string,
    infoHash: string,
  ): Promise<{ ok: true, snap: TorrentSnapshot } | { ok: false, code: RippleErrorCode, message: string }> =>
    new Promise((resolve) => {
      let settled = false
      let addConfirmed = false
      const cleanups: (() => void)[] = []
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanup = () => {
        clearTimeout(timer)
        timer = undefined
        for (const off of cleanups.splice(0)) off()
      }

      const finish = (res: { ok: true, snap: TorrentSnapshot } | { ok: false, code: RippleErrorCode, message: string }) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(res)
      }

      if (disposed) {
        finish(fail('disposed', 'connection closed'))
        return
      }
      const onDispose = () => finish(fail('disposed', 'connection closed'))
      disposeWaiters.add(onDispose)
      cleanups.push(() => disposeWaiters.delete(onDispose))

      const maybeFinishWithSnap = (snaps: TorrentSnapshot[]) => {
        if (!addConfirmed) return
        if (disposed) {
          finish(fail('disposed', 'connection closed'))
          return
        }
        const match = snaps.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash))
        if (match) finish({ ok: true, snap: match })
      }

      timer = setTimeout(() => finish(fail('failed', 'timed out waiting for torrent add')), ADD_ANSWER_MS)

      cleanups.push(
        c.onStorageUnavailable(() => {
          finish(fail('storage-unavailable', 'browser storage is unavailable'))
        }),
        c.onWorkerError(({ message, fatal }) => {
          if (fatal) finish(fail('unavailable', message || 'torrent engine stopped'))
        }),
        c.onState((snaps) => {
          latestSnapshots = snaps
          maybeFinishWithSnap(snaps)
        }),
        c.onAddAnswer((answer) => {
          if (answer.addId !== addId) return
          if (disposed) {
            finish(fail('disposed', 'connection closed'))
            return
          }
          if (!answer.added) {
            finish(fail('failed', 'failed to add torrent'))
            return
          }
          addConfirmed = true
          maybeFinishWithSnap(latestSnapshots)
        }),
      )
    })

  return {
    hello: async () => ({ protocol: CLIENT_PROTOCOL_VERSION, min: 1 }),

    add: async (source: TorrentSource, options?: WireAddOptions) => {
      if (disposed) return fail('disposed', 'connection closed')
      if (storageIsUnavailable) return fail('storage-unavailable', 'browser storage is unavailable')
      if (fatalError) return fail('unavailable', fatalError)
      if (!isRecord(source)) return fail('invalid', 'source must be an object with magnet or torrentFile')

      const rawSource: { magnet?: unknown, torrentFile?: unknown } = source
      const hasMagnet = rawSource.magnet !== undefined
      const hasFile = rawSource.torrentFile !== undefined
      if (hasMagnet === hasFile) return fail('invalid', 'provide either magnet or torrentFile')

      let magnet: string | null = null
      let torrentBytes: Uint8Array | null = null
      if (hasMagnet) {
        if (typeof rawSource.magnet !== 'string' || !rawSource.magnet.trim()) return fail('invalid', 'magnet must be a non-empty string')
        magnet = rawSource.magnet.trim()
      } else {
        if (!(rawSource.torrentFile instanceof Uint8Array) || rawSource.torrentFile.byteLength === 0) {
          return fail('invalid', 'torrentFile must be a non-empty Uint8Array')
        }
        torrentBytes = new Uint8Array(rawSource.torrentFile)
      }

      let selectedFiles: number[] | null = null
      let sequential = false
      if (options !== undefined) {
        if (!isRecord(options)) return fail('invalid', 'options must be an object')
        if (options.sequential !== undefined && typeof options.sequential !== 'boolean') {
          return fail('invalid', 'options.sequential must be a boolean')
        }
        sequential = options.sequential === true
        if (options.files !== undefined) {
          const cleaned = dedupeIndices(options.files)
          if (cleaned === null) return fail('invalid', 'options.files must be an array of non-negative integers')
          selectedFiles = cleaned
        }
      }

      let infoHash: string
      let fallbackName: string
      let parsedMagnet: string | null = magnet

      if (magnet !== null) {
        const req = describeAddRequest({ magnet })
        if (!req.ok) return fail('invalid', req.problem)
        infoHash = hexInfoHash(req.infoHash)
        fallbackName = req.name || infoHash
        parsedMagnet = req.magnet
      } else if (torrentBytes !== null) {
        const subject = await readTorrentFile(torrentBytes)
        if (disposed) return fail('disposed', 'connection closed')
        if (!subject) return fail('invalid', 'invalid .torrent file')
        const rawHash = magnetInfoHash(subject.magnet)
        if (!rawHash) return fail('invalid', 'could not read info hash from .torrent file')
        infoHash = hexInfoHash(rawHash)
        fallbackName = subject.name || infoHash
        if (selectedFiles !== null) {
          const validIndices = new Set((subject.files ?? []).map((file) => file.index))
          for (const idx of selectedFiles) {
            if (!validIndices.has(idx)) return fail('invalid', `unknown file index ${idx}`)
          }
        }
      } else {
        return fail('invalid', 'source must contain magnet or torrentFile')
      }

      const activeClient = ensureClient()
      try {
        await activeClient.ready
      } catch (err) {
        if (disposed) return fail('disposed', 'connection closed')
        if (storageIsUnavailable) return fail('storage-unavailable', 'browser storage is unavailable')
        return fail('unavailable', err instanceof Error ? err.message : 'torrent engine unavailable')
      }
      if (disposed) return fail('disposed', 'connection closed')
      if (storageIsUnavailable) return fail('storage-unavailable', 'browser storage is unavailable')
      if (fatalError) return fail('unavailable', fatalError)

      const addId = crypto.randomUUID()
      const waiting = waitForAddAndSnapshot(activeClient, addId, infoHash)

      if (parsedMagnet !== null) {
        activeClient.addMagnet(parsedMagnet, { ephemeral: true, hold: true, addId })
      } else if (torrentBytes !== null) {
        // addTorrentFile transfers the Uint8Array buffer to the worker, so send a fresh slice.
        // Do not pass wanted or sequential: worker.ts persists those globally, while third-party
        // selections and sequential streaming are driven exclusively per connection by syncViewers.
        activeClient.addTorrentFile(torrentBytes.slice(), {
          ephemeral: true,
          savePath: cacheSavePathFor(infoHash),
          addId,
        })
      }

      const settled = await waiting
      if (!settled.ok) return settled
      if (disposed) return fail('disposed', 'connection closed')

      const handleId = crypto.randomUUID()
      const entry: OwnedTorrent = {
        handleId,
        infoHash,
        fallbackName,
        source: parsedMagnet !== null ? { magnet: parsedMagnet } : { torrentFile: torrentBytes ?? new Uint8Array(0) },
        engineHandle: settled.snap.handle,
        anchorAttachedHandle: null,
        selectedFiles,
        sequential,
        anchorViewer: activeClient.newViewerId(),
        fileViewers: new Map(),
        reads: new Set(),
        subscribers: new Map(),
        released: false,
      }
      owned.set(handleId, entry)
      syncViewers(entry, settled.snap)

      const status = projectStatus(entry, settled.snap)
      const value: WireAddResult = { handleId, infoHash, status }
      return ok(value)
    },

    status: async (handleId: string) => {
      if (disposed) return fail('disposed', 'connection closed')
      const entry = owned.get(handleId)
      if (!entry || entry.released) return fail('not-found', 'torrent handle not found')
      return ok(projectStatus(entry, findEntrySnapshot(entry)))
    },

    selectFiles: async (handleId: string, indices: number[] | null) => {
      if (disposed) return fail('disposed', 'connection closed')
      const entry = owned.get(handleId)
      if (!entry || entry.released) return fail('not-found', 'torrent handle not found')
      let cleaned: number[] | null
      if (indices === null) {
        cleaned = null
      } else {
        cleaned = dedupeIndices(indices)
        if (cleaned === null) return fail('invalid', 'indices must be an array of non-negative integers or null')
      }
      const snap = findEntrySnapshot(entry)
      if (cleaned !== null && snap?.files) {
        const valid = new Set(contentEntries(snap).map((file) => file.index))
        for (const idx of cleaned) {
          if (!valid.has(idx)) return fail('invalid', `unknown file index ${idx}`)
        }
      }
      entry.selectedFiles = cleaned
      syncViewers(entry, snap)
      const next = projectStatus(entry, snap)
      pushEntryStatus(entry)
      return ok(next)
    },

    subscribe: async (handleId: string, listener: (status: RippleTorrentStatus) => void) => {
      if (disposed) return fail('disposed', 'connection closed')
      const entry = owned.get(handleId)
      if (!entry || entry.released) return fail('not-found', 'torrent handle not found')
      if (typeof listener !== 'function') return fail('invalid', 'listener must be a function')
      const id = crypto.randomUUID()
      const current = projectStatus(entry, findEntrySnapshot(entry))
      const sub: SubscriberEntry = { handleId, listener, lastJson: JSON.stringify(current), seq: 0 }
      entry.subscribers.set(id, sub)
      subscriptions.set(id, sub)
      void Promise.resolve().then(() => {
        if (disposed || entry.released || !entry.subscribers.has(id) || sub.seq !== 0) return
        listener(current)
      }).catch(() => {})
      return ok(id)
    },

    unsubscribe: async (subscriptionId: string) => {
      const sub = subscriptions.get(subscriptionId)
      if (!sub) return
      subscriptions.delete(subscriptionId)
      owned.get(sub.handleId)?.subscribers.delete(subscriptionId)
    },

    read: async (handleId: string, fileIndex: number, offset: number, length: number, options: WireReadOptions) => {
      if (disposed) return fail('disposed', 'connection closed')
      if (storageIsUnavailable) return fail('storage-unavailable', 'browser storage is unavailable')
      if (fatalError) return fail('unavailable', fatalError)
      const entry = owned.get(handleId)
      if (!entry || entry.released) return fail('not-found', 'torrent handle not found')

      if (typeof fileIndex !== 'number' || !Number.isSafeInteger(fileIndex) || fileIndex < 0) {
        return fail('invalid', 'fileIndex must be a non-negative integer')
      }
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        return fail('invalid', 'offset must be a non-negative integer')
      }
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > CLIENT_MAX_READ_BYTES) {
        return fail('invalid', `length must be an integer between 0 and ${CLIENT_MAX_READ_BYTES}`)
      }
      if (!isRecord(options) || typeof options.readId !== 'string' || !options.readId) {
        return fail('invalid', 'options.readId must be a non-empty string')
      }
      if (options.prioritize !== undefined && typeof options.prioritize !== 'boolean') {
        return fail('invalid', 'options.prioritize must be a boolean')
      }
      if (options.bulk !== undefined && typeof options.bulk !== 'boolean') {
        return fail('invalid', 'options.bulk must be a boolean')
      }

      const activeClient = ensureClient()
      const snap = findEntrySnapshot(entry)
      if (!snap?.files) return fail('unavailable', 'torrent metadata is not ready yet')
      const target = snap.files.files[fileIndex]
      if (!target || target.pad) return fail('not-found', `file index ${fileIndex} not found`)
      if (offset > target.size) return fail('invalid', 'read offset is past end of file')

      const len = Math.min(length, target.size - offset)
      if (len === 0) return ok(new Uint8Array(0))
      if (reads.has(options.readId)) return fail('invalid', 'duplicate readId')

      const abort = new AbortController()
      const readEntry: ReadEntry = { readId: options.readId, abort }
      entry.reads.add(readEntry)
      reads.set(options.readId, abort)

      const prioritize = options.prioritize !== false
      const bulk = options.bulk === true
      let tempViewer: string | undefined
      let viewer: string | undefined
      if (prioritize) {
        viewer = entry.fileViewers.get(fileIndex)
        if (!viewer) {
          tempViewer = activeClient.newViewerId()
          readEntry.tempViewer = tempViewer
          viewer = tempViewer
          activeClient.watch(tempViewer, snap.handle, fileIndex, offset, undefined, false, bulk)
        }
      }

      try {
        const data = await activeClient.read(snap.handle, fileIndex, offset, len, prioritize, viewer, abort.signal)
        if (disposed) return fail('disposed', 'connection closed')
        if (entry.released) return fail('not-found', 'torrent handle not found')
        return ok(data)
      } catch (err) {
        if (abort.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return fail('aborted', 'read aborted')
        }
        if (stopsTorrent(storageFullState, true)) return fail('storage-full', 'browser storage is full')
        if (storageIsUnavailable) return fail('storage-unavailable', 'browser storage is unavailable')
        return fail('unavailable', err instanceof Error ? err.message : 'read failed')
      } finally {
        entry.reads.delete(readEntry)
        reads.delete(options.readId)
        if (tempViewer) activeClient.unwatch(tempViewer)
      }
    },

    cancelRead: async (readId: string) => {
      if (typeof readId !== 'string' || !readId) return
      reads.get(readId)?.abort()
    },

    release: async (handleId: string) => {
      const entry = owned.get(handleId)
      if (entry) releaseEntry(entry)
    },

    dispose: () => {
      if (disposed) return
      disposed = true
      for (const wake of [...disposeWaiters]) wake()
      disposeWaiters.clear()
      for (const entry of [...owned.values()]) releaseEntry(entry)
      for (const abort of [...reads.values()]) abort.abort()
      reads.clear()
      subscriptions.clear()
      for (const off of clientOffs.splice(0)) off()
    },
  }
}

type StampedInfo = IncomingConnectionInfo & { [HOST_HUB]?: ConnectionHub }
type StampedConnection = IncomingConnection & { [HOST_HUB]?: ConnectionHub }

/**
 * Registers Ripple's `onConnect` package host for `ripple-client@1`, refusing any unknown protocol
 * and releasing each caller's resources when its connection closes.
 */
export const createClientHost = (deps?: {
  getClient?: () => TorrentClient
  onConnect?: typeof onConnect
}) => {
  const getClient = deps?.getClient ?? getTorrentClient
  const listen = deps?.onConnect ?? onConnect
  const unpaired = new Map<string, { hub: ConnectionHub, at: number }[]>()
  const pairKey = (info: { from: string, protocol: string | null }) => `${info.from}\0${info.protocol ?? ''}`
  const waitingFor = (key: string) => {
    const now = Date.now()
    const fresh = (unpaired.get(key) ?? []).filter((one) => now - one.at < PAIR_WAIT_MS)
    if (fresh.length) unpaired.set(key, fresh)
    else unpaired.delete(key)
    return fresh
  }

  // Intentionally do not require info.brokered: any framing origin already matches /watch and stays origin-partitioned.
  return listen((info) => {
    if (info.protocol !== CLIENT_PROTOCOL_TAG) {
      throw new Error(`unsupported protocol ${String(info.protocol)}`)
    }
    const hub = createConnectionHub(getClient)
    ;(info as StampedInfo)[HOST_HUB] = hub
    const key = pairKey(info)
    unpaired.set(key, [...waitingFor(key), { hub, at: Date.now() }])

    // Expose only the RPC methods over osra; keep `dispose` bound to `connection.closed`.
    return {
      hello: hub.hello,
      add: hub.add,
      status: hub.status,
      selectFiles: hub.selectFiles,
      subscribe: hub.subscribe,
      unsubscribe: hub.unsubscribe,
      read: hub.read,
      cancelRead: hub.cancelRead,
      release: hub.release,
    }
  }, (connection) => {
    const key = pairKey(connection)
    const waiting = waitingFor(key)
    const hub = (connection as StampedConnection)[HOST_HUB] ?? waiting[0]?.hub
    if (hub) {
      const rest = waiting.filter((one) => one.hub !== hub)
      if (rest.length) unpaired.set(key, rest)
      else unpaired.delete(key)
      void connection.closed.then(() => hub.dispose())
    }
  })
}

let hostStarted = false

/** Starts the `ripple-client@1` package host at most once in this frame. */
export const startClientHost = (): void => {
  if (hostStarted) return
  hostStarted = true
  createClientHost()
}
