import type { IntlShape } from 'react-intl'

import type { TorrentClient } from '../torrent/client'
import type { SaveLocation } from '../torrent/library'
import type { Torrent } from '../torrent/types'

import { get, keys, set } from 'idb-keyval'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useIntl } from 'react-intl'
import { useLocation } from 'react-router-dom'

import { runningTorrentClient } from '../torrent/client'
import { isNativeSavePath } from '../torrent/hybrid-storage'
import { copiedKey } from '../torrent/library'
import { moveTorrentFiles } from '../torrent/move-files'
import { currentLocation, intendedLocation, mirrorsToFolder, moveReadiness, readGlobalDefault } from '../torrent/save-location'
import { copyKey, FilesTaken, holdsChosen, syncTorrentToDirectory } from '../torrent/sync'
import { chosenFiles, finished, leavesFilesOut } from '../torrent/types'
import { keepFolders, useFolder } from '../torrent/use-folder'
import { useTorrents } from '../torrent/use-torrents'
import { useDriveWork } from './drive'

// A torrent found whole in the folder
const DONE = Number.POSITIVE_INFINITY
const SYNC_RETRY = 30_000
// Another file has one of its names: the person has to move that away, and each look compares every file
const TAKEN_RETRY = 5 * 60_000
// In a tab not running the engine, whose check is cheap: it stops at the first file not there
const CHECK_RETRY = 3_000

// Null when another tab holds the lock: a skip, neither a success nor a failure
const copyUnderLock = <T,>(infoHash: string, copy: () => Promise<T>): Promise<T | null> => {
  if (!navigator.locks) return copy()
  return navigator.locks.request(
    `ripple:folder-sync:${infoHash}`,
    { ifAvailable: true },
    (lock) => (lock ? copy() : Promise.resolve(null)),
  )
}

/** File indexes, with the folder they went to: another folder has none of them. */
type Copied = { folder: FileSystemDirectoryHandle, files: number[] }

/**
 * Skips the files copied before, so one the person renames there or takes out of the folder is not written again until
 * they choose it again. Gives how many it wrote.
 */
const copyOnce = async (client: TorrentClient, t: Torrent, infoHash: string, folder: FileSystemDirectoryHandle): Promise<number> => {
  const copied = await get<Copied>(copiedKey(infoHash))
  const before = new Set(copied && await folder.isSameEntry(copied.folder) ? copied.files : [])
  const files = chosenFiles(t).map((file) => file.index)
  const wantedFiles = files.filter((index) => !before.has(index))
  if (!wantedFiles.length && before.size === files.length) return 0
  // these landed, whether or not there is room here to remember it
  const remember = (landed: number[]) => set(copiedKey(infoHash), { folder, files: landed } satisfies Copied).catch(() => {})
  const written = wantedFiles.length ? await syncTorrentToDirectory(client, { ...t, wantedFiles }, folder).catch(async (error: unknown) => {
    if (error instanceof FilesTaken) await remember(files.filter((index) => !error.files.some((file) => file.index === index)))
    throw error
  }) : 0
  await remember(files)
  return written
}

/** A `copiedKey` for each torrent auto-save copied before. Read once: nothing is copied until the folder is allowed. */
export const useStoredKeys = (asks: boolean): ReadonlySet<IDBValidKey> | null => {
  const [stored, setStored] = useState<ReadonlySet<IDBValidKey> | null>(null)
  useEffect(() => { if (asks) void keys().then((all) => setStored(new Set(all)), () => {}) }, [asks])
  return asks ? stored : null
}

let saved: ReadonlySet<string> = new Set()
const savedHeard = new Set<() => void>()
const setSaved = (next: (prev: ReadonlySet<string>) => ReadonlySet<string>) => {
  saved = next(saved)
  for (const heard of savedHeard) heard()
}

/** The torrents that landed in the person's folder, by `copyKey`, so a file chosen since is not counted as there. */
export const useSavedToFolder = (): ReadonlySet<string> => useSyncExternalStore(
  (heard) => {
    savedHeard.add(heard)
    return () => { savedHeard.delete(heard) }
  },
  () => saved,
)

