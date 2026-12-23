import { get } from 'idb-keyval'

import { decode, infoRange, isPrivateTorrent, readTorrentFile, saysPrivate } from './torrent-file'
import { magnetParam, magnetParams } from './magnet'
import { resumeKey, torrentKey } from './library'
import { bencode, raw } from './make-torrent'

/** The info dictionary goes in as raw bytes: the infohash is over them, and re-encoding could name another torrent. */
export const buildTorrentFile = (
  info: Uint8Array,
  { trackers = [], webSeeds = [] }: { trackers?: string[], webSeeds?: string[] } = {},
): Uint8Array => bencode({
  announce: trackers[0],
  'announce-list': trackers.length ? trackers.map((tracker) => [tracker]) : undefined,
  info: raw(info),
  'url-list': webSeeds.length ? webSeeds : undefined,
})

export const magnetExtras = (magnet: string): { trackers: string[], webSeeds: string[] } => ({
  trackers: magnetParams(magnet, 'tr'),
  webSeeds: magnetParams(magnet, 'ws'),
})

/** Null for a blob written before the metadata arrived, which has no `info` key. */
export const infoFromResume = (resume: Uint8Array): Uint8Array | null => {
  const found = infoRange(resume)
  if (!found) return null
  const [start, end] = found
  // copied: the source may sit on a SharedArrayBuffer (ripple is cross-origin isolated), and a view over one is refused
  return new Uint8Array(resume.slice(start, end))
}

export const resumeHasPrivateInfo = (resume: Uint8Array): boolean => {
  try {
    const raw = infoFromResume(resume)
    if (!raw) return false
    const [decoded] = decode(raw, 0)
    return decoded instanceof Map && saysPrivate(decoded)
  } catch {
    return false
  }
}

const keptTorrentFile = async (infoHash: string): Promise<Uint8Array | null> => {
  const bytes = await get<Uint8Array>(torrentKey(infoHash)).catch(() => undefined)
  return bytes?.byteLength ? bytes : null
}

/**
 * The magnet a library torrent is copied and shared as. A `.torrent` add's stored magnet is its `xt` alone, so the kept
 * file gives the name and the trackers. A fuller one is a magnet add's own and goes out as it was added, since the file
 * built from it may lack something.
 */
export const shareableMagnet = async (
  { infoHash, magnet }: { infoHash?: string, magnet?: string },
): Promise<string | undefined> => {
  if (!magnet || !infoHash) return magnet
  if (magnetParam(magnet, 'dn') || magnetParams(magnet, 'tr').length) return magnet
  const kept = await keptTorrentFile(infoHash)
  return (kept && (await readTorrentFile(kept))?.magnet) || magnet
}

/** False also means not known: a torrent with no file kept here yet cannot say. */
export const knownPrivate = async (infoHash: string | undefined): Promise<boolean> => {
  const kept = infoHash ? await keptTorrentFile(infoHash) : null
  return !!kept && isPrivateTorrent(kept)
}

/** `magnet` is null for a torrent known to be private. `kept` false: no file is here yet, so it may change. */
export const magnetToCopy = async (
  { infoHash, magnet, private: isPrivate }: { infoHash?: string, magnet?: string, private?: boolean },
): Promise<{ magnet: string | undefined | null, kept: boolean }> => {
  if (isPrivate === true) return { magnet: null, kept: true }
  const kept = infoHash ? await keptTorrentFile(infoHash) : null
  if (!kept) return { magnet, kept: false }
  return { magnet: isPrivateTorrent(kept) ? null : await shareableMagnet({ infoHash, magnet }), kept: true }
}

const FLUSH_TIMEOUT_MS = 5_000
const FLUSH_POLL_MS = 200

/**
 * The kept file where there is one, since it has its own trackers and web seeds, else one rebuilt from the resume blob
 * and the magnet. The worker writes blobs on its own schedule, so a missing one is asked for with `flush` and waited for.
 * Null when the metadata has not arrived.
 */
export const torrentFileFor = async (
  { infoHash, magnet, flush, now = () => Date.now(), wait = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: {
    infoHash: string
    magnet: string
    flush: () => void
    now?: () => number
    wait?: (ms: number) => Promise<unknown>
  },
): Promise<Uint8Array | null> => {
  const kept = await keptTorrentFile(infoHash)
  if (kept) return kept

  const read = async (): Promise<Uint8Array | null> => {
    const blob = await get<Uint8Array>(resumeKey(infoHash)).catch(() => undefined)
    return blob ? infoFromResume(blob) : null
  }

  let info = await read()
  if (!info) {
    flush()
    const until = now() + FLUSH_TIMEOUT_MS
    while (!info && now() < until) {
      await wait(FLUSH_POLL_MS)
      info = await read()
    }
  }
  return info ? buildTorrentFile(info, magnetExtras(magnet)) : null
}

export type SaveResult = 'saved' | 'no-metadata' | 'failed'

export const saveTorrentFile = async (
  { infoHash, magnet, name, flush }: { infoHash: string, magnet: string, name: string, flush: () => void },
): Promise<SaveResult> => {
  try {
    const bytes = await torrentFileFor({ infoHash, magnet, flush })
    if (!bytes) return 'no-metadata'

    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/x-bittorrent' }))
    const link = document.createElement('a')
    link.href = url
    // the name comes off a magnet somebody else wrote, and a `dn` of `../../x` must not choose the directory
    link.download = `${name.replace(/[/\\]/g, '_')}.torrent`
    document.body.appendChild(link)
    link.click()
    link.remove()
    // not in this task: it would race the navigation the click started, and the download silently never arrives
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
    return 'saved'
  } catch {
    return 'failed'
  }
}
