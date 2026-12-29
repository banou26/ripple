// Reads go through the worker, which holds the OPFS access handles, so an export never contends with the seeding lock.

import { showSaveFilePicker } from '@banou/ponyfill'

import type { TorrentClient } from './client'
import type { TorrentFile } from './types'

import { intl } from '../i18n'
import { magnetInfoHash, sameInfoHash } from './magnet'
import { contentFiles } from './types'
import type { Sink } from './stream-download'
import { openStreamSink } from './stream-download'
import { writeZip } from './zip'
import { askBeforeLeaving } from '../utils/ask-before-leaving'
import { isFramed } from '../utils/framed'
import { saveWork } from '../utils/page-work'

const CHUNK = 8 * 1024 * 1024
/** Firefox lists a download only once it has bytes, and a whole chunk of a slow one takes a minute. */
const FIRST_CHUNK = 256 * 1024

/** For real failures only. A piece that has not come yet is none: a save waits for it as long as the person lets it. */
const READ_ATTEMPTS = 4
const RETRY_BACKOFF_MS = 1_000

/** How often a save looks for its torrent in an engine that took over, a second apart, before it gives up. */
const NEXT_ENGINE_LOOKS = 60

/** For the last arm of `openSink`, which holds the whole file in memory. */
const MAX_BUFFERED_BYTES = 1024 * 1024 * 1024

export const isSaveCancelled = (error: unknown): boolean =>
  (error as { name?: string })?.name === 'AbortError'

/** A save that cannot start here, or cannot go on. The message is fit to show someone. */
export class DownloadUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DownloadUnavailableError'
  }
}

const triggerAnchorDownload = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

type SinkRequest = {
  /** Advertised to the browser as Content-Length. 0 where it is not known exactly, as for a zip. */
  contentLength?: number
  /** What the in-memory arm would have to hold. */
  totalBytes?: number
  streamOnly?: boolean
  /** Told when the browser ends the download, while the save waits for its next bytes. */
  onFailure?: (error: Error) => void
}

/**
 * Call it synchronously from the click handler: the service worker's arm and the picker both spend the click's
 * activation. The worker comes first, so the download is the browser's own, and its controller is checked without an
 * await, so that a page with none (a first load, a dev server) still has the activation for the picker.
 */
const openSink = async (baseName: string, { contentLength = 0, totalBytes = 0, streamOnly = false, onFailure }: SinkRequest = {}): Promise<Sink> => {
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
    const streamed = await openStreamSink(baseName, contentLength, onFailure)
    if (streamed) return streamed
  }
  if (streamOnly) throw new DOMException('The service worker cannot take this save', 'AbortError')

  // The ponyfill refuses before it calls the platform. Chrome has `showSaveFilePicker` in a cross-origin frame too and
  // refuses at the call, which burns part of the activation the arm below needs.
  try {
    const handle = await showSaveFilePicker({ suggestedName: baseName })
    const writable = await handle.createWritable()
    return {
      // no chunk is over a SharedArrayBuffer, which the type excludes
      write: (c) => writable.write(c as Uint8Array<ArrayBuffer>),
      close: () => writable.close(),
      abort: () => writable.abort?.().catch(() => {}),
    }
  } catch (error) {
    // anything else is a refused picker (the ponyfill's is a `NotAllowedError`), and the arm below still works
    if (isSaveCancelled(error)) throw error
  }

  if (totalBytes > MAX_BUFFERED_BYTES) {
    throw new DownloadUnavailableError(
      intl.formatMessage({ id: 'This file is too large to save here.', defaultMessage: 'This file is too large to save here.' }),
    )
  }

  const parts: Uint8Array[] = []
  return {
    // copied, since the caller may still own the view
    write: async (c) => { parts.push(c.slice()) },
    close: async () => triggerAnchorDownload(new Blob(parts as BlobPart[]), baseName),
    abort: async () => {},
  }
}

