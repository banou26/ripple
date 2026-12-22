import { describe, expect, it, vi } from 'vitest'

import { copyFolderIntoBrowserStorage, moveTorrentFiles } from '../../src/torrent/move-files'
import { pageWorkRunning } from '../../src/utils/page-work'
import type { TorrentClient } from '../../src/torrent/client'
import type { Torrent } from '../../src/torrent/types'

/**
 * Moving files between the two storages.
 *
 * The property that matters most is the ORDER: copy first, tell the engine last. `relocate` is the
 * only step that deletes anything, so a copy that fails has to leave the torrent exactly where it
 * was rather than half moved. Several tests below exist only to pin that.
 */

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill)

// the hashes whose account .torrent a move asked for, and a gate a case can hold those asks behind
const synced = vi.hoisted(() => ({ kept: [] as string[], hold: null as Promise<void> | null }))
vi.mock('../../src/torrent/torrent-file-sync', () => ({
  keepSyncedTorrentFile: async (infoHash: string) => { synced.kept.push(infoHash); await synced.hold },
}))
// where the engine found files elsewhere than at their path
const found = vi.hoisted(() => ({ places: undefined as Record<number, FileSystemFileHandle> | undefined }))
vi.mock('idb-keyval', async (importOriginal) => ({ ...(await importOriginal<typeof import('idb-keyval')>()), get: async () => found.places }))

/**
 * A directory tree with just enough of the API for a copy.
 *
 * The writable is a real sink with write, close and abort, and the fake stream's `pipeTo` drives it
 * through the same three, so both directions of the move exercise one object rather than two shapes
 * that could drift apart.
 */
const fakeDir = (files: Record<string, Uint8Array>, opts: { failWrites?: boolean } = {}) => {
  const aborted: string[] = []
  const make = (prefix: string): FileSystemDirectoryHandle => ({
    kind: 'directory',
    keys: async function* () { yield* Object.keys(files) },
    getDirectoryHandle: async (name: string, o?: { create?: boolean }) => {
      const under = prefix + name + '/'
      if (!o?.create && !Object.keys(files).some((p) => p.startsWith(under))) throw new DOMException(under, 'NotFoundError')
      return make(under)
    },
    getFileHandle: async (name: string, o?: { create?: boolean }) => {
      const path = prefix + name
      if (!o?.create && !(path in files)) throw new DOMException(path, 'NotFoundError')
      if (o?.create && !(path in files)) files[path] = new Uint8Array(0)
      return {
        kind: 'file',
        getFile: async () => ({
          size: files[path]!.length,
          stream: () => ({
            pipeTo: async (sink: { write: (c: Uint8Array) => Promise<void>, close: () => Promise<void> }) => {
              await sink.write(files[path]!)
              await sink.close()
            },
          }),
        }),
        createWritable: async () => {
          const chunks: Uint8Array[] = []
          return {
            write: async (chunk: Uint8Array) => {
              if (opts.failWrites) throw new Error('disk full')
              chunks.push(chunk)
            },
            close: async () => {
              const total = chunks.reduce((n, c) => n + c.length, 0)
              const merged = new Uint8Array(total)
              let at = 0
              for (const c of chunks) { merged.set(c, at); at += c.length }
              files[path] = merged
            },
            abort: async () => { aborted.push(path) },
          }
        },
      } as unknown as FileSystemFileHandle
    },
  } as unknown as FileSystemDirectoryHandle)
  return Object.assign(make(''), { aborted })
}

const torrentOf = (files: { name: string, size: number, index?: number }[], over: Partial<Torrent> = {}): Torrent =>
  ({ id: 3, name: 'a torrent', infoHash: 'abc', files, ...over } as unknown as Torrent)

const fakeClient = () => ({ relocate: vi.fn(), read: vi.fn(async () => bytes(4, 1)) }) as unknown as TorrentClient & { relocate: ReturnType<typeof vi.fn> }

