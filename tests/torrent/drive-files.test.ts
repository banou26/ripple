import type { DriveFiles, FileToSave, SaveOptions, SaveResult } from '@banou/drive'
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'
import type { DriveSelection } from '../../src/torrent/drive-files'
import type { Torrent } from '../../src/torrent/types'

import { beforeEach, expect, it, vi } from 'vitest'

import { copyToDrive, driveSelection, neededRoom, remainingFiles, savedTarget } from '../../src/torrent/drive-files'
import { bencode } from '../../src/torrent/make-torrent'
import { pageWorkHere } from '../../src/utils/page-work'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('idb-keyval', () => ({ get }))

const hash = 'a'.repeat(40)
const files = [
  { name: 'Trip/a.mp4', index: 0, size: 4, offset: 0 },
  { name: 'Trip/.pad/4', index: 1, size: 4, offset: 4, pad: true },
  { name: 'Trip/b.mp4', index: 2, size: 8, offset: 8 },
  { name: 'Trip/c.mp4', index: 3, size: 8, offset: 16 },
]
const row = {
  id: '4', infoHash: hash, files, state: 'seeding', ephemeral: false, wantedFiles: [0, 2],
  bitfield: { pieceLength: 4, numPieces: 6, length: 24, pieces: Uint8Array.of(0xb0) },
} as Torrent
const selection: DriveSelection = { hash, files: [files[0]!, files[2]!] }
const first = { id: 'a', folder: 'trip', href: 'a', folderHref: 'trip' }
const second = { id: 'b', folder: 'trip' }

const read = vi.fn(async (_handle: number, _index: number, _start: number, length: number) => new Uint8Array(length))
const off = vi.fn()
const client = {
  read,
  onEngineReset: () => off,
  onState: (tell: (state: TorrentSnapshot[]) => void) => {
    tell([{ handle: 4, magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) }, { handle: 9, magnet: 'magnet:?xt=urn:btih:' + hash, files: {} }] as TorrentSnapshot[])
    return off
  },
} as unknown as TorrentClient

const remember = vi.fn(async () => {})
const progress = vi.fn()
const copy = (save: DriveFiles['save'], signal = new AbortController().signal, take = selection) =>
  copyToDrive({ client, drive: { save } as DriveFiles, signal, selection: take, remember, progress })

beforeEach(() => {
  vi.clearAllMocks()
  get.mockResolvedValue(bencode({ 'creation date': 1234567 }))
})

it('offers only kept downloads and selected non-padding files that have every piece', () => {
  expect(driveSelection(row)).toEqual(selection)
  expect(driveSelection({ ...row, saveTo: 'folder' })).toEqual(selection)
  for (const change of [
    { state: 'missing' }, { state: 'checking' }, { state: 'starting' }, { ephemeral: true },
    { ephemeral: undefined }, { created: true }, { saveTo: 'source' }, { bitfield: undefined },
    { wantedFiles: [0, 2, 3] }, { wantedFiles: [] }, { wantedFiles: [1] }, { infoHash: undefined },
  ] as Partial<Torrent>[]) expect(driveSelection({ ...row, ...change })).toBeUndefined()
  const partial = { ...row, state: 'downloading' as const, wantedFiles: [2, 3] }
  expect(driveSelection(partial)).toBeUndefined()
  expect(driveSelection(partial, 2)?.files).toEqual([files[2]])
  for (const index of [0, 1, 3]) expect(driveSelection(partial, index)).toBeUndefined()
})

it('checks room for the whole selection, with at least one sealed record per file', () => {
  expect(neededRoom([selection, { hash, files: [{ index: 0, name: '', size: 0 }, { index: 1, name: '', size: 1_048_577 }] }]))
    .toBe(12 + 1_048_577 + 5 * 28)
})

