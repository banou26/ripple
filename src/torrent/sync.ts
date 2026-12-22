import type { TorrentClient } from './client'
import type { Torrent, TorrentFile } from './types'

import { chosenFiles } from './types'
import { heldShare } from './downloaded-ranges'
import { fileInFolder } from './folder-file'

const CHUNK = 8 * 1024 * 1024

// What a "this file is already there" check reads from each side before it believes it. Five windows
// rather than one, because a truncated or partially rewritten file matches at the head and differs
// nowhere near it, and the tail is where an interrupted writer leaves its mark.
const PROBE_WINDOW = 16 * 1024
const PROBE_AT = [0, 0.25, 0.5, 0.75, 1]

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** the windows to compare, clamped into the file and deduplicated, smallest offset first */
export const probeRanges = (size: number, window = PROBE_WINDOW): { offset: number, length: number }[] => {
  if (size <= 0) return []
  if (size <= window * PROBE_AT.length) return [{ offset: 0, length: size }]
  const offsets = new Set(PROBE_AT.map(at => Math.min(Math.max(0, Math.round((size - window) * at)), size - window)))
  return [...offsets].sort((a, b) => a - b).map(offset => ({ offset, length: window }))
}

/**
 * Is the file already in the folder the file this torrent would write?
 *
 * The size alone used to be the whole answer, and it is not one. A file of the right name and the
 * right length that the person already had, or that another torrent wrote, satisfied it with nothing
 * copied, and the app then reported the torrent as saved to their folder. That is not a cosmetic
 * mistake: being saved is what unlocks "Remove and delete Ripple's copy", so the one action that
 * deletes the only copy was reachable on the strength of a matching byte count.
 *
 * Sampled rather than hashed, deliberately. `crypto.subtle.digest` takes one buffer and has no
 * streaming form, so digesting both sides of a multi-gigabyte video means holding it in memory. Five
 * windows is bounded work that separates a different file of the same length from the real one.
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
    // `prioritize: false`, since a torrent only reaches the mirror once it is complete and nothing
    // here should be reordering the pieces of anything that is not
    const [mine, theirs] = await Promise.all([
      client.read(Number(torrent.id), index, offset, length, false),
      native.slice(offset, offset + length).arrayBuffer(),
    ])
    if (!sameBytes(mine, new Uint8Array(theirs))) return false
  }
  return true
}

/** What the mirror remembers a copy by: the torrent and its chosen files, so a file chosen after the copy goes too. */
export const copyKey = (torrent: Torrent): string => `${torrent.id}:${chosenFiles(torrent).map((file) => file.index).join(',')}`

/**
 * Whether every piece of every chosen file is on disk, by the same engine report as the row's state. A file just
 * chosen reaches the row from the library before the engine's next report says it is downloading, so until then a
 * finished row can name a file with no bytes, and copying it would create it empty in the folder and fetch it.
 */
export const holdsChosen = (torrent: Pick<Torrent, 'files' | 'wantedFiles' | 'bitfield'>): boolean => {
  const { bitfield } = torrent
  return !!bitfield && chosenFiles(torrent).every((file) =>
    file.offset !== undefined && heldShare(bitfield, { offset: file.offset, size: file.size }) >= 1)
}

/** Why a copy rejects that found other files under the names of these in the folder. The rest of them landed. */
export class FilesTaken extends Error {
  constructor(readonly files: readonly [TorrentFile, ...TorrentFile[]]) {
    super(`sync: the folder has another ${files[0].name}`)
  }
}

/**
 * Copy every chosen file of a finished torrent into the folder the user granted. A file left out is not read, since
 * a read would have the engine fetch it.
 *
 * Resolving means every chosen file is present AND its content was checked, which is what the caller turns
 * into "saved to your folder". Returns how many files it had to write, so a copy that found
 * everything already in place can stay quiet. It replaces no file: see {@link FilesTaken}. With `write` false it creates
 * and writes nothing, and rejects at the first file not already there.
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
    /*
     * PADS ARE SKIPPED, and not only because they are zeroes nobody asked for.
     *
     * libtorrent names a pad after the file it follows, so a v2 torrent of one file has a pad at
     * `only.mkv/.pad/31072`. Creating that means asking for a DIRECTORY called `only.mkv` when a
     * file of that name was just written, which throws TypeMismatchError and takes the whole mirror
     * down with it, so the torrent is never marked as saved to the folder.
     */
    const index = file.index
    const handle = await fileInFolder(root, file.name, write)
    const there = await handle.getFile()
    if (await alreadyThere(client, torrent, index, there, file.size)) continue
    if (!write) throw new Error(`sync: ${file.name} is not in the folder`)
    // the person's own, or another torrent's, for which it may be the only copy. An empty one was made here, by this copy
    // or by one that failed, and a file is never left half written: it takes its place whole, at the close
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
