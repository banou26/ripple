import { entries as dirEntries } from '@banou/ponyfill/file-system'

import type { Said } from '../i18n/said'
import type { SourceFile } from './make-torrent'

import { forPage } from '../i18n/said'
import { BITCOMET_PAD } from './torrent-file'

/** Written by the operating system. Names and not a pattern: a dot file may be one the person means to publish. */
export const JUNK_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

// the engine takes a file with BitComet's filler name for a pad, whatever it holds
export const isJunk = (name: string): boolean => JUNK_NAMES.has(name) || name.includes(BITCOMET_PAD)

/** A symlink to its own ancestor looks like an ordinary directory here, so a loop can only be bounded. */
export const MAX_DEPTH = 16

/** Past this the pick was a mistake, and the dialog says so instead of hashing for an hour. */
export const MAX_FILES = 20_000

/**
 * Where a picked file's bytes come from. A handle gives a fresh `File` on each read; a `File` is one snapshot, gone on a
 * reload. The worker gets the second where the browser has no picker: the ponyfill's wrapped handles refuse
 * `structuredClone`, so the page posts the `File` behind each.
 */
export type SourceRef = FileSystemFileHandle | File

export const fileFrom = (ref: SourceRef): Promise<File> =>
  typeof (ref as FileSystemFileHandle).getFile === 'function'
    ? (ref as FileSystemFileHandle).getFile()
    : Promise.resolve(ref as File)

export type PickedFile = SourceFile & {
  /** Kept since a read cannot go by path: libtorrent sanitises the paths it reports back. */
  handle: SourceRef
  /** As it was at the walk, for {@link changedSince}. */
  lastModified: number
}

export type WalkResult = {
  files: PickedFile[]
  skipped: Said[]
  truncated: boolean
}

export type WalkOptions = {
  signal?: AbortSignal
  onFound?: (found: number) => void
}

type DirectoryEntries = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>
}

export class WalkCancelled extends Error {
  constructor() {
    super('reading the folder was cancelled')
    this.name = 'WalkCancelled'
  }
}

/** Paths are relative to `root`, without its own name, as an info dict wants them. Unsorted: `plan()` sorts them. */
export const walkDirectory = async (
  root: FileSystemDirectoryHandle,
  { signal, onFound }: WalkOptions = {},
): Promise<WalkResult> => {
  const files: PickedFile[] = []
  const skipped: Said[] = []
  let truncated = false

  const visit = async (dir: FileSystemDirectoryHandle, prefix: string[]): Promise<void> => {
    if (signal?.aborted) throw new WalkCancelled()
    if (truncated) return
    if (prefix.length >= MAX_DEPTH) {
      skipped.push(forPage.formatMessage({ id: '{path} (nested too deep)', defaultMessage: '{path} (nested too deep)' }, { path: prefix.join('/') }))
      return
    }
    if (typeof (dir as DirectoryEntries).entries !== 'function') throw new Error('this browser cannot list a picked folder')

    for await (const [name, handle] of dirEntries(dir)) {
      if (signal?.aborted) throw new WalkCancelled()
      if (files.length >= MAX_FILES) { truncated = true; return }
      const path = [...prefix, name]
      if (handle.kind === 'directory') {
        await visit(handle as FileSystemDirectoryHandle, path)
        if (truncated) return
        continue
      }
      if (isJunk(name)) { skipped.push(path.join('/')); continue }
      const fileHandle = handle as FileSystemFileHandle
      // fails on a cloud placeholder or a file the grant does not cover, which must not fail the whole walk
      const file = await fileHandle.getFile().catch(() => null)
      if (!file) { skipped.push(forPage.formatMessage({ id: '{path} (could not be read)', defaultMessage: '{path} (could not be read)' }, { path: path.join('/') })); continue }
      files.push({ path, size: file.size, lastModified: file.lastModified, handle: fileHandle })
      onFound?.(files.length)
    }
  }

  await visit(root, [])
  return { files, skipped, truncated }
}

export const pickedFile = async (handle: SourceRef): Promise<PickedFile> => {
  const file = await fileFrom(handle)
  return { path: [handle.name], size: file.size, lastModified: file.lastModified, handle }
}

/** A fresh `getFile()` per read. A `File` throws once its file has changed, the earliest sign that the source moved. */
export const readPicked = async (file: PickedFile, offset: number, length: number): Promise<Uint8Array> => {
  const blob = await fileFrom(file.handle)
  return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer())
}

export type Staleness = { path: string, was: number, now: number }

/** Always empty for a `File`, a snapshot whose numbers never change: there the read itself rejects. */
export const changedSince = async (files: PickedFile[]): Promise<Staleness[]> => {
  const changed: Staleness[] = []
  for (const file of files) {
    const now = await fileFrom(file.handle).catch(() => null)
    if (!now) { changed.push({ path: file.path.join('/'), was: file.size, now: -1 }); continue }
    if (now.size !== file.size || now.lastModified !== file.lastModified) {
      changed.push({ path: file.path.join('/'), was: file.size, now: now.size })
    }
  }
  return changed
}
