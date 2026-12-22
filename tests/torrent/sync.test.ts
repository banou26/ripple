import { describe, expect, it } from 'vitest'

import { copyKey, FilesTaken, holdsChosen, probeRanges, syncTorrentToDirectory } from '../../src/torrent/sync'
import type { TorrentClient } from '../../src/torrent/client'
import type { Torrent } from '../../src/torrent/types'

/**
 * The mirror decides something destructive.
 *
 * "This torrent is in your folder" is what unlocks "Remove and delete Ripple's copy", the one action
 * that deletes the last copy Ripple holds. It used to be decided by the byte count alone, so a file
 * of the right name and the right length that the person already had satisfied it with nothing
 * copied, and the app then offered to delete its own copy of something it had never written.
 */

const bytes = (size: number, fill: number) => new Uint8Array(size).fill(fill)

/** a File stand-in: only `size` and `slice().arrayBuffer()` are ever read */
const fakeFile = (data: Uint8Array) => ({
  size: data.length,
  slice: (start: number, end: number) => ({
    arrayBuffer: async () => data.slice(start, end).buffer,
  }),
})

const fakeRoot = (files: Map<string, Uint8Array>) => {
  const writes: { name: string, closed: boolean, aborted: boolean, bytes: number }[] = []
  // `create: true` makes an empty file in the person's folder, so opening one is already a write there
  const opened: string[] = []
  const root = {
    writes,
    opened,
    getDirectoryHandle: async () => root,
    getFileHandle: async (name: string, options?: { create?: boolean }) => {
      opened.push(name)
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException(`${name} is not there`, 'NotFoundError')
        files.set(name, new Uint8Array(0))
      }
      return {
        getFile: async () => fakeFile(files.get(name) ?? new Uint8Array(0)),
        createWritable: async () => {
          const record = { name, closed: false, aborted: false, bytes: 0 }
          writes.push(record)
          const chunks: Uint8Array[] = []
          return {
            write: async (chunk: Uint8Array) => { chunks.push(chunk); record.bytes += chunk.length },
            close: async () => {
              record.closed = true
              const merged = new Uint8Array(record.bytes)
              let at = 0
              for (const chunk of chunks) { merged.set(chunk, at); at += chunk.length }
              files.set(name, merged)
            },
            abort: async () => { record.aborted = true },
          }
        },
      }
    },
  }
  return root
}

/** `index` is the engine's file index, which the mirror reads by; here it is the position. */
const torrentOf = (files: { name: string, size: number, pad?: boolean }[]): Torrent =>
  ({ id: 1, name: 'a torrent', files: files.map((f, index) => ({ ...f, index })) } as unknown as Torrent)

/** an engine holding `truth[i]` for file i, counting how many bytes the mirror asked it for and of which files */
const fakeClient = (truth: Uint8Array[]) => {
  let read = 0
  const asked = new Set<number>()
  const client = {
    read: async (_h: number, index: number, offset: number, len: number) => {
      read += len
      asked.add(index)
      return truth[index]!.slice(offset, offset + len)
    },
    readBytes: () => read,
    asked,
  }
  return client as unknown as TorrentClient & { readBytes: () => number, asked: Set<number> }
}

