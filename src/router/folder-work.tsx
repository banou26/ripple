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

// A torrent found whole in the folder is parked on DONE, and one not there, or whose copy or move failed, waits SYNC_RETRY
const DONE = Number.POSITIVE_INFINITY
const SYNC_RETRY = 30_000
// One that found another file under a name waits for the person to move that away, and each look compares every file
const TAKEN_RETRY = 5 * 60_000
// A tab not running the engine only checks the copy, which stops at the first file not there, so it looks again sooner
const CHECK_RETRY = 3_000

// Resolves to null when another tab already holds it, which is a skip rather than a success or a failure
const copyUnderLock = <T,>(infoHash: string, copy: () => Promise<T>): Promise<T | null> => {
  if (!navigator.locks) return copy()
  return navigator.locks.request(
    `ripple:folder-sync:${infoHash}`,
    { ifAvailable: true },
    (lock) => (lock ? copy() : Promise.resolve(null)),
  )
}

/** The files auto-save copied of a torrent, by index, and the folder they went to: another folder has none of them. */
type Copied = { folder: FileSystemDirectoryHandle, files: number[] }

/**
 * Copies to the folder the chosen files not copied there before, so one the person renames there or takes out of it is
 * not written again until they choose it again. Gives how many it wrote.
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

/**
 * The browser's stored keys, a `copiedKey` for each torrent auto-save copied before, while Chrome asks about the folder
 * again. Nothing is copied until it is allowed, so they are read once.
 */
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

/**
 * Which torrents have actually landed in the person's folder, by `copyKey`, so a file chosen since is not counted as
 * there. It decides whether a torrent in browser storage offers "Remove from the library", since keeping the files is
 * only a real choice once the files are somewhere the person can open.
 */
export const useSavedToFolder = (): ReadonlySet<string> => useSyncExternalStore(
  (heard) => {
    savedHeard.add(heard)
    return () => { savedHeard.delete(heard) }
  },
  () => saved,
)

const listeners = new Set<(text: string) => void>()

