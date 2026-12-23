import { useCallback, useEffect, useRef, useState } from 'react'

import type { TorrentClient, TorrentSnapshot } from './client'
import type { StorageFull } from './storage-budget'
import { intl } from '../i18n'
import { getTorrentClient } from './client'
import { magnetInfoHash, readableMagnet, sameInfoHash } from './magnet'
import { stopsTorrent } from './storage-budget'

export type DownloadTorrent = {
  client: TorrentClient
  snapshot: TorrentSnapshot | null
  handle: number | null
  /** Sent with every read of this export, so the engine plans the swarm around it. */
  viewer: string
  /** Starts the transfer, for the files the export is about to read, in its order. */
  claim: (toRead: number[]) => void
  /**
   * Turns the claim back into a hold. A claim replaces the hold, so without this a cancelled download goes on for as long
   * as the page is open, and the stored plan never reaches libtorrent.
   */
  release: () => void
  engineError: string | null
  storageFull: boolean
  /** The engine cannot add this link, so no torrent will ever be listed for it. */
  unreadable: boolean
  /** The engine listed the torrent and no longer does. */
  removed: boolean
}

/**
 * The engine side of a download page. Until `claim` is called, `applyViewing` holds the torrent at 0 B/s once its file
 * list is in. Not `usePlayerTorrent`, whose cache of read windows would keep a copy of the whole export in memory.
 */
export const useDownloadTorrent = (magnet: string | undefined): DownloadTorrent => {
  const client = getTorrentClient()
  const handleRef = useRef<number | null>(null)
  const viewerRef = useRef<string>(undefined as unknown as string)
  if (!viewerRef.current) viewerRef.current = client.newViewerId()
  const [snapshot, setSnapshot] = useState<TorrentSnapshot | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [storageFull, setStorageFull] = useState<StorageFull>(false)
  const [removed, setRemoved] = useState(false)

  useEffect(() => {
    if (!magnet) return
    const offUnavailable = client.onStorageUnavailable(() => setEngineError(intl.formatMessage({
      id: 'Ripple needs a normal (non-private) window to download this',
      defaultMessage: 'Ripple needs a normal (non-private) window to download this',
    })))
    const offWorkerError = client.onWorkerError(({ fatal }) => {
      if (fatal) {
        setEngineError(intl.formatMessage({
          id: 'The download engine stopped. Reload the page to try again.',
          defaultMessage: 'The download engine stopped. Reload the page to try again.',
        }))
      }
    })
    const offFull = client.onStorageFull(setStorageFull)
    // Ephemeral, so its bytes stay a cache the engine may reclaim. `hold` reads the file list and transfers nothing.
    // A link the engine cannot read is not sent: it tells every tab it refused one, and an open library shows that.
    if (readableMagnet(magnet)) client.addMagnet(magnet, { ephemeral: true, hold: true })
    const infoHash = magnetInfoHash(magnet)
    const viewer = viewerRef.current
    let holding = false
    // states without the torrent since it was last listed. One says nothing: a move between folders lets go of it briefly
    let missing = -Infinity
    const offReset = client.onEngineReset(() => {
      holding = false
      missing = -Infinity
      setRemoved(false)
      handleRef.current = null
      // its handle names another torrent in the next engine, whose bytes would be saved under this name
      setSnapshot(null)
      // the next engine says these again if they still hold
      setEngineError(null)
      setStorageFull(false)
    })
    const off = client.onState((snaps) => {
      // the engine may list the torrent under another magnet than this one
      const snap = snaps.find((s) => s.magnet === magnet)
        ?? (infoHash ? snaps.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash)) : undefined)
        ?? null
      if (snap) handleRef.current = snap.handle
      // Asks for no bytes and lifts no pause, but tells the storage budget the torrent is on screen. Without it, it can be
      // evicted 15 s after the add, and this hook adds each magnet only once.
      if (snap && !holding) {
        holding = true
        client.watch(viewer, snap.handle, 0, 0, undefined, true)
      }
      missing = snap ? 0 : missing + 1
      setRemoved(missing > 1)
      setSnapshot(snap)
    })
    return () => {
      off()
      offReset()
      offUnavailable()
      offWorkerError()
      offFull()
      client.unwatch(viewer)
      handleRef.current = null
    }
  }, [client, magnet])

  const handle = snapshot?.handle ?? handleRef.current
  const files = snapshot?.files?.files.length ?? 0

  // Clamped to the file list: for an index the torrent does not have, `setStreamWindow` plans nothing and marks nothing as
  // skipped, so the whole release downloads at full speed.
  const claim = useCallback((toRead: number[]) => {
    if (handle == null || files === 0) return
    const first = toRead[0] ?? -1
    // (viewer, handle, fileIndex, fromOffset, readLen, held, bulk, needs). Bulk, since an export has no clock: the piece
    // deadlines of a playback claim fetched 2325 MB of a 1446 MB torrent and wasted 879, against 1454 and 8 as bulk.
    client.watch(viewerRef.current, handle, first >= 0 && first < files ? first : 0, undefined, undefined, false, true, toRead)
  }, [client, handle, files])

  const release = useCallback(() => {
    if (handle == null) return
    client.watch(viewerRef.current, handle, 0, 0, undefined, true)
  }, [client, handle])

  return {
    client,
    snapshot,
    handle,
    viewer: viewerRef.current,
    claim,
    release,
    engineError,
    storageFull: stopsTorrent(storageFull, snapshot?.ephemeral),
    unreadable: !magnet || !readableMagnet(magnet),
    removed,
  }
}
