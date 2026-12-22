import { useEffect, useRef, useState } from 'react'

import { getTorrentClient } from './client'
import type { TorrentSnapshot } from './client'
import type { StorageFull } from './storage-budget'
import { intl } from '../i18n'
import { holdsFile } from './downloaded-ranges'
import { magnetInfoHash, readableMagnet, sameInfoHash } from './magnet'
import { makeReadWindowStore } from './read-window-store'
import { pickVideoFile } from './watch'
import { stopsTorrent } from './storage-budget'

export type PlayerTorrent = {
  snapshot: TorrentSnapshot | null
  engineError: string | null
  /** The browser's storage budget is exhausted for this torrent and the engine has nothing left it may reclaim. */
  storageFull: boolean
  /** The link names no torrent the engine can add, so none will ever be listed for it. */
  unreadable: boolean
  /** The engine listed the torrent and no longer does: somebody removed it, here in another tab or on another device. */
  removed: boolean
  /** The file being played: the one the link named, or else the video file once the layout is known. */
  fileIndex: number
  read: (offset: number, size: number) => Promise<ArrayBuffer>
  readQuiet: (offset: number, size: number) => Promise<ArrayBuffer>
  prioritizeFrom: (offset: number) => void
}

/**
 * How long a read waits for an engine that is being replaced to list the torrent again: a change of the VPN,
 * an update, another tab taking the engine over. Above the 8 s an engine gives its port reservation.
 */
export const ENGINE_CHANGE_MS = 30_000

