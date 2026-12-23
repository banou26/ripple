import { fileInFolder } from './folder-file'
import { MAX_DEPTH } from './walk-source'

/** The files of one torrent found elsewhere than at their path in a folder, by the engine's file index. */
export type Places = Record<number, FileSystemFileHandle>

type FilmFile = { path: string, size: number }

// a directory of that name says as much of the file as nothing there does
export const isGone = (error: unknown): boolean =>
  ['NotFoundError', 'TypeMismatchError'].includes((error as Error | undefined)?.name ?? '')

// a folder that is itself gone also answers NotFoundError for each file in it (Chromium 156), and only listing it tells
const listable = (root: FileSystemDirectoryHandle) => (root as unknown as { keys: () => AsyncIterator<string> }).keys().next()

/**
 * The file at its place, when still there and long enough, else at its path in the first folder that has it. Null when
 * none has it. Rejects when a folder refused the read, which says nothing about the file.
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

/** Leaves out the files Chrome writes to, and what cannot be read. */
async function* filesUnder (folder: FileSystemDirectoryHandle, depth = 0): AsyncGenerator<FileSystemFileHandle> {
  if (depth > MAX_DEPTH) return
  try {
    for await (const entry of (folder as unknown as Entries).values()) {
      if (entry.kind === 'directory') yield* filesUnder(entry, depth + 1)
      else if (!entry.name.endsWith('.crswap')) yield entry
    }
  } catch { /* the folder itself is asked again once the walk is over */ }
}

// one walk at a time, since it goes through every file of the folders and may take minutes
let walk = Promise.resolve(true)

/** Fills in the sizes `bySize` holds, and says whether every folder could be read. */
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

/** By the engine's file index, with where some were found before. */
export type Film = { files: readonly (FilmFile & { index: number })[], places?: Places }

/**
 * Where the files of each torrent are now, only those that moved: `missing` when a file is in none of the folders,
 * `unknown` when a folder refused a read. One walk finds them all by exact size, a file of the right name first, and only
 * the engine's check says whether it is the right one. No file is given twice to one torrent.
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
