import type { Built } from './create-source'
import type { SourceRef } from './walk-source'

import { storage } from '@banou/ponyfill'
import { keptReserve } from './storage-budget'
import { fileFrom } from './walk-source'
import { readTorrentFile } from './torrent-file'
import { savePathFor } from './library'

// Copies a pick that came as snapshots (`<input type="file">`) into browser storage: those cannot be opened again after
// a reload, as handles can. Decided by the pick, not by the browser. The originals are only ever read.

/**
 * The longest path element libtorrent keeps as written, measured with names of 100 to 250 characters: 240 stayed, 241 was
 * renamed. What it renames to is not a fixed rule, so a longer name is refused rather than predicted.
 */
export const MAX_PATH_ELEMENT_BYTES = 240

/**
 * The first path element libtorrent would rename, or null. The copy would be at the path in the torrent and the engine
 * at its own, so the torrent would sit at 0% and download what its author just made.
 */
export const unsafePathElement = (paths: string[]): string | null => {
  const encoder = new TextEncoder()
  for (const path of paths) {
    for (const element of path.split('/')) {
      if (encoder.encode(element).length > MAX_PATH_ELEMENT_BYTES) return element
    }
  }
  return null
}

export type CopyRoom =
  | { kind: 'fits' }
  | { kind: 'short', shortBy: number }
  /** A name the engine would rename, so nothing may be written under it. */
  | { kind: 'unsafe', element: string }
  /** No quota known. Means do not start: this copy would fail only after minutes of writing. */
  | { kind: 'unknown' }

/** Keeps the reserve free that every kept download leaves for a temporary film. */
export const roomForCopy = (
  { totalBytes, usedBytes, limitBytes }: { totalBytes: number, usedBytes: number, limitBytes: number },
): CopyRoom => {
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) return { kind: 'unknown' }
  if (!Number.isFinite(usedBytes) || usedBytes < 0) return { kind: 'unknown' }
  const spare = limitBytes - usedBytes - keptReserve(limitBytes)
  return totalBytes <= spare ? { kind: 'fits' } : { kind: 'short', shortBy: totalBytes - spare }
}

/**
 * By measured usage: Chrome 151 reported 752 bytes in `usageDetails.fileSystem` for 1.78 GB of torrent data, which
 * `@banou/ponyfill` corrects.
 */
export const measureRoomForCopy = async (totalBytes: number, paths: string[] = []): Promise<CopyRoom> => {
  const unsafe = unsafePathElement(paths)
  if (unsafe) return { kind: 'unsafe', element: unsafe }
  try {
    // opened first, since `estimate()` falls back to the browser's own figure when the file system cannot be walked
    await storage.getDirectory()
    const { usage, quota } = await storage.estimate()
    if (usage === undefined) return { kind: 'unknown' }
    return roomForCopy({ totalBytes, usedBytes: usage, limitBytes: quota ?? 0 })
  } catch { return { kind: 'unknown' } }
}

export type CopyProgress = { file: number, files: number, name: string, copiedBytes: number, totalBytes: number }

const dirAt = async (root: FileSystemDirectoryHandle, path: string): Promise<FileSystemDirectoryHandle> => {
  let dir = root
  for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part, { create: true })
  return dir
}

const fileAt = async (root: FileSystemDirectoryHandle, path: string): Promise<FileSystemFileHandle> => {
  const parts = path.split('/').filter(Boolean)
  const name = parts.pop()
  if (!name) throw new Error('copy: empty file path')
  return (await dirAt(root, parts.join('/'))).getFileHandle(name, { create: true })
}

/**
 * Where each file of a built torrent lands, read back out of the .torrent: libtorrent uses `<name>/<path>` for several
 * files, `<name>` for one, and `<path>` without the name for a v2-only torrent of one file. A wrong path leaves the
 * check with nothing. Joined by engine index, pads included, as `Built.handles` is: a name can be edited in the dialog.
 */
export const layoutFor = async (built: Built): Promise<{ path: string, size: number, ref: SourceRef }[]> => {
  const subject = await readTorrentFile(built.bytes)
  if (!subject) throw new Error('the torrent that was just built could not be read back')
  if (!subject.files) throw new Error('the torrent that was just built lists no files')
  // again, on the finished torrent: its name can be edited in the dialog and is a path element too
  const unsafe = unsafePathElement(subject.files.map((file) => file.name))
  if (unsafe) throw new Error(`${unsafe.slice(0, 40)}... is too long a name for the engine to keep`)
  return subject.files.map((file) => {
    const ref = built.handles[file.index]
    if (!ref) throw new Error(`no picked file for ${file.name}, at engine index ${file.index}`)
    return { path: file.name, size: file.size, ref }
  })
}

/**
 * Writes the pick under the save path the torrent will be added at. A file already there at the right size is skipped, so
 * a retry resumes. The caller adds the torrent afterwards: `runOrphanSweep` clears what an abandoned copy leaves.
 */
export const copyPickIntoBrowserStorage = async (
  { built, opfsRoot, signal, onProgress }: {
    built: Built
    opfsRoot?: FileSystemDirectoryHandle
    signal?: AbortSignal
    onProgress?: (progress: CopyProgress) => void
  },
): Promise<{ savePath: string, copiedBytes: number }> => {
  const layout = await layoutFor(built)
  const savePath = savePathFor(built.infoHash)
  const root = await dirAt(opfsRoot ?? await navigator.storage.getDirectory(), savePath)
  const totalBytes = layout.reduce((sum, file) => sum + file.size, 0)
  let copiedBytes = 0

  for (const [index, file] of layout.entries()) {
    if (signal?.aborted) throw new DOMException('the copy was cancelled', 'AbortError')
    const report = () => onProgress?.({ file: index, files: layout.length, name: file.path, copiedBytes, totalBytes })
    report()
    const target = await fileAt(root, file.path)
    if ((await target.getFile()).size === file.size) { copiedBytes += file.size; continue }
    const source = await fileFrom(file.ref)
    // a file that changed since it was hashed would be added fine and then fail every piece a peer asks for
    if (source.size !== file.size) {
      throw new Error(`${file.path} is now ${source.size} bytes where the torrent describes ${file.size}`)
    }
    const writable = await target.createWritable()
    const counted = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform: (chunk, out) => { copiedBytes += chunk.byteLength; report(); out.enqueue(chunk) },
    })
    // a failure or a cancel on the way drops what was written
    await source.stream().pipeThrough(counted).pipeTo(writable, { signal })
  }
  onProgress?.({ file: layout.length, files: layout.length, name: '', copiedBytes, totalBytes })
  return { savePath, copiedBytes }
}
