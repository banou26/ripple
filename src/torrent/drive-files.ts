import type { DriveFiles, SaveRefusal, SaveResult } from '@banou/drive'
import type { TorrentClient } from './client'
import type { Torrent, TorrentFile } from './types'

import { get } from 'idb-keyval'

import { heldShare } from './downloaded-ranges'
import { torrentKey } from './library'
import { withSavedFiles } from './save-file'
import { isOwnContent } from './save-location'
import { decode } from './torrent-file'
import { chosenFiles, finished } from './types'

export type Receipt = Extract<SaveResult, { id: string }> & { href?: string, folderHref?: string }
// A stopped or deleted file waits for an explicit save, even after a reload.
export type Copies = Record<number, Receipt | null>
export type DriveSelection = { hash: string, files: TorrentFile[], addedAt?: number }

export const driveSelection = (t: Torrent, index?: number): DriveSelection | undefined => {
  // An engine snapshot can arrive before the library says whether this is a temporary download.
  if (!t.infoHash || t.ephemeral !== false || isOwnContent(t) || !t.bitfield) return
  if (!finished(t) && (index === undefined || !['paused', 'downloading', 'waiting', 'queued'].includes(t.state))) return
  const one = index === undefined ? undefined : t.files?.[index]
  if (index !== undefined && (!one || one.pad || one.index !== index || (t.wantedFiles && !t.wantedFiles.includes(index)))) return
  const files = one ? [one] : chosenFiles(t)
  const field = t.bitfield
  if (!files.length || files.some((f) => f.offset === undefined || heldShare(field, { offset: f.offset, size: f.size }) !== 1)) return
  return { hash: t.infoHash, files, addedAt: t.addedAt }
}

export const remainingFiles = ({ hash, files, addedAt }: DriveSelection, copies: Copies = {}, automatic = false): DriveSelection => ({
  hash, addedAt,
  files: files.filter(({ index }) => automatic ? copies[index] === undefined : !copies[index]),
})

export const savedTarget = ({ files }: DriveSelection, copies: Copies = {}) => {
  const first = copies[files[0]?.index ?? -1]
  if (!first || !files.every(({ index }) => copies[index])) return
  if (files.length > 1 && first.folderHref && files.every(({ index }) => copies[index]?.folder === first.folder)) return first.folderHref
  return first.href
}

export const neededRoom = (selection: DriveSelection[]) => selection.reduce((bytes, { files }) =>
  // FKN storage counts 28 bytes per sealed MiB, including a record for an empty file.
  bytes + files.reduce((sum, { size }) => sum + size + 28 * Math.max(1, Math.ceil(size / 1_048_576)), 0), 0)

const modifiedAt = async ({ hash, addedAt }: DriveSelection) => {
  const bytes = await get<Uint8Array>(torrentKey(hash))
  if (bytes) {
    try {
      const [root] = decode(bytes, 0)
      const seconds = root instanceof Map ? root.get('creation date') : undefined
      if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8.64e12) return seconds * 1000
    } catch { /* A magnet may have no usable creation date. */ }
  }
  // The library syncs the add time. A completion date would differ on each device.
  return addedAt ?? 0
}

type Transfer = {
  client: TorrentClient
  drive: DriveFiles
  selection: DriveSelection
  signal: AbortSignal
  progress: (fraction: number) => void
  remember: (index: number, receipt: Receipt) => Promise<void>
}

export const copyToDrive = async ({ client, drive, selection, signal, progress, remember }: Transfer): Promise<SaveRefusal | undefined> => {
  const { hash, files } = selection
  const date = await modifiedAt(selection)
  const total = files.reduce((sum, file) => sum + file.size, 0)
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  let sent = 0
  let next = 0
  let refused: SaveRefusal | undefined
  await withSavedFiles(client, hash, lifetime, async (read) => {
    const send = async () => {
      while (next < files.length && !lifetime.aborted) {
        const file = files[next++]
        if (!file) return
        let reported = 0
        let settled = false
        const onProgress = (bytes: number) => {
          if (settled || lifetime.aborted || !Number.isFinite(bytes)) return
          const done = Math.min(file.size, Math.max(reported, bytes))
          sent += done - reported
          reported = done
          if (total) progress(sent / total)
        }
        const result = await drive.save({
          path: file.name, size: file.size, modifiedAt: date,
          read: (start, end) => {
            lifetime.throwIfAborted()
            if (settled || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
              || start < 0 || end <= start || end > file.size || end - start > 8 * 1_048_576) throw new RangeError('Invalid file range')
            return read(file.index, start, end - start)
          },
        }, { onProgress, signal: lifetime })
        if ('refused' in result) {
          refused ??= result.refused
          stop.abort()
          return
        }
        onProgress(file.size)
        settled = true
        await remember(file.index, result)
      }
    }
    try {
      // Drive accepts three files at once. Keep the rest here so stopping a large folder is immediate.
      await Promise.all(Array.from({ length: Math.min(files.length, 3) }, send))
    } finally { stop.abort() }
  })
  if (!refused && !signal.aborted) progress(1)
  return signal.aborted ? 'stopped' : refused
}
