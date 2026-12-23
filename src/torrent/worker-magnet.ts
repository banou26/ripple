import { TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import { hexInfoHash } from './magnet'
import { cacheSavePathFor } from './library'
import { buildTorrentFile, infoFromResume, magnetExtras } from './torrent-export'
import { handles, magnetByHandle, infoHashByHandle, addFailed, addMagnet, handleOf } from './worker-state'

/**
 * The magnets a page asks a person about, by hex infohash. A `reader` is a torrent that only fetches metadata: it is in
 * the session and never tracked, so no list, state, save or budget has it.
 */
type Reading = { until: number, file?: Promise<Uint8Array | null>, reader?: number }
export const reading = new Map<string, Reading>()
// longer than the page waits for one answer, as it asks again for as long as its question is open
export const READ_LEASE_MS = 130_000

/** Before every add: the engine holds one torrent per hash, so it would get the reader, which asks for no piece. */
export const dropReader = (live: Session, ih: string | null | undefined) => {
  const read = ih ? reading.get(hexInfoHash(ih)) : undefined
  if (read?.reader === undefined) return
  // deletes no files: a reader writes none, and the player may be copying the same film to its path
  live.removeTorrent(read.reader)
  delete read.reader
}

const fetchFile = async (live: Session, magnet: string, ih: string, read: Reading): Promise<Uint8Array | null> => {
  try {
    while (Date.now() < read.until) {
      const h = handleOf(ih) ?? read.reader
      if (h !== undefined) {
        const info = live.files(h) && await live.saveResumeData(h).then(infoFromResume, () => null)
        if (info) return buildTorrentFile(info, magnetExtras(magnetByHandle.get(h) || magnet))
      // a .torrent just added has no hash here yet, and may be this one
      } else if (handles.every((x) => infoHashByHandle.has(x))) {
        const added = addMagnet(live, magnet, cacheSavePathFor(ih))
        if (addFailed(added)) return null
        read.reader = added
        // out of the engine's queue too, which would hold it behind the downloads that run
        live.setFlags(added, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode | TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged)
      }
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error('nobody has sent its files yet')
  } finally {
    dropReader(live, ih)
    reading.delete(ih)
  }
}

/** The .torrent of a magnet, null for one the engine refuses. A torrent that runs is only looked at, never changed. */
export const readMagnet = (live: Session, magnet: string, ih: string): Promise<Uint8Array | null> => {
  const read: Reading = reading.get(ih) ?? { until: 0 }
  read.until = Date.now() + READ_LEASE_MS
  reading.set(ih, read)
  return read.file ??= fetchFile(live, magnet, ih, read)
}