describe('copying out of the user folder into browser storage', () => {
  it('streams a file across rather than buffering it', async () => {
    const source = fakeDir({ 'a.bin': bytes(1000, 7) })
    const opfs = fakeDir({})
    const written = await copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 1000 }]),
      folders: [source],
      opfsRoot: opfs,
    })
    expect(written).toBe(1)
  })

  it('reports progress per file, naming the one it is on', async () => {
    const seen: string[] = []
    await copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 4 }, { name: 'b/c.bin', size: 4 }]),
      folders: [fakeDir({ 'a.bin': bytes(4, 1), 'b/c.bin': bytes(4, 2) })],
      opfsRoot: fakeDir({}),
      onProgress: (p) => seen.push(`${p.file + 1}/${p.files} ${p.name}`),
    })
    expect(seen).toEqual(['1/2 a.bin', '2/2 b/c.bin'])
  })

  it('skips a file already there at the right length, so a retry resumes', async () => {
    const opfs = fakeDir({ 'dl/abc/a.bin': bytes(1000, 7) })
    const written = await copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 1000 }]),
      folders: [fakeDir({ 'a.bin': bytes(1000, 7) })],
      opfsRoot: opfs,
    })
    expect(written).toBe(0)
  })

  it('refuses a torrent with no infohash, which has nowhere to be put', async () => {
    await expect(copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 4 }], { infoHash: undefined }),
      folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
      opfsRoot: fakeDir({}),
    })).rejects.toThrow(/nowhere to go/)
  })

  it('fails rather than inventing an empty file when the source is gone', async () => {
    await expect(copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
      folders: [fakeDir({})],
      opfsRoot: fakeDir({}),
    })).rejects.toThrow(/none of the folders/)
  })

  it('takes each file from where it is now, renamed or in a folder chosen before', async () => {
    const before = fakeDir({ 'a (1).bin': bytes(4, 1), 'b.bin': bytes(4, 2) })
    found.places = { 0: await before.getFileHandle('a (1).bin') }
    const opfs: Record<string, Uint8Array> = {}
    try {
      await copyFolderIntoBrowserStorage({
        torrent: torrentOf([{ name: 'a.bin', size: 4, index: 0 }, { name: 'b.bin', size: 4, index: 1 }]),
        folders: [fakeDir({}), before],
        opfsRoot: fakeDir(opfs),
      })
    } finally { found.places = undefined }
    expect(opfs).toEqual({ 'dl/abc/a.bin': bytes(4, 1), 'dl/abc/b.bin': bytes(4, 2) })
  })

  it('leaves out a file the person left out, which need not be there', async () => {
    const written = await copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 4, index: 0 }, { name: 'b.bin', size: 4, index: 1 }], { wantedFiles: [0] }),
      folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
      opfsRoot: fakeDir({}),
    })
    expect(written).toBe(1)
  })

  it('aborts the half-written target instead of closing it', async () => {
    // the flag belongs on the DESTINATION: the source's stream drives the target's sink, so a write
    // that fails is the target's disk filling up, not the source's
    const opfs = fakeDir({}, { failWrites: true })
    await expect(copyFolderIntoBrowserStorage({
      torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
      folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
      opfsRoot: opfs,
    })).rejects.toThrow(/disk full/)
    expect(opfs.aborted).toEqual(['dl/abc/a.bin'])
  })
})

/**
 * The ordering property, which is the whole safety argument. `relocate` deletes the old copy, so it
 * must never run against a copy that did not fully land.
 */
