import type { TorrentClient } from './client'
import type { SaveLocation } from './library'
import type { Places } from './moved-files'
import type { Torrent } from './types'

import { get } from 'idb-keyval'

import { chosenFiles } from './types'
import { fileInFolder } from './folder-file'
import { SHARED_ROOT, placesKey } from './library'
import { locate } from './moved-files'
import { savePathIn } from './save-location'
import { syncTorrentToDirectory } from './sync'
import { keepSyncedTorrentFile } from './torrent-file-sync'
import { pageWork } from '../utils/page-work'

/**
 * Carrying a torrent's files from one storage to the other.
 *
 * The copy happens HERE, in a page, and only the engine half happens in the worker. That split is
 * not arbitrary: the directory handle and the mirror that writes through it both live here, the
 * mirror already compares content rather than trusting a byte count, and doing the copy where the
 * engine is would mean a second implementation of it.
 *
 * The two directions are not symmetrical, because the storages are not.
 *
 *  - INTO a folder, the bytes have to come out of the engine, since browser storage is not readable
 *    any other way. That is exactly what the auto-save mirror does, so this reuses it whole.
 *  - OUT of a folder, both ends are plain file handles: the user's file streams straight into an
 *    OPFS file. No engine involvement, and no verification pass either, because the re-add that
 *    follows asks the storage to check, which hashes every piece against the torrent. That check is
 *    strictly stronger than anything this could do by comparing bytes to bytes.
 *
 * Neither direction deletes anything. `relocate` does that, in the worker, and only where the copy
 * being dropped is Ripple's own.
 */

export type MoveProgress = { file: number, files: number, name: string }

/**
 * Stream the chosen files into browser storage, each from where it is in the user's folders now.
 *
 * `File.stream().pipeTo()` rather than a read-then-write loop, so a 20 GB file is never held in
 * memory. A file already there at the right length is skipped, so a copy whose page was closed goes
 * on at the next visit rather than starts over: the writable publishes at close, so the file it was
 * at kept its old length and will not be mistaken for a finished one.
 */
export const copyFolderIntoBrowserStorage = async (
  { torrent, folders, opfsRoot, onProgress }: {
    torrent: Torrent
    folders: readonly FileSystemDirectoryHandle[]
    opfsRoot: FileSystemDirectoryHandle
    onProgress?: (progress: MoveProgress) => void
  },
): Promise<number> => {
  if (!torrent.infoHash) throw new Error('move: a torrent with no infohash has nowhere to go')
  // one left out need not be there, and pads are zeroes libtorrent synthesizes, with no file on either disk to move
  const files = chosenFiles(torrent)
  const places = await get<Places>(placesKey(torrent.infoHash))
  const savePath = savePathIn('browser', torrent.infoHash)
  let written = 0
  for (const [index, file] of files.entries()) {
    onProgress?.({ file: index, files: files.length, name: file.name })
    const source = await locate(folders, { path: file.name, size: file.size }, places?.[file.index])
    if (!source) throw new Error(`move: ${file.name} is in none of the folders`)
    const target = await fileInFolder(opfsRoot, `${savePath}/${file.name}`, true)
    if ((await target.getFile()).size === file.size) continue
    const writable = await target.createWritable()
    try {
      await (await source.getFile()).stream().pipeTo(writable)
      written++
    } catch (error) {
      await writable.abort().catch(() => {})
      throw error
    }
  }
  return written
}

/**
 * Put the files where they belong, then tell the engine.
 *
 * Copy first and always. If the copy throws, nothing has been told to move and nothing has been
 * deleted, so the torrent is exactly where it was and the whole thing is a retry rather than a loss.
 * `relocate` is the only step that drops anything, and it runs last.
 */
export const moveTorrentFiles = async (
  { client, torrent, folders, to, opfsRoot, onProgress }: {
    client: TorrentClient
    torrent: Torrent
    /** Every folder its files may be in. A move into one writes to the first. */
    folders: readonly FileSystemDirectoryHandle[]
    to: SaveLocation
    opfsRoot?: FileSystemDirectoryHandle
    onProgress?: (progress: MoveProgress) => void
  },
): Promise<void> => pageWork(async () => {
  if (to === 'folder') {
    const [folder] = folders
    if (!folder) throw new Error('move: no folder to write to')
    await syncTorrentToDirectory(client, torrent, folder)
  } else {
    const root = opfsRoot ?? await navigator.storage.getDirectory()
    await copyFolderIntoBrowserStorage({ torrent, folders, opfsRoot: root, onProgress }).catch(async (error: unknown) => {
      // most often for lack of room, which the files that did fit would go on taking
      const dl = await root.getDirectoryHandle(SHARED_ROOT.slice(1)).catch(() => null)
      if (torrent.infoHash) await dl?.removeEntry(torrent.infoHash, { recursive: true }).catch(() => {})
      throw error
    })
  }
  /*
   * By hash, and never by `torrent.id`. That id is a handle read off the row when the move STARTED,
   * and everything above this line takes minutes, so by now it may belong to a different session
   * than the one about to act on it. Copy-first means throwing here costs nothing: the copy is done
   * and nothing has been dropped, so the torrent is exactly where it was and this is a retry.
   */
  if (!torrent.infoHash) throw new Error('the torrent has no info hash, so the move cannot be finished safely')
  // the engine adds it again at the new place, from the kept .torrent when there is one
  await keepSyncedTorrentFile(torrent.infoHash)
  client.relocate(torrent.infoHash, to)
})
