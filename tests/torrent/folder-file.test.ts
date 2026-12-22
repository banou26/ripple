import type { TorrentClient } from '../../src/torrent/client'
import type { MeasurableStorage } from '../../src/torrent/opfs-storage'
import type { Torrent } from '../../src/torrent/types'

import { STORAGE_NEED_FULL_CHECK } from 'libtorrent-wasm/opfs'
import { expect, it, vi } from 'vitest'

import { createHybridStorage, nativeSavePathFor } from '../../src/torrent/hybrid-storage'
import { copyFolderIntoBrowserStorage } from '../../src/torrent/move-files'
import { findFilms } from '../../src/torrent/moved-files'
import { syncTorrentToDirectory } from '../../src/torrent/sync'

// no file of it was found elsewhere
vi.mock('idb-keyval', async (importOriginal) => ({ ...(await importOriginal<typeof import('idb-keyval')>()), get: async () => undefined }))

/** A directory and what it holds, by path. With `refuses`, a name it says so of gets Chrome's answer to one. */
const directory = (files: Map<string, Blob>, refuses: (name: string) => boolean = () => false, at = ''): FileSystemDirectoryHandle => {
  const missing = (path: string) => new DOMException(path, 'NotFoundError')
  const allowed = (name: string) => { if (refuses(name)) throw new TypeError('Name is not allowed.') }
  return {
    getDirectoryHandle: async (name: string, options?: { create?: boolean }) => {
      allowed(name)
      const under = `${at}${name}/`
      if (!options?.create && ![...files.keys()].some((path) => path.startsWith(under))) throw missing(under)
      return directory(files, refuses, under)
    },
    getFileHandle: async (name: string, options?: { create?: boolean }) => {
      allowed(name)
      const path = at + name
      if (!files.has(path)) {
        if (!options?.create) throw missing(path)
        files.set(path, new Blob())
      }
      return {
        getFile: async () => files.get(path)!,
        createWritable: async () => {
          const chunks: Uint8Array<ArrayBuffer>[] = []
          const write = async (chunk: Uint8Array<ArrayBuffer>) => { chunks.push(chunk) }
          const close = async () => { files.set(path, new Blob(chunks)) }
          return Object.assign(new WritableStream({ write, close }), { write, close })
        },
      }
    },
  } as unknown as FileSystemDirectoryHandle
}

const SIZE = 1_000
const NAMES = ['S.H.I.E.L.D./Who is it?\u200e.mkv', 'S.H.I.E.L.D./Read me.url', 'S.H.I.E.L.D./Film.mkv']
const pack = {
  id: '1', name: 'S.H.I.E.L.D.', infoHash: 'abc', files: NAMES.map((name, index) => ({ name, index, size: SIZE })),
} as unknown as Torrent
const client = { read: async (_handle: number, index: number, _offset: number, length: number) => new Uint8Array(length).fill(index + 1) } as unknown as TorrentClient

// folder-file.browser.test.ts asks a real Chrome which names it refuses
it('saves a pack with names Chrome refuses in the folder, finds, reads and checks it there, and moves it back', async () => {
  const saved = new Map<string, Blob>()
  const folder = directory(saved, (name) => /[?\u200e]|\.$|\.url$/.test(name))
  expect(await syncTorrentToDirectory(client, pack, folder)).toBe(3)
  expect([...saved.keys()]).toEqual(['S.H.I.E.L.D/Who is it？_.mkv', 'S.H.I.E.L.D/Read me.url_', 'S.H.I.E.L.D/Film.mkv'])
  expect(await syncTorrentToDirectory(client, pack, folder, false)).toBe(0)

  const layout = NAMES.map((path) => ({ path, size: SIZE }))
  expect(await findFilms([folder], [{ files: layout.map((file, index) => ({ ...file, index })) }])).toEqual([{}])
  const engine = createHybridStorage({} as MeasurableStorage, () => [folder])
  engine.onNewStorage(1, nativeSavePathFor('abc'), layout)
  expect(await engine.check!(1)).toBe(STORAGE_NEED_FULL_CHECK)
  for (const index of NAMES.keys()) expect(await engine.read(1, index, 0, 4)).toEqual(new Uint8Array(4).fill(index + 1))

  const back = new Map<string, Blob>()
  expect(await copyFolderIntoBrowserStorage({ torrent: pack, folders: [folder], opfsRoot: directory(back) })).toBe(3)
  expect([...back.keys()]).toEqual(NAMES.map((name) => `dl/abc/${name}`))
})
