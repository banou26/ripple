import type { TorrentClient, TorrentSnapshot } from './client'
import type { Persisted } from './library'
import type { Film, Places } from './moved-files'
import type { TorrentFile } from './types'

import { useEffect, useState } from 'react'
import { showDirectoryPicker, showOpenFilePicker } from '@banou/ponyfill'
import { del, get, set } from 'idb-keyval'

import { isFramed } from '../utils/framed'
import { pageWork, pageWorkRunning } from '../utils/page-work'
import { getTorrentClient } from './client'
import { isNativeSavePath } from './hybrid-storage'
import { LIST_KEY, placesKey } from './library'
import { locate } from './moved-files'
import { keepSyncedTorrentFile } from './torrent-file-sync'

const KEY = 'ripple:folder'
/** The other folders films may be in, each once: {@link keepFolders}. */
const FOLDERS = 'ripple:folders'
// a folder chosen, allowed or dropped in one tab is every tab's, and the tab running the engine is the one that moves
const CHANGED = 'ripple:folder-changed'

const announce = () => {
  const channel = new BroadcastChannel(CHANGED)
  channel.postMessage(null)
  channel.close()
}

type PermissionCapableHandle = (FileSystemDirectoryHandle | FileSystemFileHandle) & {
  queryPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
  requestPermission?: (descriptor: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
}

/**
 * Whether this browser can grant WRITE access to a folder somebody chooses, which is a real question
 * with no platform name and the one place a window probe still belongs.
 *
 * `use-create-torrent.ts` no longer has one: `@banou/ponyfill` gives every engine the pickers, so
 * whether a PICK can be re-opened is asked of the handle it produced rather than of the window. That
 * does not carry over here, because this folder is written to. An `<input type="file">` hands over
 * copies of bytes with no route back to where they came from, so the ponyfill refuses
 * `mode: 'readwrite'` where it has no native picker, and refusing at the ask is right. What it
 * cannot do is answer the question BEFORE the ask, and a button that only reveals itself to be
 * impossible once pressed is worse than one that was never offered.
 *
 * Which is also why the frame test is here rather than at the ask: `showDirectoryPicker` EXISTS in a
 * framed tenant and is refused when called, whatever the frame's sandbox tokens, so the presence
 * probe alone would offer a control that cannot work on https://fkn.app/app/. The file input stays.
 */
export const folderPickerSupported = (): boolean =>
  typeof window !== 'undefined' && 'showDirectoryPicker' in window && !isFramed()

/** Undefined for a picker the person closed. */
const closed = (error: unknown): undefined => {
  if ((error as Error)?.name !== 'AbortError') throw error
}

const pickDirectory = async (): Promise<FileSystemDirectoryHandle | undefined> => {
  if (!folderPickerSupported()) return undefined
  return showDirectoryPicker({ id: 'ripple-downloads', mode: 'readwrite' }).catch(closed)
}

/** Whether the browser lets this page do so right now, asked without a prompt. */
const allowed = async (handle: PermissionCapableHandle, mode: 'read' | 'readwrite'): Promise<boolean> =>
  (await handle.queryPermission?.({ mode }).catch(() => 'denied') ?? 'granted') === 'granted'

/** The chosen folder's name and whether write access is granted right now, without prompting; null when none is chosen. */
export const storedFolder = async (): Promise<{ name: string, allowed: boolean } | null> => {
  const handle = await get<FileSystemDirectoryHandle>(KEY).catch(() => undefined)
  return handle ? { name: handle.name, allowed: await allowed(handle, 'readwrite') } : null
}

const isAmong = async (folder: FileSystemDirectoryHandle, folders: (FileSystemDirectoryHandle | undefined)[]): Promise<boolean> => {
  for (const each of folders) if (await each?.isSameEntry(folder)) return true
  return false
}

/**
 * Keeps the folders films are in besides the one new films go to, with `add` and without `drop`, and none once the
 * library has no film in a folder. Every tab then reads again what it may do. Says whether `add` is new among them.
 */
export const keepFolders = async (
  { add, drop }: { add?: FileSystemDirectoryHandle, drop?: FileSystemDirectoryHandle } = {},
): Promise<boolean> => {
  const [current, kept = [], list = []] = await Promise.all([
    get<FileSystemDirectoryHandle>(KEY), get<FileSystemDirectoryHandle[]>(FOLDERS), get<Persisted[]>(LIST_KEY),
  ])
  const next: FileSystemDirectoryHandle[] = []
  // the library says a film is in a folder only once its move there is over
  if (list.some((e) => isNativeSavePath(e.savePath)) || await pageWorkRunning()) {
    for (const folder of [...kept, add]) {
      if (folder && !(await isAmong(folder, [current, drop, ...next]))) next.push(folder)
    }
  }
  // nothing to change is nothing written, as another tab may be adding one
  if (add || next.length !== kept.length) await (next.length ? set(FOLDERS, next) : del(FOLDERS))
  announce()
  return !!add && next.includes(add)
}

type Access = {
  folder: FileSystemDirectoryHandle | null
  permitted: boolean
  /** Every folder films may be in that this page may read, the one above first. Null until it has asked. */
  folders: FileSystemDirectoryHandle[] | null
  /** Whether the browser has yet to allow one of them, or a film's file found outside them, again. */
  waiting: boolean
  /** Those it has yet to allow, folders first, as the files found in one are allowed with it. */
  asks: PermissionCapableHandle[]
}

const sameFolders = async (now: FileSystemDirectoryHandle[], before: FileSystemDirectoryHandle[]): Promise<boolean> =>
  now.length === before.length && !(await Promise.all(now.map((folder, at) => isAmong(folder, [before[at]])))).includes(false)

/**
 * What this page may do now, in the objects it had `before` where the folders are the same: each read of a stored handle
 * is a new one, and the engine goes through every folder again each time it is offered them.
 */
const readAccess = async (before?: Access) => {
  const known = before?.folder
  const [stored = null, others = [], list = []] = await Promise.all([
    get<FileSystemDirectoryHandle>(KEY), get<FileSystemDirectoryHandle[]>(FOLDERS), get<Persisted[]>(LIST_KEY),
  ])
  const folder = known && stored && await known.isSameEntry(stored) ? known : stored
  const folders = folder ? [folder, ...others] : others
  const places = await Promise.all(list
    .filter((e) => isNativeSavePath(e.savePath) && e.started !== false)
    .map((e) => get<Places>(placesKey(e.infoHash))))
  const handles = [...folders, ...places.flatMap((found) => Object.values(found ?? {}))]
  const readable = await Promise.all(handles.map((handle) => allowed(handle, 'read')))
  const permitted = !!folder && await allowed(folder, 'readwrite')
  const offered = folders.filter((_, at) => readable[at])
  return {
    folder,
    permitted,
    folders: before?.folders && await sameFolders(offered, before.folders) ? before.folders : offered,
    waiting: readable.includes(false),
    asks: handles.filter((handle, at) => (handle === folder ? !permitted : !readable[at])),
  }
}

/**
 * Has the person point at the files of a torrent that was in a folder, the one file or a folder they are all in, and the
 * engine share it from there. False when they do not fit, and then nothing of the pick is kept. Undefined when the
 * person closed the picker, which opens before the first await and so keeps the click's activation.
 */
export const findFiles = (
  { client, infoHash, files, startIn }: { client: TorrentClient, infoHash: string, files: TorrentFile[], startIn: FileSystemDirectoryHandle | null },
): Promise<boolean | undefined> => pageWork(async () => {
  const engineFinds = async () => {
    // the engine reads which files to look for in the .torrent
    await keepSyncedTorrentFile(infoHash)
    const { folders, waiting } = await readAccess()
    client.setFolders(folders, waiting)
    return client.findFiles(infoHash).catch(() => false)
  }
  const [file] = files
  if (file && files.length === 1) {
    const [picked] = await showOpenFilePicker({ startIn: startIn ?? undefined }).catch(closed) ?? []
    if (!picked) return undefined
    if ((await picked.getFile()).size !== file.size) return false
    await set(placesKey(infoHash), { [file.index]: picked } satisfies Places)
    if (await engineFinds()) return true
    await del(placesKey(infoHash))
  } else {
    const picked = await showDirectoryPicker({ mode: 'read', startIn: startIn ?? undefined }).catch(closed)
    if (!picked) return undefined
    const added = await keepFolders({ add: picked })
    if (await engineFinds()) return true
    if (added) await keepFolders({ drop: picked })
  }
  return false
})

/** Has films saved to this folder from now on, or with none ends it. Those in the folder before stay there. */
const choose = async (folder?: FileSystemDirectoryHandle) => {
  const before = await get<FileSystemDirectoryHandle>(KEY)
  await (folder ? set(KEY, folder) : del(KEY))
  await keepFolders({ add: before })
}

export type UseFolder = Access & {
  supported: boolean
  /**
   * True when a folder was actually chosen, false when the picker was dismissed.
   *
   * The storage warning needs the difference: it turns one press into "choose a folder AND move
   * finished downloads into it", and setting the second half after a cancelled pick would change a
   * setting the person never agreed to and surprise them later.
   */
  pick: () => Promise<boolean>
  /** Asks the person for one of `asks`, the folder when none is named. */
  allow: (handle?: PermissionCapableHandle) => Promise<void>
  clear: () => Promise<void>
}

// restored handles come back without an active permission grant, so `allow` re-requests it from a user gesture
export const useFolder = (): UseFolder => {
  const [access, setAccess] = useState<Access>({ folder: null, permitted: false, folders: null, waiting: true, asks: [] })
  const { folder } = access

  useEffect(() => {
    let last: Access | undefined
    let reading = Promise.resolve()
    // one after the other, so what is shown is what was read last
    const read = () => {
      reading = reading.then(async () => { setAccess(last = await readAccess(last)) }).catch(() => {})
    }
    read()
    const changed = new BroadcastChannel(CHANGED)
    changed.onmessage = read
    return () => changed.close()
  }, [])

  return {
    ...access,
    supported: folderPickerSupported(),
    pick: async () => {
      const picked = await pickDirectory()
      if (picked) await choose(picked)
      return !!picked
    },
    allow: async (handle = folder ?? undefined) => {
      await handle?.requestPermission?.({ mode: handle === folder ? 'readwrite' : 'read' })
      // Chrome may have allowed others with it
      announce()
    },
    clear: () => choose(),
  }
}

/**
 * Whether these files of a torrent can be read by now, and what the person has to allow for it. Files in browser storage
 * can. Those in a folder can once they were found in what the browser allows, whatever else it has yet to allow, or once
 * it allows everything and the engine is left to say where they are.
 */
export const useReachable = (
  snapshot: TorrentSnapshot | null,
  files: Film['files'],
): { reachable: boolean, ask?: { name: string, allow: () => void } } => {
  const { folders, waiting, asks, allow } = useFolder()
  const [looked, setLooked] = useState<{ folders: FileSystemDirectoryHandle[], found: boolean }>()
  const savePath = snapshot?.status?.savePath
  const infoHash = isNativeSavePath(savePath) ? savePath?.split('/').at(-1) : undefined
  // as one string, since each report of the engine brings new objects
  const wanted = JSON.stringify(files.map(({ index, path, size }) => ({ index, path, size })))
  useEffect(() => {
    if (!infoHash || !folders) return
    let left = false
    const look = async () => {
      const places = await get<Places>(placesKey(infoHash))
      const film = JSON.parse(wanted) as Film['files']
      return (await Promise.all(film.map((file) => locate(folders, file, places?.[file.index])))).every(Boolean)
    }
    void look().catch(() => false).then((found) => {
      if (left) return
      // the page reads next, and nothing else says that the engine has heard of a folder just allowed
      getTorrentClient().setFolders(folders, waiting)
      setLooked({ folders, found })
    })
    return () => { left = true }
  }, [infoHash, folders, waiting, wanted])
  if (!infoHash) return { reachable: true }
  const [handle] = asks
  if (!looked || looked.folders !== folders) return { reachable: false }
  return looked.found || !handle ? { reachable: true } : { reachable: false, ask: { name: handle.name, allow: () => { void allow(handle) } } }
}
