import { STORAGE_NEED_FULL_CHECK } from 'libtorrent-wasm/opfs'

import type { Places } from './moved-files'
import type { MeasurableStorage } from './opfs-storage'
import type { SourceRef } from './walk-source'
import { isCacheSavePath } from './library'
import { isGone, locate } from './moved-files'
import { fileFrom } from './walk-source'

// Reads a torrent out of folders the user granted, or out of the files a torrent was made from.
//
// Read only: a picker-granted file has no in-place write. `createSyncAccessHandle` throws InvalidStateError on it (Chrome
// 151), and `createWritable` replaces the file by a rename. So such a torrent is added with `TORRENT_FLAG.uploadMode`.
// Per whole torrent, not per file: a piece spans file boundaries, so it could have to be written into a moved file.
// No `File` is kept between reads: it throws once the file changes, and reopening costs nothing (Chrome, 16 KiB random
// reads: 40 to 48 MB/s reopened, 39 to 43 MB/s kept, 184 to 194 MB/s for a sync access handle in OPFS).

/** Save paths under here mean the files are in the user's folder, not in OPFS. */
export const NATIVE_ROOT = '/native'

export const nativeSavePathFor = (infoHash: string) => `${NATIVE_ROOT}/${infoHash}`

export const isNativeSavePath = (savePath: string | undefined): boolean =>
  savePath === NATIVE_ROOT || !!savePath?.startsWith(NATIVE_ROOT + '/')

/**
 * Save paths under here mean the files somebody made this torrent from. Apart from `/native`, whose files are a download
 * Ripple wrote: these are the person's originals, which no copy, move, eviction or delete may touch.
 */
export const SOURCE_ROOT = '/source'

export const sourceSavePathFor = (infoHash: string) => `${SOURCE_ROOT}/${infoHash}`

export const isSourceSavePath = (savePath: string | undefined): boolean =>
  savePath === SOURCE_ROOT || !!savePath?.startsWith(SOURCE_ROOT + '/')

/** Not in OPFS, so neither charged to the origin nor reclaimed by the budget pass. */
export const isGrantedSavePath = (savePath: string | undefined): boolean =>
  isNativeSavePath(savePath) || isSourceSavePath(savePath)

/**
 * One handle per file, by `fileIndex` and never by path: libtorrent sanitises the paths it reports, and a created
 * torrent's granted handle is its own root directory, where a `/native` torrent's root is a child of the granted folder.
 */
export type SourceLookup = (savePath: string) => (SourceRef | null)[] | null

type StoredFiles = { savePath: string, files: Array<{ path: string, size: number }> }
/** `at` is where each file was found, by its index. */
type NativeStorage = StoredFiles & { at: Map<number, FileSystemFileHandle> }
/** Null for the whole array: no handles are registered. Null for one entry: a pad file, which reads as zeros. */
type SourceStorage = StoredFiles & { handles: (SourceRef | null)[] | null }

/**
 * `cache` holds the save paths under `/cache`, and `opfs` every other one in browser storage.
 *
 * A torrent under `/native` is read at its `places`, else at its paths in `folders`, both asked as they are at that moment
 * since a grant comes and goes. There and under `/source`, `asChecked` answers whether a file last written then is the one
 * its pieces were checked in, and `absent` hears of a read that found no such file, or one shorter than the torrent says,
 * and answers whether the torrent does without it. `freed` hears of a torrent's files being gone from browser storage.
 */