/** What a move or a copy into the folder says when it lands or fails, for the page that shows it; with none, unsaid. */
export const onFolderNews = (listener: (text: string) => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const tell = (text: string) => { for (const listener of listeners) listener(text) }

/** What a move says once it landed. */
export const movedNews = (intl: IntlShape, name: string, to: SaveLocation, folder: string): string => (to === 'folder'
  ? intl.formatMessage({ id: '{name} moved to {folder}', defaultMessage: '{name} moved to {folder}' }, { name, folder })
  : intl.formatMessage({ id: '{name} moved into browser storage', defaultMessage: '{name} moved into browser storage' }, { name }))

const Work = () => {
  const intl = useIntl()
  const { torrents, list, client } = useTorrents()
  const { folder, permitted, folders, waiting } = useFolder()

  /**
   * Hand the engine the folders, from whichever tab actually holds the grants.
   *
   * A File System Access grant belongs to a realm, and the engine runs in whichever tab won the
   * election, which is not necessarily this one. Every tab offers what it has and the newest offer
   * wins, so a grant given anywhere reaches the engine. Offering fewer when a grant goes is just as
   * important: a stale handle would have the engine reading against permission it no longer has.
   * An engine started by a handover or a restart has none of it, so each new one is offered it again.
   */
  useEffect(() => {
    // before the browser has said, an offer of none would have the engine give up on the films in them
    if (!folders) return
    const offer = () => client.setFolders(folders, waiting)
    offer()
    return client.onEngineReset(offer)
  }, [client, folders, waiting])

  // the folders kept for the films in them go with the last of those, and each one that starts or goes changes what to ask for
  const inFolders = list.filter((e) => isNativeSavePath(e.savePath)).map((e) => `${e.infoHash} ${e.started}`).join()
  useEffect(() => { void keepFolders() }, [inFolders])

  /**
   * Moves in flight, by info hash, with where each goes, so the effect below cannot start the same one twice.
   * A move that worked keeps its mark until its row reports the new place: until then the row still reads the old one,
   * and a second move would read files the engine already dropped.
   */
  const movingRef = useRef(new Map<string, SaveLocation>())
  // When a failed move may be tried again, by info hash: like a failed copy, it waits rather than run on the next tick
  const moveAtRef = useRef(new Map<string, number>())

  // The file each torrent was last said to find another one of in the folder, by info hash, so it is said once
  const takenRef = useRef(new Map<string, string>())
  /** Says why a copy or a move into the folder failed, `text` unless it has another file of the name, and gives when to try again. */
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
      // browser storage had no room for it, and each new try would write it all there again: it stays in the folder
      if (to === 'browser') client.setLocation(infoHash, 'folder')
      // nothing was deleted: the copy runs first and the engine is only told once it lands
      moveAtRef.current.set(infoHash, failed(infoHash, error, intl.formatMessage({ id: 'Moving {name} failed', defaultMessage: 'Moving {name} failed' }, { name: t.name })))
    }
  }

  /**
   * Carry out the moves that became possible: a torrent finished, the folder came back, or a place was chosen for one.
   *
   * Runs off the same state tick as the mirror below, so it re-checks twice a second, and every move
   * it starts is guarded by `movingRef` so a tick during a copy cannot start a second one. Only in the tab running the
   * engine: another tab's move would read files this one's had just dropped.
   */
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

  // The backoff is what makes retrying safe: this effect re-runs twice a second from the state tick, so a bare retry would hammer the disk
  const syncAtRef = useRef(new Map<string, number>())
  // In-flight copies are tracked apart from the backoff: a copy can run longer than the retry window while this effect re-runs twice a second, and a swap-file
  // writable leaves the destination at its old size until close(), so the size-based idempotence check cannot catch a second pass over the same files
  const syncingRef = useRef(new Set<string>())
  const folderGenerationRef = useRef(0)
  useEffect(() => {
    folderGenerationRef.current++
    syncAtRef.current.clear()
    moveAtRef.current.clear()
    takenRef.current.clear()
    // a different folder, or a revoked grant, means nothing is known to be mirrored any more
    setSaved(() => new Set())
  }, [folder, permitted])
  // Both maps are keyed by the session handle, which names a different torrent after the engine moves to another tab
  useEffect(() => client.onEngineReset(() => {
    syncAtRef.current.clear()
    syncingRef.current.clear()
    // a move the old engine never reported done is decided again from the new one's rows
    movingRef.current.clear()
    // ids are session handles, so after a reset they name different torrents entirely
    setSaved(() => new Set())
  }), [client])
  useEffect(() => {
    if (!folder || !permitted) return
    // only the tab running the engine copies, beside its moves; another tab checks what it copied, for its options
    const copies = client.owns()
    const now = Date.now()
    for (const t of torrents) {
      const { infoHash } = t
      if (!infoHash || !finished(t) || !holdsChosen(t)) continue
      /*
       * A created torrent is never mirrored.
       *
       * Its bytes ARE the user's own files, already sitting where they chose. Copying them into the
       * auto-save folder would duplicate an entire folder on their disk to produce a second copy of
       * something they already had, and the copy would then be the one Ripple offered to remove.
       * `moveReadiness` refuses the other half of this, the move into OPFS; this is the mirror.
       *
       * `created` as well as `saveTo`, since the copy path: a torrent made from a pick that could
       * not be re-opened lives in BROWSER storage, so it reaches here as an ordinary finished
       * download while its bytes are still a copy of files the person already has. Testing `saveTo`
       * alone stopped being enough the moment that existed, and the cost of missing it is the whole
       * pick written to their disk a third time.
       */
      if (!mirrorsToFolder(t, currentLocation(t.stats?.savePath))) continue
      // a move copies the files itself, and drops the ones a copy beside it would still be reading, so the copy also
      // waits out a failed move's wait: it would still be writing when the move tries again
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
 * The folder's moves and copies, mounted around every page: the engine goes on finishing torrents whichever page its
 * tab shows. Only the tab running the engine moves and copies; another tab checks the copies read-only, for its
 * options. It waits for a page to make the client, and never makes one, so it is rendered after the page, which makes
 * the client as it renders.
 */
export const FolderWork = () => {
  // rendered again on each page, since the page shown may be the first to make the client
  useLocation()
  return runningTorrentClient() && <Work/>
}
