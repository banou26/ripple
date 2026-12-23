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
  /** The storage budget is used up for this torrent, with nothing left that the engine may reclaim. */
  storageFull: boolean
  /** The engine cannot add this link, so no torrent will ever be listed for it. */
  unreadable: boolean
  /** The engine listed the torrent and no longer does. */
  removed: boolean
  /** The file the link named, or else the video file once the file list is known. */
  fileIndex: number
  read: (offset: number, size: number) => Promise<ArrayBuffer>
  readQuiet: (offset: number, size: number) => Promise<ArrayBuffer>
  prioritizeFrom: (offset: number) => void
}

/** How long a read waits for the next engine to list the torrent. Above the 8 s an engine gives its port reservation. */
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

/** `named` is the file the link asks for, undefined for the torrent's video file. */
export const usePlayerTorrent = (magnet: string | undefined, named: number | undefined): PlayerTorrent => {
  const client = getTorrentClient()
  const handleRef = useRef<number | null>(null)
  // set once the running engine knows the torrent's files, which is when it can be read from
  const readableRef = useRef<number | null>(null)
  // counts the engines this player has been through
  const engineRef = useRef(0)
  const waitingRef = useRef(new Set<(handle: number) => void>())
  const viewerRef = useRef<string>(undefined as unknown as string)
  if (!viewerRef.current) viewerRef.current = client.newViewerId()
  const [snapshot, setSnapshot] = useState<TorrentSnapshot | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [storageFull, setStorageFull] = useState<StorageFull>(false)
  const [removed, setRemoved] = useState(false)
  // counts the reads playback asked for, so only the last one is asked again
  const askedRef = useRef(0)
  // playback only: the thumbnailer seeks all over the file and would evict the windows the player needs
  const readWindows = useRef(makeReadWindowStore())
  // ends every read with the player: one left behind kept its pieces urgent for up to 108 s
  const readsRef = useRef<AbortController | null>(null)
  // the engine may list the torrent under another magnet than this one
  const infoHash = magnet ? magnetInfoHash(magnet) : null

  useEffect(() => {
    if (!magnet) return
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
    // Ephemeral, so its bytes are a cache the engine may reclaim, and a page that plays one episode after another does
    // not fill the browser's storage. A link the engine cannot read is not sent: it tells every tab it refused one.
    if (readableMagnet(magnet)) client.addMagnet(magnet, { ephemeral: true })
    const viewer = viewerRef.current
    let claimed: number | null = null
    // A new engine does not know the files for a moment. Shown with none, the player would build its whole pipeline again
    // in the middle of a film.
    let layout: TorrentSnapshot['files'] = null
    let opened = false
    // states without the torrent since it was last listed. One says nothing: a move between folders lets go of it briefly
    let missing = -Infinity
    const offReset = client.onEngineReset(() => {
      claimed = null
      missing = -Infinity
      setRemoved(false)
      handleRef.current = null
      readableRef.current = null
      engineRef.current++
      readWindows.current.clear()
      // the next engine says these again if they still hold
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
      // with no file named this claims file 0 until the file list lands, then moves to the video file
      const index = playedFile(named, snap)
      // opening a player resumes a download paused before its end. Once: a later pause holds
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

  const held = () => readableRef.current ?? new Promise<number>((resolve, reject) => {
    const listed = (handle: number) => { clearTimeout(timer); resolve(handle) }
    const timer = setTimeout(() => { waitingRef.current.delete(listed); reject(new Error('torrent not ready')) }, ENGINE_CHANGE_MS)
    waitingRef.current.add(listed)
  })

  /**
   * Outlives a change of engine: the read waits for the next one, or is asked again of it. One whose pieces came too
   * slowly is asked again too, unless playback has asked for others since: the player asks for a film's start once, and
   * stays black when that fails.
   */
  const readAt = async (offset: number, size: number, prioritize: boolean): Promise<ArrayBuffer> => {
    // clamp to the file's end, or a read near it waits for pieces that never land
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

  // A hit still tells the engine where the reader is, since nothing else moves the stream window during playback. With the
  // read's length, so that a probe of the index at the file's end does not drag the window there.
  const read = async (offset: number, size: number) => {
    const hit = readWindows.current.get(offset, size)
    if (hit) {
      const handle = handleRef.current
      if (handle != null) {
        client.watch(viewerRef.current, handle, fileIndex, Math.max(0, Math.floor(offset)), size)
      }
      return hit
    }
    // Exactly what was asked: a read waits for its pieces, and only one READ_SIZE of them is marked urgent.
    const buffer = await readAt(offset, size, true)
    readWindows.current.put(offset, buffer)
    // always a copy: the consumer may transfer what it gets, which would detach the window the store holds
    return buffer.slice(0, Math.min(size, buffer.byteLength))
  }

  const readQuiet = (offset: number, size: number) => readAt(offset, size, false)

  const prioritizeFrom = (offset: number) => {
    const handle = handleRef.current
    if (handle != null) client.watch(viewerRef.current, handle, fileIndex, Math.max(0, Math.floor(offset)))
  }

  return { snapshot: currentSnapshot, engineError, storageFull: stopsTorrent(storageFull, currentSnapshot?.ephemeral), unreadable: !magnet || !readableMagnet(magnet), removed, fileIndex, read, readQuiet, prioritizeFrom }
}
