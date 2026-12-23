import type { HashedContent } from './hash-pieces'
import type { PickedFile, SourceRef } from './walk-source'
import type { TorrentFormat, TorrentPlan } from './make-torrent'
import type { ShareSubject } from './torrent-file'

import {
  compareSourceFiles,
  contentFiles,
  encodeInfo,
  encodeTorrentWithInfo,
  hasV1,
  hasV2,
  infoHashOf,
  infoHashV2Of,
  isValidPieceLength,
  magnetFor,
  plan,
} from './make-torrent'
import { intl } from '../i18n'
import { enginePart, readTorrentFile } from './torrent-file'

/** What the dialog offers. With none, a torrent is found only through the DHT. */
export const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
]

/** `created by` and `creation date` are left out on purpose: they tell about the person and the moment, not the files. */
export type CreateOptions = {
  name: string
  trackers: string[]
  webSeeds?: string[]
  comment?: string
  /** A private tracker's tag. It is inside the info dict, so another value gives another infohash. */
  source?: string
  pieceLength?: number
  /** v1 by default: most clients have not implemented BEP 52, and a v2-only torrent is invisible to them. */
  format?: TorrentFormat
  /** Refused without a tracker, since it turns off every other way to find peers. */
  private: boolean
}

export const optionsError = (
  { name, trackers, webSeeds = [], private: isPrivate, pieceLength, format = 'v1' }: CreateOptions,
): string | null => {
  if (format !== 'v1' && format !== 'hybrid' && format !== 'v2') {
    return intl.formatMessage({ id: '{format} is not a torrent format', defaultMessage: '{format} is not a torrent format' }, { format: String(format) })
  }
  const clean = trackers.map((url) => url.trim()).filter(Boolean)
  if (!name.trim()) return intl.formatMessage({ id: 'Give the torrent a name', defaultMessage: 'Give the torrent a name' })
  if (name.includes('/')) return intl.formatMessage({ id: 'A torrent name cannot contain a slash', defaultMessage: 'A torrent name cannot contain a slash' })
  if (isPrivate && !clean.length) return intl.formatMessage({ id: 'A private torrent needs at least one tracker', defaultMessage: 'A private torrent needs at least one tracker' })
  for (const url of clean) {
    // libtorrent drops a tracker with no scheme without saying so
    if (!/^(https?|udp|ws|wss):\/\/[^\s/]+/.test(url)) {
      return intl.formatMessage({ id: '{url} is not a tracker address', defaultMessage: '{url} is not a tracker address' }, { url })
    }
  }
  for (const url of webSeeds.map((u) => u.trim()).filter(Boolean)) {
    if (!/^https?:\/\/[^\s/]+/.test(url)) {
      return intl.formatMessage({
        id: '{url} is not a web seed address: it has to be http or https',
        defaultMessage: '{url} is not a web seed address: it has to be http or https',
      }, { url })
    }
  }
  if (pieceLength !== undefined && !isValidPieceLength(pieceLength)) {
    return intl.formatMessage({ id: 'That piece size is not one a torrent can use', defaultMessage: 'That piece size is not one a torrent can use' })
  }
  return null
}

/**
 * BEP 19: a multi-file torrent's url names a directory and needs its trailing slash, a single file's names the file and
 * must not have one. With the wrong one the web seed silently gives nothing.
 */
export const normalizeWebSeeds = (urls: string[], single: boolean): string[] =>
  urls
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url) => (single ? url.replace(/\/+$/, '') : url.endsWith('/') ? url : url + '/'))

export type Built = {
  /** What the library and the save paths key on: the v1 hash, or the v2 one for a v2-only torrent. */
  infoHash: string
  /** 64 hex characters, with no multihash prefix. */
  infoHashV2?: string
  format: TorrentFormat
  magnet: string
  bytes: Uint8Array
  plan: TorrentPlan
  /** By the engine's file index, `null` at each pad: without them, reads past the first pad would get another file. */
  handles: (SourceRef | null)[]
  /** Without the pads. */
  files: { name: string, size: number }[]
}

