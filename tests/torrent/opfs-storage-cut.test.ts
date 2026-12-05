import type { MemoryDir, MemoryFile } from '../utils/memory-opfs'

import { describe, expect, it } from 'vitest'

import { PARTS_DIR, createResilientStorage } from '../../src/torrent/opfs-storage'
import { installOpfs, memoryDir } from '../utils/memory-opfs'

/**
 * A file cut down to the bytes it shares with its neighbours: its head stays in the file and its tail moves to a parts
 * file, which serves it from then on. Pieces of 1 KiB over a of 2.5, b of 3 and c of 2.5, so b's first half piece is
 * piece 2, shared with a, and its last is piece 5, shared with c: b keeps [0, 512) and its parts file [2560, 3072).
 */

const L = 1024
const HASH = 'a'.repeat(40)
const SAVE_PATH = '/dl/' + HASH
const FILES = [{ path: 'P/a.bin', size: 2.5 * L }, { path: 'P/b.bin', size: 3 * L }, { path: 'P/c.bin', size: 2.5 * L }]
const HEAD = L / 2
const TAIL = 2.5 * L
const PART = `1-${TAIL}`

const pattern = Uint8Array.from({ length: 3 * L }, (_, i) => (i * 31 + 7) % 251)

const mount = async (root: MemoryDir) => {
  installOpfs(root)
  const storage = createResilientStorage()
  await storage.onNewStorage(1, SAVE_PATH, FILES)
  return storage
}

const dirAt = (root: MemoryDir, ...path: string[]) => path.reduce<MemoryDir | undefined>((dir, name) => dir?.children.get(name) as MemoryDir | undefined, root)
const fileAt = (root: MemoryDir, ...path: string[]) => {
  const name = path.pop()!
  return dirAt(root, ...path)?.children.get(name) as MemoryFile | undefined
}
const b = (root: MemoryDir) => fileAt(root, 'dl', HASH, 'P', 'b.bin')
const part = (root: MemoryDir) => fileAt(root, 'dl', HASH, PARTS_DIR, PART)

// b written whole, then cut to its shared bytes
const cut = async () => {
  const root = memoryDir('')
  const storage = await mount(root)
  await storage.write(1, 1, 0, pattern)
  await storage.cutFile!(1, 1, HEAD, TAIL)
  return { root, storage }
}

