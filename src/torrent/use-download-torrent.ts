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
  /** The id every read of this export travels under, so the engine plans the swarm around it. */
  viewer: string
  /**
   * Ask the engine for bytes, naming the files the export is about to read, in its order.
   *
   * Nothing is transferred until this is called. Reads carry the same viewer and re-anchor the
   * window themselves, so this only has to point the swarm at the right place; it exists so the
   * planning starts on the click rather than one sink handshake later.
   */
  claim: (toRead: number[]) => void
  /**
   * Stop asking for bytes, while staying on screen.
   *
   * The mirror of {@link claim}, and it has to exist because a claim REPLACES the held one: both
   * travel under this page's single viewer id, so the first Download turns the hold into a real
   * claim and nothing turns it back. Left alone, the engine keeps the last file at normal priority
   * with everything else skipped for as long as the page is open, so a download somebody CANCELLED
   * carries on into browser storage with nothing on screen to say so, and a cache torrent never
   * parks. Handing the claim back is also what makes the stored plan reach libtorrent: the engine
   * only writes it when nothing is claiming bytes.
   */
  release: () => void
  engineError: string | null
  storageFull: boolean
  /** The link names no torrent the engine can add, so none will ever be listed for it. */
  unreadable: boolean
  /** The engine listed the torrent and no longer does: somebody removed it, here in another tab or on another device. */
  removed: boolean
}

/**
 * The engine side of a download page.
 *
 * Deliberately NOT `usePlayerTorrent`: that hook owns a read-window cache and a thumbnail reader
 * built for a demuxer seeking around one file, and a download reads every byte once, in order, and
 * never twice. Caching those windows would hold a copy of the whole export in memory for nothing.
 *
 * What it does share is the viewer, and that part is not optional. A torrent added by a PAGE is
 * ephemeral, and `applyViewing` pauses an ephemeral torrent the moment it has no viewers, so until
 * `claim` is called the page sits at 0 B/s with a perfectly healthy engine underneath it. That is
 * the intended resting state: opening a link reads the torrent's file list off the network and then
 * stops, and nothing is transferred until a save starts: a press on Download, or the page's own start.
 *
 * The claim also decides the ORDER bytes arrive in: it puts the selected file at normal priority and
 * everything else at skip, which is what turns a rarest-first swarm into a stream that can be
 * written straight to disk. It is a BULK claim, so it gets no piece deadlines: those exist to beat a
 * playback clock and this has none, and paying for them cost 61% more traffic than the file.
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
    // Ephemeral for the same reason the player uses it: the page asked for this, not the person, so
    // its bytes stay a cache the engine may reclaim rather than something that fills the origin's
    // budget for good. Adding the same magnet by hand in the library promotes it out of the cache.
    // `hold` is what makes arriving here free: the engine reads the file list off the network and
    // then stops, so the page can offer a Download button instead of describing one already running.
    // A link it cannot read is not sent: the engine tells every tab it refused one, and an open library shows that.
    if (readableMagnet(magnet)) client.addMagnet(magnet, { ephemeral: true, hold: true })
    const infoHash = magnetInfoHash(magnet)
    const viewer = viewerRef.current
    let holding = false
    // states without the torrent since it was last listed. One says nothing: a move between folders lets go of it for a moment
    let missing = -Infinity
    const offReset = client.onEngineReset(() => {
      holding = false
      missing = -Infinity
      setRemoved(false)
      handleRef.current = null
      // its number names another torrent in the next engine, which would save that one's bytes under this name
      setSnapshot(null)
      // the next engine says these again when they still hold
      setEngineError(null)
      setStorageFull(false)
    })
    const off = client.onState((snaps) => {
      // match on the infoHash, never on the magnet string, and never on "the first one"
      const snap = snaps.find((s) => s.magnet === magnet)
        ?? (infoHash ? snaps.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash)) : undefined)
        ?? null
      if (snap) handleRef.current = snap.handle
      /**
       * A HELD claim, registered as soon as there is a handle and kept for as long as the page is.
       *
       * It asks for no bytes and lifts no pause, so the hold above is untouched. What it does is
       * tell the storage budget that somebody has this torrent on screen: without it the page's own
       * torrent becomes an eviction candidate fifteen seconds after the add, and an eviction
       * untracks the handle, which this hook cannot recover from because its add runs once per
       * magnet. The page would sit at "Loading torrent…" for good.
       */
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

  /**
   * Clamped against the real file list, because an unresolvable claim is worse than no claim at all:
   * `setStreamWindow` skips a file index the torrent does not have, finds nothing left to plan, and
   * returns false WITHOUT writing a priority map. Nothing is marked skip, so the torrent quietly
   * downloads the whole release at full speed while the page says none of the requested files are in
   * it, and the handle sits in `pendingViewing` being retried on every pump for the life of the
   * session.
   */
  const claim = useCallback((toRead: number[]) => {
    if (handle == null || files === 0) return
    const first = toRead[0] ?? -1
    // BULK, and this is the whole reason the flag exists. An export has no clock: it writes bytes to
    // disk as fast as they arrive and nothing is waiting on any particular one. Claiming it as
    // playback instead put a deadline on every piece of every 8 MiB read, which enlists libtorrent's
    // time-critical rescue to race peers for the same block and bin the loser. MEASURED on a 1446 MB
    // torrent: 2325 MB fetched and 879 MB wasted as a timed claim, 1454 MB and 8 MB as a bulk one.
    // (viewer, handle, fileIndex, fromOffset, readLen, held, bulk, needs). The trailing slots are easy to
    // miscount: putting `true` one place to the left registers a HELD claim instead of a bulk one,
    // which downloads correctly and silently keeps every deadline. The test pins the whole list.
    client.watch(viewerRef.current, handle, first >= 0 && first < files ? first : 0, undefined, undefined, false, true, toRead)
  }, [client, handle, files])

  /* The same registration the state subscription makes, which is what makes it a hold again. */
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