export type SaveOptions = {
  /** The viewer this export reads as. Without one the engine plans nothing ahead, and the save crawls chunk by chunk. */
  viewer?: string
  signal?: AbortSignal
  /**
   * For a save nobody clicked: only the service worker's arm, since the others need a click. When the worker cannot take
   * it, the save ends as cancelled, so nothing is reported.
   */
  streamOnly?: boolean
}

const abortError = (signal?: AbortSignal) =>
  signal?.reason ?? new DOMException('Aborted', 'AbortError')

/** `until` takes the listener off once the race is decided: one is built per attempt per chunk, all on one signal. */
const untilAborted = (signal: AbortSignal, until: AbortSignal) =>
  new Promise<never>((_, reject) => {
    if (signal.aborted) { reject(abortError(signal)); return }
    signal.addEventListener('abort', () => reject(abortError(signal)), { once: true, signal: until })
  })

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(abortError(signal)) }
    if (signal?.aborted) { clearTimeout(timer); reject(abortError(signal)); return }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * A save's torrent, under the number that the engine of the moment has for it. The next engine may give that number to
 * another torrent, whose bytes would then finish the file, so the torrent is found again by its info hash.
 */
const followTorrent = (client: TorrentClient, handle: number | string) => {
  // null from the end of an engine until the next one has listed the torrent with its files
  let current = typeof handle === 'number' ? handle : null
  let infoHash = typeof handle === 'string' ? handle : null
  const offReset = client.onEngineReset(() => { current = null })
  // called at once with what the engine listed last
  const offState = client.onState((torrents) => {
    infoHash ??= magnetInfoHash(torrents.find((torrent) => torrent.handle === current)?.magnet ?? '')
    current = torrents.find((torrent) => torrent.files && sameInfoHash(magnetInfoHash(torrent.magnet), infoHash))?.handle ?? current
  })
  // no engine that has listed its torrents gave this number, so the next one's would be another torrent
  if (!infoHash) current = null
  return {
    is: (number: number) => current === number,
    number: async (signal?: AbortSignal): Promise<number> => {
      for (let looks = 0; current === null; looks++) {
        if (looks === NEXT_ENGINE_LOOKS) {
          throw new DownloadUnavailableError(
            intl.formatMessage({ id: 'The download stopped. Start it again.', defaultMessage: 'The download stopped. Start it again.' }),
          )
        }
        await sleep(RETRY_BACKOFF_MS, signal)
      }
      return current
    },
    stop: () => { offReset(); offState() },
  }
}
type FollowedTorrent = ReturnType<typeof followTorrent>

const readChunk = async (
  client: TorrentClient,
  torrent: FollowedTorrent,
  fileIndex: number,
  offset: number,
  len: number,
  { viewer, signal }: SaveOptions,
  prioritize = true,
): Promise<Uint8Array> => {
  let last: unknown
  for (let failed = 0; failed < READ_ATTEMPTS;) {
    if (signal?.aborted) throw abortError(signal)
    if (last) await sleep(RETRY_BACKOFF_MS * Math.max(1, failed), signal)
    const handle = await torrent.number(signal)
    try {
      // the signal goes into the read: a read only abandoned here is retried in the worker, and claims the file again
      const read = client.read(handle, fileIndex, offset, len, prioritize, viewer, signal)
      // it may lose the race below, and its rejection must not go unhandled
      read.catch(() => {})
      const settled = new AbortController()
      const chunk = signal
        ? await Promise.race([read, untilAborted(signal, settled.signal)]).finally(() => settled.abort())
        : await read
      // a browser given fewer bytes than the Content-Length waits for the rest forever
      if (chunk.length !== len) throw new Error(`short read: ${chunk.length}/${len} at ${offset}`)
      return chunk
    } catch (error) {
      if (isSaveCancelled(error)) throw error
      last = error
      // one that its engine left unanswered is asked of the next
      if (torrent.is(handle) && !/did not arrive/.test(String(error))) failed++
    }
  }
  throw last instanceof Error
    ? new Error(intl.formatMessage({
      id: 'could not read {len} bytes at {offset} of file {fileIndex}: {reason}',
      defaultMessage: 'could not read {len} bytes at {offset} of file {fileIndex}: {reason}',
    }, { len, offset, fileIndex, reason: last.message }))
    : last
}

