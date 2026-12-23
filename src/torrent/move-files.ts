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

export type MoveProgress = { file: number, files: number, name: string }

/**
 * A file already there at the right size is skipped, so an interrupted copy goes on where it was: a writable publishes at
 * close, so the file it was at still has its old size. Not checked here, since the engine checks after `relocate`.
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
  // one left out need not be there, and pads have no file on either disk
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

/** Copies first: `relocate` is the only step that drops anything, so a copy that throws loses nothing. */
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
  // by hash, never by `torrent.id`: the copy takes minutes, and that handle may be another engine's by now
  if (!torrent.infoHash) throw new Error('the torrent has no info hash, so the move cannot be finished safely')
  // the engine adds it again at the new place, from the kept .torrent when there is one
  await keepSyncedTorrentFile(torrent.infoHash)
  client.relocate(torrent.infoHash, to)
})
