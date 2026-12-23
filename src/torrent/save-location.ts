import type { IntlShape } from 'react-intl'
import type { SaveLocation } from './library'

import { SHARED_ROOT, savePathFor } from './library'
import { isNativeSavePath, isSourceSavePath, nativeSavePathFor, sourceSavePathFor } from './hybrid-storage'

/*
 * `browser` is OPFS, the only place libtorrent can write to: pieces arrive at random offsets, which takes a sync access
 * handle, and those exist only there. `folder` is a directory the person granted, so a torrent moves there once it is
 * complete. `source` is what a torrent was created from: the person's own files, never copied, moved or deleted.
 *
 * No download goes straight into a folder (Chrome 151, 2026-08-30): with `createWritable` the file reads 0 bytes until
 * the close, `mode: 'exclusive'` included, so a crash loses it all, and closing to checkpoint copies the file each time,
 * 3.48 ms per MiB.
 */

export type { SaveLocation }

export const SAVE_LOCATION_KEY = 'ripple:save-location'

/**
 * Wider than `saveTo === 'source'`: a pick that could not be re-opened is copied into browser storage, so it reads as
 * an ordinary download while the originals are still on the person's disk.
 */
export const isOwnContent = (
  entry: { saveTo?: SaveLocation, created?: boolean } | null | undefined,
): boolean => entry?.saveTo === 'source' || entry?.created === true

/** What a torrent with no choice of its own gets. `source` is never a default, so a stored one is ignored. */
export const readGlobalDefault = (read: (key: string) => string | null): SaveLocation => {
  const stored = read(SAVE_LOCATION_KEY)
  return stored === 'browser' || stored === 'folder' ? stored : 'browser'
}

/**
 * Where the person wants this torrent. A temporary one stays in browser storage until it is kept or a place is chosen
 * for it. A source torrent ignores the default, or a pending move would copy the whole picked folder into OPFS.
 */
export const intendedLocation = (
  entry: { saveTo?: SaveLocation, ephemeral?: boolean } | null | undefined,
  globalDefault: SaveLocation,
): SaveLocation => {
  if (entry?.saveTo === 'source') return 'source'
  if (entry?.saveTo === 'browser' || entry?.saveTo === 'folder') return entry.saveTo
  return entry?.ephemeral === true ? 'browser' : globalDefault
}

/** Whether the auto-save mirror copies this finished torrent into the folder. A temporary one only once it is kept. */
export const mirrorsToFolder = (
  entry: { saveTo?: SaveLocation, created?: boolean, ephemeral?: boolean } | null | undefined,
  current: SaveLocation,
): boolean => current === 'browser' && !isOwnContent(entry) && entry?.ephemeral !== true

export const currentLocation = (savePath: string | undefined): SaveLocation =>
  isSourceSavePath(savePath) ? 'source' : isNativeSavePath(savePath) ? 'folder' : 'browser'

export const savePathIn = (location: SaveLocation, infoHash: string | null): string => {
  if (location === 'source') {
    // the path is the torrent's identity, and a shared root would put two picked folders behind one path
    if (!infoHash) throw new Error('a source-backed torrent needs its infohash to name its save path')
    return sourceSavePathFor(infoHash)
  }
  return location === 'folder'
    ? (infoHash ? nativeSavePathFor(infoHash) : SHARED_ROOT)
    : savePathFor(infoHash)
}

export type MoveReadiness =
  /** where it should be, or never to be moved */
  | { move: false, reason: 'settled' }
  /** a folder cannot hold a file still being written */
  | { move: false, reason: 'incomplete' }
  /** no folder, or no grant for it since the last reload */
  | { move: false, reason: 'no-folder' }
  | { move: true, to: SaveLocation }

/** Whether the files should move now, and if not, why. `incomplete` and `no-folder` are pending states, not errors. */
export const moveReadiness = (
  { current, intended, complete, folderReady, leavesFilesOut }: {
    current: SaveLocation
    intended: SaveLocation
    complete: boolean
    folderReady: boolean
    leavesFilesOut: boolean
  },
): MoveReadiness => {
  // Before the two are compared, since they can disagree: an entry with no `saveTo` at a `/source` path reads as wanting
  // `browser`, and a move would copy the person's whole folder into OPFS.
  if (current === 'source' || intended === 'source') return { move: false, reason: 'settled' }
  if (current === intended) return { move: false, reason: 'settled' }
  // The mirror copies the chosen files instead. A move checks every piece against the folder: a missing file stops that
  // check with an error, and a piece shared with a left-out file never verifies there (libtorrent-wasm, 2026-11-16).
  if (intended === 'folder' && leavesFilesOut) return { move: false, reason: 'settled' }
  // in both directions: moving out of the folder has to read it
  if (!folderReady) return { move: false, reason: 'no-folder' }
  if (intended === 'folder' && !complete) return { move: false, reason: 'incomplete' }
  return { move: true, to: intended }
}

// takes the page's intl, since the engine worker imports this file and must not load react-intl
export const pendingLabel = (readiness: MoveReadiness, folderName: string | undefined, intl: IntlShape): string | null => {
  if (readiness.move) return null
  if (readiness.reason === 'settled') return null
  if (readiness.reason === 'incomplete') {
    return folderName === undefined
      ? intl.formatMessage({ id: 'Moves to your folder when it finishes', defaultMessage: 'Moves to your folder when it finishes' })
      : intl.formatMessage({ id: 'Moves to {folder} when it finishes', defaultMessage: 'Moves to {folder} when it finishes' }, { folder: folderName })
  }
  return folderName === undefined
    ? intl.formatMessage({ id: 'Waiting for access to your folder', defaultMessage: 'Waiting for access to your folder' })
    : intl.formatMessage({ id: 'Waiting for access to {folder}', defaultMessage: 'Waiting for access to {folder}' }, { folder: folderName })
}