/** Reads the finished bytes back through the decoder, and throws when a hash, the name or the size differs. */
export const buildTorrent = async (
  { picked, hashed, options, single }:
  { picked: PickedFile[], hashed: HashedContent, options: CreateOptions, single: boolean },
): Promise<Built> => {
  const format = options.format ?? 'v1'
  const built = plan({
    name: options.name,
    files: picked.map(({ path, size }) => ({ path, size })),
    single,
    pieceLength: options.pieceLength,
    format,
  })
  const trackers = options.trackers.map((url) => url.trim()).filter(Boolean)
  const request = {
    plan: built,
    pieces: hashed.pieces,
    fileHashes: hashed.fileHashes,
    trackers,
    webSeeds: normalizeWebSeeds(options.webSeeds ?? [], single),
    private: options.private,
    source: options.source,
    comment: options.comment,
  }
  // encoded once, then hashed and embedded: a second encoding that missed `source` would not match the infohash
  const info = encodeInfo(request)
  const v1 = hasV1(format) ? await infoHashOf(info) : undefined
  const v2 = hasV2(format) ? await infoHashV2Of(info) : undefined
  const infoHash = v1 ?? v2!
  const bytes = encodeTorrentWithInfo(request, info)

  const read = await readTorrentFile(bytes)
  if (!read) throw new Error('the torrent that was just built could not be read back')
  for (const [label, hash, urn] of [['v1', v1, 'btih:'], ['v2', v2, 'btmh:1220']] as const) {
    if (hash && !read.magnet.includes(`xt=urn:${urn}${hash}`)) {
      throw new Error(`the built torrent reads back with a different ${label} hash: ${read.magnet.slice(0, 90)} against ${hash}`)
    }
  }
  if (read.name !== enginePart(built.name)) throw new Error(`the built torrent reads back named ${read.name}`)
  if (read.size !== built.totalBytes) {
    throw new Error(`the built torrent reads back as ${read.size} bytes rather than ${built.totalBytes}`)
  }

  // in the torrent's order and not the walk's: `plan()` sorts, and reads are by the torrent's file index
  const byPath = new Map(picked.map((file) => [file.path.join('/'), file]))
  const handles = built.files.map((file) => {
    if (file.pad) return null
    const match = byPath.get(file.path.join('/'))
    if (!match) throw new Error(`no handle for ${file.path.join('/')}`)
    return match.handle
  })

  return {
    infoHash,
    infoHashV2: v2,
    format,
    magnet: magnetFor({ infoHash: v1, infoHashV2: v2, name: built.name, trackers }),
    bytes,
    plan: built,
    handles,
    files: contentFiles(built).map((file) => ({ name: [built.name, ...file.path].join('/'), size: file.size })),
  }
}

/**
 * `Built.handles` again on a later load, for a folder that may have changed since. A file that was renamed is found by its
 * size, and what else the folder holds is left out. Only the engine's check says whether the bytes are still the torrent's.
 */
export const handlesFor = (torrent: ShareSubject, picked: PickedFile[]): (SourceRef | null)[] => {
  const root = `${torrent.name}/`
  const byPath = new Map(picked.map((file) => [file.path.map(enginePart).join('/'), file]))
  const handles = Array<SourceRef | null>(torrent.fileCount).fill(null)
  const renamed = (torrent.files ?? []).filter(({ name, size, index }) => {
    const path = name.startsWith(root) ? name.slice(root.length) : name
    const file = byPath.get(path)
    if (file?.size !== size) return true
    handles[index] = file.handle
    byPath.delete(path)
    return false
  })
  const bySize = Map.groupBy([...byPath.values()].sort(compareSourceFiles), (file) => file.size)
  for (const { name, size, index } of renamed) {
    const file = bySize.get(size)?.shift()
    // an empty one is never read
    if (!file && size) throw new Error(`${name} is no longer there`)
    handles[index] = file?.handle ?? null
  }
  return handles
}