describe('cutting a file to the bytes it shares', () => {
  it('keeps its head in the file and its tail in a parts file, and reads every other byte as zeros', async () => {
    const { root, storage } = await cut()
    expect(b(root)!.bytes).toEqual(pattern.subarray(0, HEAD))
    expect(part(root)!.bytes).toEqual(pattern.subarray(TAIL))
    expect(await storage.read(1, 1, 0, HEAD)).toEqual(pattern.subarray(0, HEAD))
    expect(await storage.read(1, 1, TAIL, 3 * L - TAIL)).toEqual(pattern.subarray(TAIL))
    expect(await storage.read(1, 1, HEAD, TAIL - HEAD)).toEqual(new Uint8Array(TAIL - HEAD))
    expect(await storage.usageOfStorage(1, 1)).toBe(L)
    expect(await storage.usageOf(SAVE_PATH)).toBe(L)
  })

  it('joins a read across where the parts file starts, as a page reads a file', async () => {
    const { storage } = await cut()
    const across = await storage.read(1, 1, TAIL - 100, 300)
    expect(across).toEqual(Uint8Array.from([...new Uint8Array(100), ...pattern.subarray(TAIL, TAIL + 200)]))
  })

  it('splits a write across where the parts file starts, and lands a later tail write in it', async () => {
    const { root, storage } = await cut()
    const written = Uint8Array.from({ length: 300 }, (_, i) => 255 - (i % 200))
    await storage.write(1, 1, TAIL - 100, written)
    expect(b(root)!.bytes.length, 'the file grew to its old tail again').toBe(TAIL)
    expect(b(root)!.bytes.subarray(TAIL - 100)).toEqual(written.subarray(0, 100))
    expect(part(root)!.bytes.subarray(0, 200)).toEqual(written.subarray(100))
    expect(await storage.read(1, 1, TAIL - 100, 300)).toEqual(written)
    await storage.write(1, 1, 3 * L - 10, new Uint8Array(10).fill(9))
    expect(part(root)!.bytes.subarray(-10)).toEqual(new Uint8Array(10).fill(9))
    expect(b(root)!.bytes.length).toBe(TAIL)
  })

  it('reads its tail from the parts file once mounted again', async () => {
    const { root, storage } = await cut()
    await storage.release!(1)
    const again = await mount(root)
    expect(b(root)!.open, 'the mount opened a file it moved nothing in').toBe(false)
    expect(await again.read(1, 1, TAIL, 3 * L - TAIL)).toEqual(pattern.subarray(TAIL))
    expect(await again.read(1, 1, 0, HEAD)).toEqual(pattern.subarray(0, HEAD))
  })

  it('moves the tail again when a cut stopped before the file was shortened', async () => {
    const root = memoryDir('')
    const storage = await mount(root)
    await storage.write(1, 1, 0, pattern)
    // the parts file made, and nothing copied into it yet
    const parts = await dirAt(root, 'dl', HASH)!.getDirectoryHandle(PARTS_DIR, { create: true })
    await parts.getFileHandle(PART, { create: true })
    await storage.release!(1)
    const again = await mount(root)
    expect(await again.read(1, 1, TAIL, 3 * L - TAIL)).toEqual(pattern.subarray(TAIL))
    expect(part(root)!.bytes).toEqual(pattern.subarray(TAIL))
    expect(b(root)!.bytes.length).toBe(TAIL)
  })

  it('makes a parts file once, so a second cut with the same tail only shortens the file', async () => {
    const root = memoryDir('')
    const storage = await mount(root)
    await storage.write(1, 1, 0, pattern)
    await storage.cutFile!(1, 1, TAIL, TAIL)
    expect(b(root)!.bytes).toEqual(pattern.subarray(0, TAIL))
    await storage.cutFile!(1, 1, HEAD, TAIL)
    expect(b(root)!.bytes).toEqual(pattern.subarray(0, HEAD))
    expect(part(root)!.bytes).toEqual(pattern.subarray(TAIL))
  })

  it('removes the parts file for a null tail, and the file itself for a head of 0', async () => {
    const { root, storage } = await cut()
    await storage.cutFile!(1, 1, 0, null)
    expect(part(root)).toBeUndefined()
    expect(b(root)).toBeUndefined()
    expect(await storage.read(1, 1, TAIL, 10)).toEqual(new Uint8Array(10))
  })

  it('removes the parts files with the torrent\'s files', async () => {
    const { root, storage } = await cut()
    await storage.deleteFiles!(1, 0)
    expect(dirAt(root, 'dl', HASH, PARTS_DIR)).toBeUndefined()
  })

  it('takes no file of a torrent named like the parts directory for a parts file', async () => {
    const root = memoryDir('')
    installOpfs(root)
    const named = [{ path: `${PARTS_DIR}/a.bin`, size: L }, { path: `${PARTS_DIR}/0-512`, size: 100 }]
    const first = createResilientStorage()
    await first.onNewStorage(1, SAVE_PATH, named)
    await first.write(1, 0, 0, pattern.subarray(0, L))
    await first.write(1, 1, 0, new Uint8Array(100).fill(7))
    await first.release!(1)
    const again = createResilientStorage()
    await again.onNewStorage(1, SAVE_PATH, named)
    expect(await again.read(1, 0, 0, L)).toEqual(pattern.subarray(0, L))
    expect(await again.read(1, 1, 0, 100)).toEqual(new Uint8Array(100).fill(7))
  })

  it('holds the reads issued during the cut until the tail has moved', async () => {
    const root = memoryDir('')
    const storage = await mount(root)
    await storage.write(1, 1, 0, pattern)
    let cut = false
    void storage.cutFile!(1, 1, HEAD, TAIL).then(() => { cut = true })
    const reads: Uint8Array[] = []
    while (!cut) reads.push(await storage.read(1, 1, TAIL, 3 * L - TAIL))
    for (const read of reads) expect(read).toEqual(pattern.subarray(TAIL))
  })
})