const playedFile = (named: number | undefined, snapshot: TorrentSnapshot | null): number => {
  const files = snapshot?.files?.files
  // a number past the last file names none: the engine plans nothing for a claim on it, so it fetches every file
  return named !== undefined && (!files || named < files.length)
    ? named
    : pickVideoFile(files?.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
}

const matchesMagnet = (snap: TorrentSnapshot, magnet: string, infoHash: string | null) =>
  snap.magnet === magnet || (infoHash !== null && sameInfoHash(magnetInfoHash(snap.magnet), infoHash))

/** `named` is the file the link asks for; leave it undefined to play the torrent's video file. */
export const usePlayerTorrent = (magnet: string | undefined, named: number | undefined): PlayerTorrent => {
  const client = getTorrentClient()
  const handleRef = useRef<number | null>(null)
  // the handle again once the engine that runs now knows the torrent's files, which is when it can be read from
  const readableRef = useRef<number | null>(null)
  // counts the engines this player has been through, and who waits for the next one to be readable
  const engineRef = useRef(0)
  const waitingRef = useRef(new Set<(handle: number) => void>())
  // one id per open player: the engine merges every viewer's claim on the shared priority map
  const viewerRef = useRef<string>(undefined as unknown as string)
  if (!viewerRef.current) viewerRef.current = client.newViewerId()
  const [snapshot, setSnapshot] = useState<TorrentSnapshot | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [storageFull, setStorageFull] = useState<StorageFull>(false)
  const [removed, setRemoved] = useState(false)
  // counts the reads playback asked for, so only the last one is asked again
  const askedRef = useRef(0)
  // playback only; the thumbnailer seeks all over the file and would evict the windows the player needs
  const readWindows = useRef(makeReadWindowStore())
  // Every read of this torrent ends with the player: a read left behind kept its pieces urgent and went on
  // reporting stalls to a page that was gone, for up to 108 s.
  const readsRef = useRef<AbortController | null>(null)
  // match on the infoHash, never on the magnet string, and never on "the first one"
  const infoHash = magnet ? magnetInfoHash(magnet) : null

  useEffect(() => {
    if (!magnet) return
    // held windows belong to one file of one torrent; nothing about them survives a change of either
    readWindows.current.clear()
    const reads = new AbortController()
    readsRef.current = reads
    const offUnavailable = client.onStorageUnavailable(() => setEngineError(intl.formatMessage({
      id: 'Ripple needs a normal (non-private) window to play this',
      defaultMessage: 'Ripple needs a normal (non-private) window to play this',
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
    // Ephemeral: the page asked for this, not the person using it. That makes its bytes a cache the
    // engine may reclaim when the origin runs short, which is what keeps one embedding page playing
    // episode after episode from filling the browser's whole budget and stalling on a failed write.
    // Adding the same magnet by hand in the library promotes it out of the cache for good.
    // A link it cannot read is not sent: the engine tells every tab it refused one, and an open library shows that.
    if (readableMagnet(magnet)) client.addMagnet(magnet, { ephemeral: true })
    const viewer = viewerRef.current
    let claimed: number | null = null
    // A torrent's layout never changes, and an engine that has just started does not know it for a moment.
    // Shown with none, the player has no file to play and builds its whole pipeline again, mid film.
    let layout: TorrentSnapshot['files'] = null
    let opened = false
    // states without the torrent since it was last listed. One says nothing: a move between folders lets go of it for a moment
    let missing = -Infinity
    const offReset = client.onEngineReset(() => {
      claimed = null
      missing = -Infinity
      setRemoved(false)
      handleRef.current = null
      readableRef.current = null
      engineRef.current++
      readWindows.current.clear()
      // the next engine says these again when they still hold
      setEngineError(null)
      setStorageFull(false)
    })
    const off = client.onState((snaps) => {
      const listed = snaps.find((s) => s.magnet === magnet)
        ?? (infoHash ? snaps.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash)) : undefined)
        ?? null
      if (listed?.files) {
        layout = listed.files
        readableRef.current = listed.handle
        for (const resolve of waitingRef.current) resolve(listed.handle)
        waitingRef.current.clear()
      }
      const snap = listed && !listed.files && layout ? { ...listed, files: layout } : listed
      if (snap) handleRef.current = snap.handle
      // with no file named this claims file 0 until the layout lands, then moves to the video file
      const index = playedFile(named, snap)
      // opening a player asks for its film, so a download paused before its end goes on. Once: a later pause holds
      if (snap && !opened && (snap.files || !snap.status?.hasMetadata)) {
        opened = true
        if (snap.userPaused && !holdsFile(snap, index)) client.resume(snap.handle)
      }
      if (snap && index !== claimed) {
        claimed = index
        client.watch(viewer, snap.handle, index)
      }
      missing = snap ? 0 : missing + 1
      setRemoved(missing > 1)
      setSnapshot(snap)
    })
    return () => {
      reads.abort()
      off()
      offReset()
      offUnavailable()
      offWorkerError()
      offFull()
      client.unwatch(viewer)
      handleRef.current = null
      readableRef.current = null
    }
  }, [client, magnet, infoHash, named])

  const currentSnapshot = snapshot && magnet && matchesMagnet(snapshot, magnet, infoHash) ? snapshot : null
  const fileIndex = playedFile(named, currentSnapshot)

  /** The torrent's handle in the engine that runs now, waited for while that engine does not know its files yet. */
  const held = () => readableRef.current ?? new Promise<number>((resolve, reject) => {
    const listed = (handle: number) => { clearTimeout(timer); resolve(handle) }
    const timer = setTimeout(() => { waitingRef.current.delete(listed); reject(new Error('torrent not ready')) }, ENGINE_CHANGE_MS)
    waitingRef.current.add(listed)
  })

  /**
   * A read outlives a change of engine: one that finds no engine waits for the next to know the torrent's
   * files, and one the engine was replaced under is asked again of the next. A failed read is an error the
   * player shows over the picture and keeps in its list, and a person who switched the VPN did nothing wrong.
   * One whose pieces only came too slowly is asked again too, unless a seek has asked for others since: the
   * player asks for the start of a film once, and stays black when that fails.
   */
  const readAt = async (offset: number, size: number, prioritize: boolean): Promise<ArrayBuffer> => {
    // clamp to the file boundary or a read near EOF awaits pieces that never land
    const fileSize = currentSnapshot?.files?.files[fileIndex]?.size
    const clamped = fileSize != null ? Math.max(0, Math.min(size, fileSize - offset)) : size
    if (clamped === 0) return new ArrayBuffer(0)
    const asked = prioritize ? ++askedRef.current : 0
    for (;;) {
      const handle = await held()
      const engine = engineRef.current
      try {
        const u8 = await client.read(handle, fileIndex, offset, clamped, prioritize, viewerRef.current, readsRef.current?.signal, true)
        const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
          ? u8.buffer
          : u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
        return buf as ArrayBuffer
      } catch (error) {
        const late = asked === askedRef.current && /did not arrive/.test(String(error))
        if (engine === engineRef.current && !late) throw error
      }
    }
  }

  /**
   * Playback reads, served out of the window store whenever they can be.
   *
   * A hit still has to tell the engine where the reader is. Nothing else advances the stream window during
   * playback: prioritizeFrom fires only on an explicit seek, so before this the window was being carried
   * by the reads themselves, and caching them silently would have stopped the engine following the
   * playhead. The read length goes with it, so the move takes the same re-anchor test the read would have:
   * without it, a hit on a demuxer index probe at the file's tail would drag the deadlined band to the end
   * of the file and strand the header the player is about to need.
   */
  const read = async (offset: number, size: number) => {
    const hit = readWindows.current.get(offset, size)
    if (hit) {
      const handle = handleRef.current
      if (handle != null) {
        client.watch(viewerRef.current, handle, fileIndex, Math.max(0, Math.floor(offset)), size)
      }
      return hit
    }
    // Ask for exactly what was asked of us, never more. A read waits for its PIECES, and the deadlined
    // band is sized from one READ_SIZE, so inflating this would block the player on pieces nothing marked
    // urgent. The whole read is then kept, which is what the reads walking through it afterwards hit.
    const buffer = await readAt(offset, size, true)
    readWindows.current.put(offset, buffer)
    // never hand back the buffer the store is holding, even when it is exactly the size asked for: the
    // consumer is free to neuter what it receives, and an osra transfer() on this path would detach the
    // window in place and leave it reporting zero bytes for the rest of the session
    return buffer.slice(0, Math.min(size, buffer.byteLength))
  }

  const readQuiet = (offset: number, size: number) => readAt(offset, size, false)

  const prioritizeFrom = (offset: number) => {
    const handle = handleRef.current
    if (handle != null) client.watch(viewerRef.current, handle, fileIndex, Math.max(0, Math.floor(offset)))
  }

  return { snapshot: currentSnapshot, engineError, storageFull: stopsTorrent(storageFull, currentSnapshot?.ephemeral), unreadable: !magnet || !readableMagnet(magnet), removed, fileIndex, read, readQuiet, prioritizeFrom }
}