export const createHybridStorage = (
  opfs: MeasurableStorage,
  folders: () => readonly FileSystemDirectoryHandle[],
  sources: SourceLookup = () => null,
  cache: MeasurableStorage = opfs,
  places: (savePath: string) => Places | undefined = () => undefined,
  absent: (savePath: string, fileIndex: number, offset: number, len: number) => boolean = () => false,
  asChecked: (savePath: string, fileIndex: number, written: number) => boolean = () => true,
  freed: () => void = () => {},
): MeasurableStorage => {
  const native = new Map<number, NativeStorage>()
  const source = new Map<number, SourceStorage>()
  const cached = new Set<number>()
  const browser = (id: number) => (cached.has(id) ? cache : opfs)
  // The engine sets a storage up once. What the browser refused, as on a full disk, is set up by its next read or write, and
  // all of them wait for that in their order: a piece is read for its check right after it is written.
  const unmounted = new Map<number, () => Promise<void>>()
  const mount = async (id: number, savePath: string, files: StoredFiles['files']) => {
    unmounted.delete(id)
    try { await browser(id).onNewStorage(id, savePath, files) } catch (error) {
      unmounted.set(id, () => mount(id, savePath, files))
      throw error
    }
  }
  const mounted = (id: number) => {
    void unmounted.get(id)?.().catch(() => {})
    return browser(id)
  }
  const browserAt = (savePath: string) => (isCacheSavePath(savePath) ? cache : opfs)

  const sourceAt = (entry: SourceStorage, fileIndex: number): SourceRef | null => {
    if (!entry.handles) throw new Error(`hybrid storage: ${entry.savePath} has no source handles registered`)
    if (entry.handles.length !== entry.files.length) {
      throw new Error(`hybrid storage: ${entry.savePath} has ${entry.handles.length} handles for ${entry.files.length} files`)
    }
    if (fileIndex < 0 || fileIndex >= entry.handles.length) {
      throw new Error(`hybrid storage: no source handle ${fileIndex} in ${entry.savePath}`)
    }
    return entry.handles[fileIndex] ?? null
  }

  /** What a file of the person's own holds. `mounted` says whether the torrent it is read for is still there. */
  const readOwn = async (
    { savePath, files }: StoredFiles, fileIndex: number, offset: number, len: number, at: SourceRef | null, mounted: () => boolean,
  ): Promise<Uint8Array> => {
    const chunk = at && await fileFrom(at)
      .then((file) => (asChecked(savePath, fileIndex, file.lastModified) ? file.slice(offset, offset + len).arrayBuffer() : null))
      .catch((error: unknown) => { if (isGone(error)) return null; throw error })
    if (chunk && chunk.byteLength >= len) return new Uint8Array(chunk)
    // Not zeros, as OPFS answers for a piece not downloaded yet: peers would be sent them as data and drop us for it.
    // Only a file the torrent does without reads as zeros, for a check to go on.
    if (mounted() && absent(savePath, fileIndex, offset, len)) return new Uint8Array(len)
    throw new Error(`hybrid storage: ${files[fileIndex]?.path} is gone, was written since its check, or ended early, wanted ${len} at ${offset}`)
  }

  return {
    usageOf: async (savePath) => {
      if (isGrantedSavePath(savePath)) return 0
      return browserAt(savePath).usageOf(savePath)
    },

    usageOfStorage: async (id, fileIndex) => (native.has(id) || source.has(id) ? null : browser(id).usageOfStorage(id, fileIndex)),

    refusedFile: (id) => browser(id).refusedFile(id),

    cutFile: async (id, fileIndex, head, tail) => {
      if (native.has(id) || source.has(id) || cached.has(id) || !opfs.cutFile) throw new Error(`hybrid storage: storage ${id} keeps no parts files`)
      return opfs.cutFile(id, fileIndex, head, tail)
    },

    onNewStorage: (id, savePath, files) => {
      if (isSourceSavePath(savePath)) {
        source.set(id, { savePath, files, handles: sources(savePath) })
        return
      }
      if (isCacheSavePath(savePath)) cached.add(id); else cached.delete(id)
      if (!isNativeSavePath(savePath)) return mount(id, savePath, files)
      native.set(id, { savePath, files, at: new Map() })
    },

    onRemoveStorage: (id) => {
      if (source.delete(id)) return
      unmounted.delete(id)
      if (!native.delete(id)) return browser(id).onRemoveStorage(id)
    },

    read: (id, fileIndex, offset, len) => {
      const picked = source.get(id)
      if (picked) {
        return (async () => {
          const at = sourceAt(picked, fileIndex)
          // a pad: this storage replaces libtorrent's, which answers these with zeros itself
          return at ? readOwn(picked, fileIndex, offset, len, at, () => source.get(id) === picked) : new Uint8Array(len)
        })()
      }
      const entry = native.get(id)
      if (!entry) return mounted(id).read(id, fileIndex, offset, len)
      const meta = entry.files[fileIndex]
      if (!meta) throw new Error(`hybrid storage: no file ${fileIndex} in ${entry.savePath}`)
      return (async () => {
        // Looked for once per add, then read by its handle: a file that turns up elsewhere is another one until the
        // engine has checked it, which takes a new add.
        const at = entry.at.get(fileIndex) ?? await locate(folders(), meta, places(entry.savePath)?.[fileIndex])
        if (at) entry.at.set(fileIndex, at)
        return readOwn(entry, fileIndex, offset, len, at, () => native.get(id) === entry)
      })()
    },

    write: (id, fileIndex, offset, bytes) => {
      const picked = source.get(id)
      if (picked) {
        throw new Error(`hybrid storage: ${picked.savePath} is somebody's own files, refusing a write of ${bytes.length} at ${offset} in file ${fileIndex}`)
      }
      const entry = native.get(id)
      if (!entry) return mounted(id).write(id, fileIndex, offset, bytes)
      // never reached while the torrent is added with `uploadMode`
      throw new Error(`hybrid storage: ${entry.savePath} is read only, refusing a write of ${bytes.length} at ${offset} in file ${fileIndex}`)
    },

    /**
     * A full check for the user's own files. NO_ERROR would mean nothing to verify, which leaves an empty have-set: the
     * torrent would look healthy and serve nothing.
     */
    check: async (id) => (native.has(id) || source.has(id) ? STORAGE_NEED_FULL_CHECK : browser(id).check!(id)),

    deleteFiles: async (id, flags) => {
      if (source.has(id)) return
      const entry = native.get(id)
      unmounted.delete(id)
      if (!entry) { await browser(id).deleteFiles!(id, flags); freed(); return }
      // The user's own files, never deleted, though `removeTorrent(handle, true)` asks for it on an ordinary remove.
      // Quietly: a throw would show as a disk error on a torrent that is being removed.
    },

    release: async (id) => { if (!native.has(id) && !source.has(id)) await browser(id).release!(id) },
    stop: async (id) => { if (!native.has(id) && !source.has(id)) await browser(id).stop!(id) },
  }
}