describe('deciding a file is already in the folder', () => {
  it('copies when nothing is there', async () => {
    const files = new Map<string, Uint8Array>()
    const root = fakeRoot(files)
    const written = await syncTorrentToDirectory(fakeClient([bytes(300_000, 7)]), torrentOf([{ name: 'a.bin', size: 300_000 }]), root as never)
    expect(written).toBe(1)
    expect(files.get('a.bin')).toEqual(bytes(300_000, 7))
  })

  it('skips a file that is genuinely the same, without writing anything', async () => {
    const files = new Map([['a.bin', bytes(300_000, 7)]])
    const root = fakeRoot(files)
    const written = await syncTorrentToDirectory(fakeClient([bytes(300_000, 7)]), torrentOf([{ name: 'a.bin', size: 300_000 }]), root as never)
    expect(written).toBe(0)
    expect(root.writes).toHaveLength(0)
  })

  /** the whole point: same name, same length, different bytes. It is somebody's only copy, and the app may not say "saved" */
  it('leaves a different file alone that happens to be exactly the same length, and does not count it as the copy', async () => {
    const files = new Map([['a.bin', bytes(300_000, 3)]])
    const root = fakeRoot(files)
    await expect(syncTorrentToDirectory(fakeClient([bytes(300_000, 7)]), torrentOf([{ name: 'a.bin', size: 300_000 }]), root as never)).rejects.toThrow(FilesTaken)
    expect(files.get('a.bin')).toEqual(bytes(300_000, 3))
    expect(root.writes).toHaveLength(0)
  })

  // a head-only check passes the first, which is why the probe is spread across the file: an interrupted writer leaves
  // exactly this shape
  it.each([['near its end', 3_990_000, 4_000_000], ['in the middle', 1_990_000, 2_010_000]])('catches a file that differs only %s', async (_, from, to) => {
    const files = new Map([['a.bin', bytes(4_000_000, 7).fill(0, from, to)]])
    await expect(syncTorrentToDirectory(fakeClient([bytes(4_000_000, 7)]), torrentOf([{ name: 'a.bin', size: 4_000_000 }]), fakeRoot(files) as never)).rejects.toThrow(FilesTaken)
  })

  it('leaves one of another length alone, without reading the engine to find out', async () => {
    const files = new Map([['a.bin', bytes(299_999, 7)]])
    const client = fakeClient([bytes(300_000, 7)])
    await expect(syncTorrentToDirectory(client, torrentOf([{ name: 'a.bin', size: 300_000 }]), fakeRoot(files) as never)).rejects.toThrow(FilesTaken)
    expect(files.get('a.bin')).toEqual(bytes(299_999, 7))
    expect(client.readBytes()).toBe(0)
  })

  it('writes a file that is there with nothing in it, as a copy that failed leaves one', async () => {
    const files = new Map([['a.bin', new Uint8Array(0)]])
    expect(await syncTorrentToDirectory(fakeClient([bytes(300_000, 7)]), torrentOf([{ name: 'a.bin', size: 300_000 }]), fakeRoot(files) as never)).toBe(1)
    expect(files.get('a.bin')).toEqual(bytes(300_000, 7))
  })

  it('reads a bounded amount to check a file it then skips', async () => {
    const same = bytes(50_000_000, 7)
    const client = fakeClient([same])
    await syncTorrentToDirectory(client, torrentOf([{ name: 'a.bin', size: same.length }]), fakeRoot(new Map([['a.bin', same]])) as never)
    // five windows, not fifty megabytes
    expect(client.readBytes()).toBeLessThanOrEqual(5 * 16 * 1024)
    expect(client.readBytes()).toBeGreaterThan(0)
  })

  it('treats an unreadable file as not there rather than as matching', async () => {
    const files = new Map([['a.bin', bytes(300_000, 7)]])
    const failing = { read: async () => { throw new Error('read timed out') } } as unknown as TorrentClient
    await expect(syncTorrentToDirectory(failing, torrentOf([{ name: 'a.bin', size: 300_000 }]), fakeRoot(files) as never))
      .rejects.toThrow('read timed out')
  })

  it('handles an empty file, which has nothing to compare', async () => {
    const root = fakeRoot(new Map([['empty', new Uint8Array(0)]]))
    expect(await syncTorrentToDirectory(fakeClient([new Uint8Array(0)]), torrentOf([{ name: 'empty', size: 0 }]), root as never)).toBe(0)
  })

  it('checks every file of a pack, copies the ones not there, and says which names another file has', async () => {
    const files = new Map([['a.bin', bytes(300_000, 7)], ['b.bin', bytes(300_000, 3)]])
    const error = await syncTorrentToDirectory(
      fakeClient([bytes(300_000, 7), bytes(300_000, 9), bytes(300_000, 5)]),
      torrentOf(['a.bin', 'b.bin', 'c.bin'].map((name) => ({ name, size: 300_000 }))),
      fakeRoot(files) as never,
    ).catch((refusal: unknown) => refusal)
    expect((error as FilesTaken).files.map((file) => file.name)).toEqual(['b.bin'])
    expect(files.get('b.bin')).toEqual(bytes(300_000, 3))
    expect(files.get('c.bin')).toEqual(bytes(300_000, 5))
  })

  it('leaves a half-written file aborted rather than closed', async () => {
    const root = fakeRoot(new Map())
    const client = { read: async () => { throw new Error('engine gone') } } as unknown as TorrentClient
    await expect(syncTorrentToDirectory(client, torrentOf([{ name: 'a.bin', size: 300_000 }]), root as never)).rejects.toThrow('engine gone')
    expect(root.writes[0]).toMatchObject({ closed: false, aborted: true })
  })
})