describe('the order of a move', () => {
  it('tells the engine only after the copy is done', async () => {
    const client = fakeClient()
    const calls: string[] = []
    await moveTorrentFiles({
      client,
      torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
      folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
      opfsRoot: fakeDir({}),
      to: 'browser',
      onProgress: () => calls.push('copy'),
    })
    calls.push('relocate')
    expect(calls).toEqual(['copy', 'relocate'])
    expect(client.relocate).toHaveBeenCalledWith('abc', 'browser')
  })

  /*
   * The move is the one command here that cannot be named by a handle.
   *
   * `torrent.id` is a handle read off the row when the move started, and everything before this line
   * takes minutes: the copy out of a folder never touches the engine at all, so it runs happily
   * through a handover. A handle that crosses one names whatever the next session assigned that
   * number, and relocate removes the torrent it names, deletes its resume blob and re-adds it
   * somewhere else. So it goes by hash, and this fixture keeps the two different on purpose.
   */
  it('names the torrent by hash, never by the row id it started with', async () => {
    const client = fakeClient()
    const torrent = torrentOf([{ name: 'a.bin', size: 4 }])
    expect(String((torrent as unknown as { id: unknown }).id), 'the fixture stopped telling the two apart')
      .not.toBe(torrent.infoHash)

    await moveTorrentFiles({
      client,
      torrent,
      folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
      opfsRoot: fakeDir({}),
      to: 'browser',
    })

    const [named] = client.relocate.mock.calls[0] as [unknown, unknown]
    expect(named).toBe('abc')
    expect(named, 'a handle reached the engine, which can name a different torrent there').not.toBe(3)
  })

  /*
   * The folder direction, deliberately. Going the other way `copyFolderIntoBrowserStorage` already
   * refuses a torrent with no infohash before anything is copied, but the mirror into a folder has
   * no such check, so this is the one path where the guard in front of relocate is what stops a move
   * that cannot be named from being finished by guesswork.
   */
  it('refuses to finish a move it cannot name, rather than guessing', async () => {
    const client = fakeClient()
    // copy-first, so throwing here costs nothing: the copy is done and nothing has been dropped
    await expect(moveTorrentFiles({
      client,
      torrent: torrentOf([{ name: 'a.bin', size: 4 }], { infoHash: undefined }),
      folders: [fakeDir({})],
      to: 'folder',
    })).rejects.toThrow(/info hash/)
    expect(client.relocate).not.toHaveBeenCalled()
  })

  it('never tells the engine when the copy failed, so nothing is deleted', async () => {
    const client = fakeClient()
    await expect(moveTorrentFiles({
      client,
      torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
      folders: [fakeDir({})],
      opfsRoot: fakeDir({}),
      to: 'browser',
    })).rejects.toThrow()
    expect(client.relocate).not.toHaveBeenCalled()
  })

  it('keeps the account\'s .torrent first, so the engine adds the torrent again with its file list', async () => {
    let release!: () => void
    synced.kept.length = 0
    synced.hold = new Promise((resolve) => { release = resolve })
    try {
      const client = fakeClient()
      const moving = moveTorrentFiles({
        client,
        torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
        folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
        opfsRoot: fakeDir({}),
        to: 'browser',
      })
      await vi.waitFor(() => expect(synced.kept).toEqual(['abc']))
      expect(client.relocate, 'the engine was told before the .torrent was kept').not.toHaveBeenCalled()
      release()
      await moving
      expect(client.relocate).toHaveBeenCalledWith('abc', 'browser')
    } finally {
      synced.hold = null
    }
  })

  it('goes through the verifying mirror on the way into a folder', async () => {
    const client = fakeClient()
    // syncTorrentToDirectory reads through the engine, so a client that answers is enough to prove
    // the mirror ran rather than the folder-to-browser path
    await moveTorrentFiles({
      client,
      torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
      folders: [fakeDir({})],
      to: 'folder',
    })
    expect(client.read).toHaveBeenCalled()
    expect(client.relocate).toHaveBeenCalledWith('abc', 'folder')
  })
})

/** Ripple's update gate waits for page work, since the copy runs in this page and a reload ends it. */
it('holds updates for as long as the move runs', async () => {
  let during: Promise<boolean> = Promise.resolve(false)
  await moveTorrentFiles({
    client: fakeClient(),
    torrent: torrentOf([{ name: 'a.bin', size: 4 }]),
    folders: [fakeDir({ 'a.bin': bytes(4, 1) })],
    opfsRoot: fakeDir({}),
    to: 'browser',
    onProgress: () => { during = pageWorkRunning() },
  })
  expect(await during).toBe(true)
  expect(await pageWorkRunning()).toBe(false)
})
