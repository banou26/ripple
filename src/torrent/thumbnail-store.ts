// No read here may re-plan piece priorities: `client.read` with `prioritize` false fails at once with 'not downloaded'
// when the bytes are not on disk, and is asked only for ranges the bitfield shows.

import { del, getMany, set } from 'idb-keyval'
import { makeThumbnailer } from 'libav-wasm'

import type { TorrentClient } from './client'
import type { TorrentSnapshot } from './worker'
import type { Keyframe, ThumbnailSource } from './thumbnail'

import { downloadedByteRanges } from './downloaded-ranges'
import { thumbnailKey as key } from './library'
import { magnetInfoHash } from './magnet'
import { downloadedFraction, isImage, pickThumbnailSource, rangeIsDownloaded, readableKeyframes } from './thumbnail'

const MIN_HEAD_BYTES = 512 * 1024
/** How much more of the file it takes for another attempt, or a bad one would reopen libav at every state, 500 ms. */
const RETRY_AFTER_FRACTION = 0.05
/**
 * A frame from before this second is black or a studio's card while the film is still coming: an .mkv lists its
 * keyframes at its end, and names only the first one or two until that end is there.
 */
const CARD_SECONDS = 30

type Entry = {
  url: string | null
  /** The download fraction at the last attempt. */
  triedAt: number
  loading: boolean
}

const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
const queue: (() => Promise<void>)[] = []
const batches = new Set<Set<string>>()
let running = false

const announce = () => listeners.forEach((listener) => listener())

/** One at a time, since each job starts a libav worker. */
const pump = async () => {
  if (running) return
  running = true
  try {
    while (queue.length) await queue.shift()?.()
  } finally {
    running = false
  }
}

export const subscribeThumbnails = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const thumbnailFor = (infoHash: string | undefined): string | null =>
  (infoHash ? entries.get(infoHash)?.url ?? null : null)

/** A removal during a disk or account read drops the key from every batch still in flight. */
export const withThumbnailBatch = async (hashes: string[], work: (kept: ReadonlySet<string>) => Promise<void>) => {
  const kept = new Set(hashes)
  batches.add(kept)
  try {
    await work(kept)
  } finally {
    batches.delete(kept)
  }
}

export const forgetThumbnail = async (infoHash: string) => {
  const entry = entries.get(infoHash)
  if (entry?.url) URL.revokeObjectURL(entry.url)
  entries.delete(infoHash)
  for (const kept of batches) kept.delete(infoHash)
  announce()
  await del(key(infoHash)).catch(() => {})
}

/**
 * For when the engine is replaced: the next one numbers its torrents anew, so a job begun with an old number could end
 * with another film's picture.
 */
export const restartThumbnails = () => {
  queue.length = 0
  for (const [infoHash, { url }] of entries) if (!url) entries.delete(infoHash)
}

const remember = (infoHash: string, blob: Blob | null, fraction: number) => {
  const previous = entries.get(infoHash)
  if (previous?.url) URL.revokeObjectURL(previous.url)
  entries.set(infoHash, {
    url: blob ? URL.createObjectURL(blob) : null,
    triedAt: fraction,
    loading: false,
  })
  announce()
}

/**
 * `prioritize` defaults to true, which would re-anchor the stream window and pull the swarm away from what a viewer
 * waits for. No viewer id either, since it would add a claim to the plan.
 */
const readerFor = (client: TorrentClient, handle: number, source: ThumbnailSource, ranges: () => [number, number][]) =>
  async (offset: number, size: number): Promise<ArrayBuffer> => {
    const end = Math.min(offset + size, source.size)
    if (end <= offset) return new ArrayBuffer(0)
    // checked here too, since most of libav's probes miss in a partial file and would each cost a round trip
    if (!rangeIsDownloaded(ranges(), offset, end)) throw new Error('not downloaded')
    const bytes = await client.read(handle, source.index, offset, end - offset, false)
    // libav takes ownership of the buffer, so nothing else may hold it
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer as ArrayBuffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

export type LibavPaths = { publicPath: string, workerUrl: string }

const frameFromVideo = async (
  client: TorrentClient,
  handle: number,
  source: ThumbnailSource,
  ranges: () => [number, number][],
  paths: LibavPaths,
): Promise<Blob | null> => {
  const thumbnailer = await makeThumbnailer({
    publicPath: paths.publicPath,
    workerUrl: paths.workerUrl,
    read: readerFor(client, handle, source, ranges),
    length: source.size,
  })
  try {
    const info = await thumbnailer.init()
    const keyframes: Keyframe[] = info.indexes.map((index) => ({ timestamp: index.timestamp, pos: index.pos }))
    const candidates = readableKeyframes(keyframes, ranges(), source.size)
    if ((candidates[0] ?? 0) < CARD_SECONDS && !rangeIsDownloaded(ranges(), 0, source.size)) return null
    // with no readable index, a demuxer can usually still seek to 0
    for (const timestamp of candidates.length ? candidates : [0]) {
      try {
        const png = await thumbnailer.readKeyframe(timestamp)
        if (png.byteLength) return new Blob([png], { type: 'image/png' })
      } catch {
        // a listed keyframe can still fail to decode
      }
    }
    return null
  } finally {
    await thumbnailer.destroy().catch(() => {})
  }
}

const imageBlob = async (
  client: TorrentClient,
  handle: number,
  source: ThumbnailSource,
  ranges: () => [number, number][],
): Promise<Blob | null> => {
  if (!rangeIsDownloaded(ranges(), 0, source.size)) return null
  const read = readerFor(client, handle, source, ranges)
  const bytes = await read(0, source.size)
  if (!bytes.byteLength) return null
  // typed, since a blob URL serves its blob's type; an <img> sniffs it, stricter places do not
  return new Blob([bytes], { type: mimeFor(source.name) })
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
}

const mimeFor = (name: string) => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

const THUMB_WIDTH = 320

/** At 320px webp a 1143x486 poster went from 46 kB to 6 kB. Any failure keeps the original. */
export const shrinkThumbnail = async (blob: Blob): Promise<Blob> => {
  try {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return blob
    const bitmap = await createImageBitmap(blob)
    try {
      const scale = Math.min(1, THUMB_WIDTH / bitmap.width)
      if (scale === 1 && blob.size <= 64 * 1024) return blob
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)))
      const context = canvas.getContext('2d')
      if (!context) return blob
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const out = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 })
      // without webp encoding the browser returns a png, which can be larger
      return out.size < blob.size ? out : blob
    } finally {
      bitmap.close()
    }
  } catch {
    return blob
  }
}

