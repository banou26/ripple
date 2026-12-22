import { fileInFolder } from './folder-file'
import { MAX_DEPTH } from './walk-source'

/** The files of one torrent found elsewhere than at their path in a folder, by the engine's file index. */
export type Places = Record<number, FileSystemFileHandle>

type FilmFile = { path: string, size: number }

// a directory of the name says as much of a file as nothing there does
export const isGone = (error: unknown): boolean =>
  ['NotFoundError', 'TypeMismatchError'].includes((error as Error | undefined)?.name ?? '')

// a folder that is itself gone answers NotFoundError for each file in it too (Chromium 156), and only listing the
// folder tells that apart from files taken out of it
const listable = (root: FileSystemDirectoryHandle) => (root as unknown as { keys: () => AsyncIterator<string> }).keys().next()

/**
 * Where a torrent's file is: its place, when that file is still there and long enough, else its path in the first folder
 * that has it. Null when none has it. Rejects when none has it and one refused the read, which says nothing about the file.
 */
export const locate = async (
  folders: readonly FileSystemDirectoryHandle[],
  { path, size }: FilmFile,
  place?: FileSystemFileHandle,
): Promise<FileSystemFileHandle | null> => {
  const refusals: unknown[] = []
  for (const at of place ? [place, ...folders] : folders) {
    try {
      const file = at.kind === 'file' ? at : await fileInFolder(at, path)
      if ((await file.getFile()).size >= size) return file
    } catch (error) {
      if (!isGone(error)) refusals.push(error)
      else if (at.kind !== 'file') await listable(at).catch((refusal: unknown) => { refusals.push(refusal) })
    }
  }
  if (refusals.length) throw refusals[0]
  return null
}

type Entries = { values: () => AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle> }

/** Every file under a folder but the ones Chrome writes to. What cannot be read is skipped, as nothing is shared from it. */
async function* filesUnder (folder: FileSystemDirectoryHandle, depth = 0): AsyncGenerator<FileSystemFileHandle> {
  if (depth > MAX_DEPTH) return
  try {
    for await (const entry of (folder as unknown as Entries).values()) {
      if (entry.kind === 'directory') yield* filesUnder(entry, depth + 1)
      else if (!entry.name.endsWith('.crswap')) yield entry
    }
  } catch { /* the folder itself is asked again once the walk is over */ }
}

// a walk goes through every file of the folders, which may take minutes, so there is one at a time
let walk = Promise.resolve(true)

/** Adds the files under the folders to the sizes looked for, and says whether every folder could be read. */
const gather = async (folders: readonly FileSystemDirectoryHandle[], bySize: Map<number, FileSystemFileHandle[]>): Promise<boolean> => {
  let read = true
  for (const folder of folders) {
    for await (const file of filesUnder(folder)) {
      const size = await file.getFile().then((found) => found.size, () => -1)
      bySize.get(size)?.push(file)
    }
    await listable(folder).catch(() => { read = false })
  }
  return read
}

/** The files of a torrent to look for, by the engine's file index, and where some were found before. */
export type Film = { files: readonly (FilmFile & { index: number })[], places?: Places }

/**
 * Where the files of each of these torrents are now: those that are not where they were, at their place or else at their
 * path, `missing` when one is in none of the folders, `unknown` when one is not found and a folder refused a read.
 *
 * All of them are searched for in one walk, by exact size: a file of the right name wins, else the first of that size, and
 * only the engine's check says whether it is the right one. No file is given twice to one torrent.
 */
export const findFilms = async (
  folders: readonly FileSystemDirectoryHandle[],
  films: readonly Film[],
): Promise<(Places | 'missing' | 'unknown')[]> => {
  const looks = await Promise.all(films.map(async ({ files, places }) => {
    const look = { has: [] as FileSystemFileHandle[], lacks: [] as Film['files'][number][], found: {} as Places, refused: false }
    for (const file of files) {
      const place = places?.[file.index]
      const at = await locate(folders, file, place).catch(() => { look.refused = true; return null })
      if (at) look.has.push(at)
      else look.lacks.push(file)
      if (at && place && at !== place) look.found[file.index] = at
    }
    return look
  }))

  const bySize = new Map<number, FileSystemFileHandle[]>()
  for (const { lacks } of looks) for (const { size } of lacks) bySize.set(size, [])
  const read = !bySize.size || await (walk = walk.then(() => gather(folders, bySize)))

  return Promise.all(looks.map(async ({ has, lacks, found, refused }) => {
    for (const named of [true, false]) {
      for (const { index, path, size } of lacks) {
        for (const file of (!found[index] && bySize.get(size)) || []) {
          if (named && file.name !== path.split('/').at(-1)) continue
          if ((await Promise.all(has.map((other) => file.isSameEntry(other)))).includes(true)) continue
          has.push(found[index] = file)
          break
        }
      }
    }
    if (lacks.every(({ index }) => found[index])) return found
    return read && !refused ? 'missing' : 'unknown'
  }))
}