const listeners = new Set<(text: string) => void>()

export const onFolderNews = (listener: (text: string) => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const tell = (text: string) => { for (const listener of listeners) listener(text) }

export const movedNews = (intl: IntlShape, name: string, to: SaveLocation, folder: string): string => (to === 'folder'
  ? intl.formatMessage({ id: '{name} moved to {folder}', defaultMessage: '{name} moved to {folder}' }, { name, folder })
  : intl.formatMessage({ id: '{name} moved into browser storage', defaultMessage: '{name} moved into browser storage' }, { name }))

export const FolderTasks = () => {
  const intl = useIntl()
  const { torrents, list, client } = useTorrents()
  useDriveWork(client, torrents)
  const { folder, permitted, folders, waiting } = useFolder()

  /*
   * A File System Access grant belongs to a realm, and the engine runs in whichever tab won the election, so every tab
   * offers the folders it holds and the newest offer wins. Fewer are offered too, or the engine would read through a
   * handle that lost its permission, and each new engine is offered them again.
   */
  useEffect(() => {
    // not known yet: an offer of none would have the engine give up on the films in them
    if (!folders) return
    const offer = () => client.setFolders(folders, waiting)
    offer()
    return client.onEngineReset(offer)
  }, [client, folders, waiting])

  // the folders kept for the films in them go with the last of those
  const inFolders = list.filter((e) => isNativeSavePath(e.savePath)).map((e) => `${e.infoHash} ${e.started}`).join()
  useEffect(() => { void keepFolders() }, [inFolders])

  // A move that worked keeps its mark until its row reports the new place: until then the row still reads the old one, and
  // a second move would read files the engine already dropped
  const movingRef = useRef(new Map<string, SaveLocation>())
  // When a failed move may be tried again, by info hash
  const moveAtRef = useRef(new Map<string, number>())

  // The file last reported as taken, by info hash, so it is said once
  const takenRef = useRef(new Map<string, string>())
  /** Says `text`, or which file is taken, and gives when to try again. */
  const failed = useCallback((infoHash: string, error: unknown, text: string): number => {
    if (!(error instanceof FilesTaken)) { tell(text); return Date.now() + SYNC_RETRY }
    const { name } = error.files[0]
    if (takenRef.current.get(infoHash) !== name) {
      takenRef.current.set(infoHash, name)
      tell(intl.formatMessage(
        { id: 'Another {file} is already in {folder}', defaultMessage: 'Another {file} is already in {folder}' },
        { file: name.split('/').at(-1), folder: folder?.name ?? '' },
      ))
    }
    return Date.now() + TAKEN_RETRY
  }, [intl, folder])

  const runMove = async (t: Torrent, to: SaveLocation) => {
    const infoHash = t.infoHash
    if (!folders || !infoHash || movingRef.current.has(infoHash)) return
    if (Date.now() < (moveAtRef.current.get(infoHash) ?? 0)) return
    movingRef.current.set(infoHash, to)
    try {
      await moveTorrentFiles({ client, torrent: t, folders, to })
      tell(movedNews(intl, t.name, to, folder?.name ?? ''))
    } catch (error) {
      movingRef.current.delete(infoHash)
      // browser storage had no room, and each new try would write it all there again, so it stays in the folder
      if (to === 'browser') client.setLocation(infoHash, 'folder')
      // nothing was deleted: the copy runs first, and the engine is only told once it lands
      moveAtRef.current.set(infoHash, failed(infoHash, error, intl.formatMessage({ id: 'Moving {name} failed', defaultMessage: 'Moving {name} failed' }, { name: t.name })))
    }
  }

  // Without dependencies, so it looks again on each state tick, twice a second. Only in the tab running the engine: another
  // tab's move would read files this one's had just dropped.
  useEffect(() => {
    if (!client.owns()) return
    // read on each tick, so a default chosen on another page or in another tab counts on the next
    let defaultLocation: SaveLocation = 'browser'
    try { defaultLocation = readGlobalDefault((k) => localStorage.getItem(k)) } catch {}
    for (const t of torrents) {
      if (t.state === 'missing') continue
      const intended = intendedLocation(t, defaultLocation)
      const current = currentLocation(t.stats?.savePath)
      if (t.infoHash && movingRef.current.get(t.infoHash) === current) movingRef.current.delete(t.infoHash)
      const readiness = moveReadiness({
        current,
        intended,
        complete: t.progress >= 1 && holdsChosen(t),
        // on its way out, its files may be in any of the folders, so each one has to be allowed first
        folderReady: current === 'folder' ? !waiting : !!folder && permitted,
        leavesFilesOut: leavesFilesOut(t),
      })
      if (readiness.move) void runMove(t, readiness.to)
    }
  })

  // When to look again, by copyKey: the effect below runs twice a second, and a bare retry would hammer the disk
  const syncAtRef = useRef(new Map<string, number>())
  // Apart from the wait above: a copy can outlast it, and its file keeps the old size until close(), so comparing sizes
  // would not stop a second pass over the same files
  const syncingRef = useRef(new Set<string>())
  const folderGenerationRef = useRef(0)
  useEffect(() => {
    folderGenerationRef.current++
    syncAtRef.current.clear()
    moveAtRef.current.clear()
    takenRef.current.clear()
    setSaved(() => new Set())
  }, [folder, permitted])
  // Session handles name other torrents once the engine moves to another tab
  useEffect(() => client.onEngineReset(() => {
    syncAtRef.current.clear()
    syncingRef.current.clear()
    // a move the old engine never reported done is decided again from the new one's rows
    movingRef.current.clear()
    setSaved(() => new Set())
  }), [client])
  useEffect(() => {
    if (!folder || !permitted) return
    // another tab only checks what was copied, for its options
    const copies = client.owns()
    const now = Date.now()
    for (const t of torrents) {
      const { infoHash } = t
      if (!infoHash || !finished(t) || !holdsChosen(t)) continue
      // a created torrent's bytes are the person's own files, which a mirror would only duplicate
      if (!mirrorsToFolder(t, currentLocation(t.stats?.savePath))) continue
      // a move copies the files itself, then drops the ones this copy would still be reading, so the copy also waits out a
      // failed move's wait
      if (movingRef.current.has(infoHash) || now < (moveAtRef.current.get(infoHash) ?? 0)) continue
      if (!t.files?.length || syncingRef.current.has(t.id)) continue
      const key = copyKey(t)
      const attempt = syncAtRef.current.get(key)
      if (attempt !== undefined && (attempt === DONE || now < attempt)) continue
      syncingRef.current.add(t.id)
      const generation = folderGenerationRef.current
      copyUnderLock(infoHash, async () => {
        const written = copies ? await copyOnce(client, t, infoHash, folder) : 0
        const there = await syncTorrentToDirectory(client, t, folder, false).then(() => true, () => false)
        return { written, there }
      })
        .then((done) => {
          if (generation !== folderGenerationRef.current || !done) return
          syncAtRef.current.set(key, done.there ? DONE : Date.now() + (copies ? SYNC_RETRY : CHECK_RETRY))
          if (done.there) setSaved((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
          if (done.written) tell(intl.formatMessage({ id: '{name} saved to {folder}', defaultMessage: '{name} saved to {folder}' }, { name: t.name, folder: folder.name }))
        })
        .catch((error: unknown) => {
          if (generation !== folderGenerationRef.current) return
          syncAtRef.current.set(key, failed(infoHash, error, intl.formatMessage({ id: 'Saving {name} to {folder} failed, retrying', defaultMessage: 'Saving {name} to {folder} failed, retrying' }, { name: t.name, folder: folder.name })))
        })
        .finally(() => syncingRef.current.delete(t.id))
    }
  }, [torrents, folder, permitted, client, intl, failed])

  return null
}

/**
 * Mounted around every page, since the engine goes on finishing torrents whichever page its tab shows. It never makes the
 * client, so it is rendered after the page, which makes it as it renders.
 */
export const FolderWork = () => {
  // renders again on each page, which may be the first to make the client
  useLocation()
  return runningTorrentClient() && <FolderTasks/>
}