type Job = {
  infoHash: string
  handle: number
  source: ThumbnailSource
  ranges: () => [number, number][]
  pending: Entry
}

const run = async (client: TorrentClient, paths: LibavPaths, job: Job) => {
  // A removal, engine change or picture from another device retires the job even if the hash is added again.
  if (entries.get(job.infoHash) !== job.pending) return
  const make = async () => {
    const raw = job.source.kind === 'image'
      ? await imageBlob(client, job.handle, job.source, job.ranges)
      : await frameFromVideo(client, job.handle, job.source, job.ranges, paths)
    return raw && shrinkThumbnail(raw)
  }
  const blob = await make().catch(() => null)
  if (entries.get(job.infoHash) !== job.pending) return
  remember(job.infoHash, blob, job.pending.triedAt)
  // a miss is not cached: the bytes are usually just not there yet
  if (blob) await set(key(job.infoHash), blob).catch(() => {})
}

/** Called at every state, so nothing here may cost anything before the bytes exist. */
export const considerThumbnails = (
  client: TorrentClient,
  snapshots: TorrentSnapshot[],
  paths: LibavPaths,
  /** Which file indices may be the picture. Absent means any. */
  eligible?: (index: number) => boolean,
) => {
  for (const snapshot of snapshots) {
    const infoHash = magnetInfoHash(snapshot.magnet)
    if (!infoHash || !snapshot.files) continue
    const entry = entries.get(infoHash)
    if (entry?.loading || entry?.url || (entry && entry.triedAt >= 1)) continue

    const files = snapshot.files.files.map((file, index) => ({ name: file.path, size: file.size, index, pad: file.pad }))
    // an image nobody fetches, as beside the one film watched out of its pack, leaves the picture to the film
    const fetching = !snapshot.ephemeral && snapshot.status?.state === 3
    const source = pickThumbnailSource(files, eligible ?? ((index) => {
      const file = files[index]
      return !!file && (fetching || !isImage(file.name) || rangeIsDownloaded(downloadedByteRanges(snapshot, index), 0, file.size))
    }))
    if (!source) continue

    const ranges = downloadedByteRanges(snapshot, source.index)
    const fraction = downloadedFraction(ranges, source.size)

    if (entry && fraction < Math.min(1, entry.triedAt + RETRY_AFTER_FRACTION)) continue

    const enough = source.kind === 'image'
      ? rangeIsDownloaded(ranges, 0, source.size)
      : rangeIsDownloaded(ranges, 0, Math.min(MIN_HEAD_BYTES, source.size))
    if (!enough) continue

    const pending = { url: null, triedAt: fraction, loading: true }
    entries.set(infoHash, pending)
    const handle = snapshot.handle
    queue.push(() => run(client, paths, { infoHash, handle, source, ranges: () => ranges, pending }))
  }
  void pump()
}

export const saveCustomThumbnail = async (cacheKey: string, blob: Blob): Promise<Blob> => {
  const shrunk = await shrinkThumbnail(blob)
  remember(cacheKey, shrunk, 1)
  await set(key(cacheKey), shrunk).catch(() => {})
  return shrunk
}

export const loadCachedThumbnails = async (infoHashes: string[]) => {
  const asked = infoHashes.filter((infoHash) => !thumbnailFor(infoHash))
  if (!asked.length) return
  await withThumbnailBatch(asked, async (kept) => {
    const blobs = await getMany<Blob | undefined>(asked.map(key)).catch(() => [])
    for (const [i, infoHash] of asked.entries()) {
      const blob = blobs[i]
      if (blob && kept.has(infoHash) && !thumbnailFor(infoHash)) {
        entries.set(infoHash, { url: URL.createObjectURL(blob), triedAt: 1, loading: false })
      }
    }
    announce()
  })
}