it('copies only new files automatically and offers deleted ones again only by hand', () => {
  const copies = { 0: first, 2: null }
  expect(remainingFiles(selection, copies, true).files).toEqual([])
  expect(remainingFiles(selection, copies).files).toEqual([files[2]])
  expect(remainingFiles(selection, { 0: first }, true).files).toEqual([files[2]])
  expect(savedTarget(selection, copies)).toBeUndefined()
  expect(savedTarget(selection, { ...copies, 2: second })).toBe('trip')
  expect(savedTarget(selection, { ...copies, 2: { ...second, folder: 'other' } })).toBe('a')
  expect(savedTarget({ hash, files: [files[0]!] }, copies)).toBe('a')
})

it('reads by file index in the current engine and never asks it to download missing bytes', async () => {
  const names: string[] = []
  await copy(async (file) => {
    expect(pageWorkHere()).toBe(true)
    names.push(file.path)
    expect(file.modifiedAt).toBe(1_234_567_000)
    expect(await file.read(1, 4)).toHaveLength(3)
    expect(() => file.read(-1, 1)).toThrow(RangeError)
    expect(() => file.read(0, file.size + 1)).toThrow(RangeError)
    return file.size === 4 ? first : second
  })
  expect(names).toEqual(['Trip/a.mp4', 'Trip/b.mp4'])
  expect(read.mock.calls.map((call) => call.slice(0, 5))).toEqual([[9, 0, 1, 3, false], [9, 2, 1, 3, false]])
  expect(remember).toHaveBeenCalledWith(0, first)
  expect(remember).toHaveBeenCalledWith(2, second)
  expect(pageWorkHere()).toBe(false)
  expect(off).toHaveBeenCalledTimes(2)
})

it('holds the high-water mark through a retry and ignores progress once a file has settled', async () => {
  let late: SaveOptions['onProgress']
  const saving = copy(async (file, options) => {
    if (file.size === 4) return first
    late = options!.onProgress
    for (const n of [6, 0, 3, 8]) late!(n)
    return second
  })
  await saving
  const before = progress.mock.calls.length
  late!(1)
  expect(progress).toHaveBeenCalledTimes(before)
  const fractions = progress.mock.calls.map(([fraction]) => fraction)
  expect(fractions).toEqual([...fractions].sort((a, b) => a - b))
  expect(fractions.at(-1)).toBe(1)
})

it('does not queue a whole folder in Drive, and stops the other reads on a refusal', async () => {
  const held: FileToSave[] = []
  const refused = await copy(async (file, { signal } = {}) => {
    held.push(file)
    if (held.length === 1) return { refused: 'full' }
    return new Promise<SaveResult>((resolve) => signal!.addEventListener('abort', () => resolve({ refused: 'stopped' })))
  }, undefined, { hash, files: Array.from({ length: 80 }, (_, index) => ({ ...files[0]!, index })) })
  expect(held).toHaveLength(3)
  expect(refused).toBe('full')
  expect(remember).not.toHaveBeenCalled()
  expect(() => held[0]!.read(0, 1)).toThrow()
  expect(pageWorkHere()).toBe(false)
})

it('stops a read in the engine when the person cancels and releases the hold on page updates', async () => {
  const controller = new AbortController()
  read.mockImplementationOnce(() => new Promise(() => {}))
  const saving = copy(async (file) => {
    try { await file.read(0, file.size) } catch { return { refused: 'stopped' } }
    return first
  }, controller.signal, { hash, files: [files[0]!] })
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  controller.abort()
  expect(await saving).toBe('stopped')
  expect(remember).not.toHaveBeenCalled()
  expect(pageWorkHere()).toBe(false)
})

it('uses the shared library date when the torrent has no creation date, including after a partial save', async () => {
  const addedAt = Date.UTC(2025, 3, 18)
  get.mockResolvedValue(bencode({ info: { name: 'Trip' } }))
  const take = driveSelection({ ...row, addedAt })
  if (!take) throw new Error('expected the finished pack')
  const dates: number[] = []
  await copy(async (file) => {
    dates.push(file.modifiedAt)
    return second
  }, undefined, remainingFiles(take, { 0: first }))
  expect(dates).toEqual([addedAt])
})