/** The browser asks before the tab closes meanwhile, but not in a frame, whose closing is up to the page around it. */
const saveOf = (
  client: TorrentClient,
  handle: number | string,
  options: SaveOptions,
  save: (options: SaveOptions, torrent: FollowedTorrent, end: (reason: Error) => void) => Promise<void>,
) =>
  saveWork(async () => {
    const ended = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, ended.signal]) : ended.signal
    const torrent = followTorrent(client, handle)
    const stopAsking = isFramed() ? () => {} : askBeforeLeaving()
    try { await save({ ...options, signal }, torrent, (reason) => ended.abort(reason)) } finally { torrent.stop(); stopAsking() }
  })

/** Permission can outlast an engine. Resolve the hash at read time and never fetch a piece for a backup. */
export const withSavedFiles = (
  client: TorrentClient,
  hash: string,
  signal: AbortSignal,
  save: (read: (index: number, offset: number, length: number) => Promise<Uint8Array>) => Promise<void>,
) => saveOf(client, hash, { signal }, (options, torrent) =>
  save((index, offset, length) => readChunk(client, torrent, index, offset, length, options, false)))

export type SaveEntry = {
  /** The engine's file index, never a position in a filtered list: that would save the wrong files. */
  index: number
  path: string
  size: number
}

export const saveTorrentFileToDisk = async (
  client: TorrentClient,
  handle: number,
  fileIndex: number,
  filePath: string,
  fileBytes: number,
  onProgress?: (fraction: number) => void,
  given: SaveOptions = {},
): Promise<void> => saveOf(client, handle, given, async (options, torrent, end) => {
  const baseName = filePath.split('/').pop() || 'download'
  const sink = await openSink(baseName, { contentLength: fileBytes, totalBytes: fileBytes, streamOnly: options.streamOnly, onFailure: end })
  try {
    for (let offset = 0, len = 0; offset < fileBytes; offset += len) {
      len = Math.min(offset ? CHUNK : FIRST_CHUNK, fileBytes - offset)
      const chunk = await readChunk(client, torrent, fileIndex, offset, len, options)
      await sink.write(chunk)
      onProgress?.((offset + len) / fileBytes)
    }
    await sink.close()
  } catch (e) {
    await sink.abort()
    throw e
  }
})

export const saveTorrentEntriesAsZipToDisk = async (
  client: TorrentClient,
  handle: number,
  zipName: string,
  entries: SaveEntry[],
  onProgress?: (fraction: number) => void,
  given: SaveOptions = {},
): Promise<void> => saveOf(client, handle, given, async (options, torrent, end) => {
  const baseName = (zipName.replace(/[/\\]/g, '_') || 'torrent') + '.zip'
  const totalBytes = entries.reduce((n, e) => n + e.size, 0)
  // no contentLength: a zip's is unknown until its central directory is written
  const sink = await openSink(baseName, { totalBytes, streamOnly: options.streamOnly, onFailure: end })
  try {
    await writeZip(
      entries.map((entry) => ({
        path: entry.path,
        size: entry.size,
        read: (offset: number, len: number) => readChunk(client, torrent, entry.index, offset, len, options),
      })),
      sink.write,
      onProgress,
    )
    await sink.close()
  } catch (e) {
    await sink.abort()
    throw e
  }
})

export const saveTorrentAsZipToDisk = async (
  client: TorrentClient,
  handle: number,
  torrentName: string,
  files: TorrentFile[],
  onProgress?: (fraction: number) => void,
  options: SaveOptions = {},
): Promise<void> =>
  saveTorrentEntriesAsZipToDisk(
    client,
    handle,
    torrentName,
    // without the pads: a `.pad` folder of zeros is nothing anybody asked for
    contentFiles(files).map((f) => ({ index: f.index, path: f.name, size: f.size })),
    onProgress,
    options,
  )