// a tab that does not run the engine only checks what the tab running it copied
describe('checking a copy without writing', () => {
  const pack = torrentOf([{ name: 'a.bin', size: 300_000 }, { name: 'b.bin', size: 300_000 }])
  const engine = () => fakeClient([bytes(300_000, 7), bytes(300_000, 9)])

  it('rejects while a file is missing, and creates nothing in the folder', async () => {
    const files = new Map([['a.bin', bytes(300_000, 7)]])
    const root = fakeRoot(files)
    await expect(syncTorrentToDirectory(engine(), pack, root as never, false)).rejects.toThrow()
    expect([...files.keys()]).toEqual(['a.bin'])
    expect(root.writes).toHaveLength(0)
  })

  it('rejects a different file of the same length rather than copying over it', async () => {
    const files = new Map([['a.bin', bytes(300_000, 7)], ['b.bin', bytes(300_000, 3)]])
    const root = fakeRoot(files)
    await expect(syncTorrentToDirectory(engine(), pack, root as never, false)).rejects.toThrow()
    expect(files.get('b.bin')).toEqual(bytes(300_000, 3))
    expect(root.writes).toHaveLength(0)
  })

  it('resolves once every file is there', async () => {
    const root = fakeRoot(new Map([['a.bin', bytes(300_000, 7)], ['b.bin', bytes(300_000, 9)]]))
    expect(await syncTorrentToDirectory(engine(), pack, root as never, false)).toBe(0)
  })
})

/**
 * A read asks the engine for the bytes, so reading a file the person left out would have it fetched first. And such a
 * torrent never moves into the folder (save-location.ts), so this copy is all the folder gets of it.
 */
describe('a torrent with files left out', () => {
  it('copies only the chosen files, and asks the engine for nothing of the others', async () => {
    const files = new Map<string, Uint8Array>()
    const root = fakeRoot(files)
    const client = fakeClient([bytes(300_000, 7), bytes(300_000, 9), bytes(300_000, 5)])
    const torrent = {
      ...torrentOf([{ name: 'a.bin', size: 300_000 }, { name: 'b.bin', size: 300_000 }, { name: 'c.bin', size: 300_000 }]),
      wantedFiles: [0, 2],
    }
    expect(await syncTorrentToDirectory(client, torrent, root as never)).toBe(2)
    expect([...files.keys()].sort()).toEqual(['a.bin', 'c.bin'])
    expect(root.opened).not.toContain('b.bin')
    expect([...client.asked].sort((a, b) => a - b)).toEqual([0, 2])
  })

  // home.tsx parks a finished copy on this key, so a file chosen after the copy has to change it or never be copied
  it('remembers a copy by the files it chose', () => {
    const t = torrentOf([{ name: 'a.bin', size: 300_000 }, { name: 'b.bin', size: 300_000 }])
    expect(copyKey({ ...t, wantedFiles: [0] })).not.toBe(copyKey({ ...t, wantedFiles: [0, 1] }))
    expect(copyKey({ ...t, wantedFiles: [0, 1] })).toBe(copyKey(t))
    expect(copyKey({ ...t, id: '2' })).not.toBe(copyKey(t))
  })

  // three files of two 4 byte pieces each; the engine's next report is what holds the pieces of a file just chosen
  it('is copied or moved only once every chosen file is held', () => {
    const files = ['a.bin', 'b.bin', 'c.bin'].map((name, index) => ({ name, size: 8, offset: index * 8, index }))
    const held = (...indices: number[]) =>
      ({ pieces: Uint8Array.of(indices.reduce((byte, p) => byte | (0x80 >> p), 0)), numPieces: 6, pieceLength: 4, length: 24 })
    expect(holdsChosen({ files, wantedFiles: [0, 2], bitfield: held(0, 1, 4, 5) })).toBe(true)
    expect(holdsChosen({ files, wantedFiles: [0, 1, 2], bitfield: held(0, 1, 4, 5) }), 'b.bin just chosen').toBe(false)
    expect(holdsChosen({ files, wantedFiles: [0, 2], bitfield: held(0, 1, 4) })).toBe(false)
    expect(holdsChosen({ files, bitfield: held(0, 1, 2, 3, 4, 5) })).toBe(true)
    expect(holdsChosen({ files, wantedFiles: [0, 2] }), 'no report yet').toBe(false)
  })
})

describe('where the probe looks', () => {
  it('reads a small file whole rather than sampling it', () => {
    expect(probeRanges(1000)).toEqual([{ offset: 0, length: 1000 }])
  })

  it('spreads its windows across a large file and always covers the tail', () => {
    const ranges = probeRanges(1_000_000, 1000)
    expect(ranges).toHaveLength(5)
    expect(ranges[0]).toEqual({ offset: 0, length: 1000 })
    expect(ranges.at(-1)).toEqual({ offset: 999_000, length: 1000 })
  })

  it('never reads past the end', () => {
    for (const size of [1001, 4001, 5001, 123_457]) {
      for (const { offset, length } of probeRanges(size, 1000)) expect(offset + length).toBeLessThanOrEqual(size)
    }
  })

  it('has nothing to look at in an empty file', () => {
    expect(probeRanges(0)).toEqual([])
  })
})
