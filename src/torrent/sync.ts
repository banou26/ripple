import type { TorrentClient } from './client'
import type { Torrent, TorrentFile } from './types'

import { chosenFiles } from './types'
import { heldShare } from './downloaded-ranges'
import { fileInFolder } from './folder-file'

const CHUNK = 8 * 1024 * 1024

// spread over the file: a truncated or partly rewritten one matches at the head, and often differs only at its end
const PROBE_WINDOW = 16 * 1024
const PROBE_AT = [0, 0.25, 0.5, 0.75, 1]

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Clamped into the file, without duplicates, smallest offset first. */
export const probeRanges = (size: number, window = PROBE_WINDOW): { offset: number, length: number }[] => {
  if (size <= 0) return []
  if (size <= window * PROBE_AT.length) return [{ offset: 0, length: size }]
  const offsets = new Set(PROBE_AT.map(at => Math.min(Math.max(0, Math.round((size - window) * at)), size - window)))
  return [...offsets].sort((a, b) => a - b).map(offset => ({ offset, length: window }))
}

/**
 * Whether the folder has this very file. Name and size are not enough, since the answer unlocks deleting Ripple's own
 * copy. Sampled, not hashed: `crypto.subtle.digest` has no streaming form and would hold both files in memory.
 */
const alreadyThere = async (
  client: TorrentClient,
  torrent: Torrent,
  index: number,
  native: File,
  size: number,
): Promise<boolean> => {
  if (native.size !== size) return false
  if (size === 0) return true
  for (const { offset, length } of probeRanges(size)) {
    // not prioritized, so it reorders no download
    const [mine, theirs] = await Promise.all([
      client.read(Number(torrent.id), index, offset, length, false),
      native.slice(offset, offset + length).arrayBuffer(),
    ])
    if (!sameBytes(mine, new Uint8Array(theirs))) return false
  }
  return true
}

/** The torrent and its chosen files, so a file chosen after the copy is copied too. */
export const copyKey = (torrent: Torrent): string => `${torrent.id}:${chosenFiles(torrent).map((file) => file.index).join(',')}`

/**
 * Whether every piece of every chosen file is on disk. A finished row can name a file with no bytes, just chosen, until
 * the engine's next report: copying it would create it empty in the folder and fetch it.
 */
export const holdsChosen = (torrent: Pick<Torrent, 'files' | 'wantedFiles' | 'bitfield'>): boolean => {
  const { bitfield } = torrent
  return !!bitfield && chosenFiles(torrent).every((file) =>
    file.offset !== undefined && heldShare(bitfield, { offset: file.offset, size: file.size }) >= 1)
}

/** The folder has other files under these names. The rest were copied. */
export class FilesTaken extends Error {
  constructor(readonly files: readonly [TorrentFile, ...TorrentFile[]]) {
    super(`sync: the folder has another ${files[0].name}`)
  }
}

/**
 * Copies the chosen files of a finished torrent into the granted folder, and resolves once each is there with its content
 * checked, to how many were written. It replaces no file: see {@link FilesTaken}. With `write` false it creates nothing,
 * and rejects at the first file not already there.
 */
export const syncTorrentToDirectory = async (
  client: TorrentClient,
  torrent: Torrent,
  root: FileSystemDirectoryHandle,
  write = true,
): Promise<number> => {
  let written = 0
  const taken: TorrentFile[] = []
  for (const file of chosenFiles(torrent)) {
    // Never a pad: libtorrent names one after the file it follows (`only.mkv/.pad/31072`), so writing it would ask for a
    // directory with that file's name, which throws a TypeMismatchError.
    const index = file.index
    const handle = await fileInFolder(root, file.name, write)
    const there = await handle.getFile()
    if (await alreadyThere(client, torrent, index, there, file.size)) continue
    if (!write) throw new Error(`sync: ${file.name} is not in the folder`)
    // The person's own, or another torrent's. An empty one was made here: a file lands whole, at the close.
    if (there.size) { taken.push(file); continue }
    const writable = await handle.createWritable()
    try {
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        const len = Math.min(CHUNK, file.size - offset)
        const chunk = await client.read(Number(torrent.id), index, offset, len)
        await writable.write(chunk as Uint8Array<ArrayBuffer>)
      }
      await writable.close()
      written++
    } catch (error) {
      await writable.abort().catch(() => {})
      throw error
    }
  }
  const [first, ...others] = taken
  if (first) throw new FilesTaken([first, ...others])
  return written
}
