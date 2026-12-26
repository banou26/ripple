import { STORAGE_NEED_FULL_CHECK } from 'libtorrent-wasm/opfs'
import { describe, expect, it, vi } from 'vitest'

import { createChunkedStorage } from '../../src/torrent/chunked-storage'
import { createHybridStorage, isNativeSavePath, nativeSavePathFor, NATIVE_ROOT, sourceSavePathFor } from '../../src/torrent/hybrid-storage'
import { createResilientStorage } from '../../src/torrent/opfs-storage'
import type { Admit, MeasurableStorage } from '../../src/torrent/opfs-storage'
import { installOpfs, memoryDir } from '../utils/memory-opfs'
import { personFolder } from '../utils/person-folder'

/**
 * Serving a torrent out of the user's own folder.
 *
 * The reason this exists: libtorrent uploads by reading the file back, so dropping Ripple's OPFS
 * copy used to mean the torrent could no longer be shared. Reading is the only thing sharing needs,
 * and reading a granted folder is perfectly possible, so the cost was a property of the backend
 * rather than of the browser.
 *
 * Writing is NOT possible, and that is not an omission. `createSyncAccessHandle` on a picker-granted
 * file throws `InvalidStateError: Access Handles may only be created on temporary file systems`,
 * measured against an OPFS control that succeeded in the same worker, so the only write path is
 * `createWritable`, which publishes by renaming over the user's file. Hence read only, and hence the
 * two tests below that pin what happens when something asks this to write or to delete.
 */

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill)

const fakeOpfs = () => ({
  usageOf: vi.fn(async () => 1234),
  usageOfStorage: vi.fn(async () => 4321),
  refusedFile: vi.fn(() => 2),
  onNewStorage: vi.fn(),
  onRemoveStorage: vi.fn(),
  read: vi.fn(async () => bytes(4, 9)),
  write: vi.fn(),
  release: vi.fn(async () => {}),
  check: vi.fn(async () => 0),
  deleteFiles: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
}) as unknown as MeasurableStorage & Record<string, ReturnType<typeof vi.fn>>

const mounted = (files: Record<string, Uint8Array>, meta: Array<{ path: string, size: number }>) => {
  const opfs = fakeOpfs()
  const folder = personFolder(files)
  const absent = vi.fn(() => false)
  const storage = createHybridStorage(opfs, () => [folder.handle], undefined, undefined, undefined, absent)
  storage.onNewStorage(1, nativeSavePathFor('abc'), meta)
  return { opfs, storage, folder, absent }
}

describe('telling the two storages apart', () => {
  it('recognises a native save path', () => {
    expect(isNativeSavePath(nativeSavePathFor('abc'))).toBe(true)
    expect(isNativeSavePath(NATIVE_ROOT)).toBe(true)
  })

  it('leaves every OPFS path alone, including one that merely looks similar', () => {
    for (const path of ['/dl', '/dl/abc', '/nativeish/abc', undefined]) expect(isNativeSavePath(path)).toBe(false)
  })

  it('passes an OPFS torrent through untouched', async () => {
    const opfs = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [])
    storage.onNewStorage(7, '/dl/abc', [{ path: 'a.bin', size: 4 }])
    await storage.read(7, 0, 0, 4)
    expect(opfs.onNewStorage).toHaveBeenCalled()
    expect(opfs.read).toHaveBeenCalledWith(7, 0, 0, 4)
  })
})

describe('reading out of the user folder', () => {
  const data = bytes(1000, 5)

  it('answers a read from the file on their disk', async () => {
    const { storage, opfs } = mounted({ 'a.bin': data }, [{ path: 'a.bin', size: 1000 }])
    expect(await storage.read(1, 0, 100, 16)).toEqual(bytes(16, 5))
    expect(opfs.read).not.toHaveBeenCalled()
  })

  it('walks into subdirectories, which is how a multi-file torrent is laid out', async () => {
    const { storage } = mounted({ 'pack/season/ep1.mkv': data }, [{ path: 'pack/season/ep1.mkv', size: 1000 }])
    expect(await storage.read(1, 0, 0, 8)).toEqual(bytes(8, 5))
  })

  /**
   * The direction that would get us dropped by peers. A short read means their file is not what the
   * torrent describes, and zero-filling it hands a peer bytes that fail its hash check.
   */
  it('errors on a short read rather than padding it with zeros', async () => {
    const { storage, folder, absent } = mounted({ 'a.bin': data }, [{ path: 'a.bin', size: 1000 }])
    await storage.read(1, 0, 400, 200)
    folder.files.set('a.bin', bytes(500, 5))
    await expect(storage.read(1, 0, 400, 200)).rejects.toThrow(/ended early/)
    expect(absent.mock.calls).toEqual([[nativeSavePathFor('abc'), 0, 400, 200]])
  })

  it.each([['in the folder', nativeSavePathFor('abc')], ['of a torrent made here', sourceSavePathFor('abc')]])(
    'gives nothing of a file %s written since its pieces were checked, or gone, and says so', async (_where, savePath) => {
      const folder = personFolder({ 'a.bin': data })
      const file = await folder.handle.getFileHandle('a.bin')
      const [asChecked, absent] = [vi.fn((_savePath: string, _fileIndex: number, written: number) => written === 0), vi.fn(() => false)]
      const storage = createHybridStorage(fakeOpfs(), () => [folder.handle], () => [file], undefined, undefined, absent, asChecked)
      storage.onNewStorage(1, savePath, [{ path: 'a.bin', size: 1000 }])
      expect(await storage.read(1, 0, 400, 16)).toEqual(bytes(16, 5))
      folder.write('a.bin', bytes(1000, 6))
      await expect(storage.read(1, 0, 400, 16)).rejects.toThrow(/written since/)
      folder.files.clear()
      await expect(storage.read(1, 0, 500, 16)).rejects.toThrow(/is gone/)
      expect(asChecked.mock.calls).toEqual([[savePath, 0, 0], [savePath, 0, 1_001]])
      expect(absent.mock.calls).toEqual([[savePath, 0, 400, 16], [savePath, 0, 500, 16]])
    },
  )

  it('errors when the file is gone, rather than creating an empty one', async () => {
    const { storage, folder } = mounted({}, [{ path: 'a.bin', size: 1000 }])
    await expect(storage.read(1, 0, 0, 16)).rejects.toThrow(/is gone/)
    expect(folder.files.size).toBe(0)
  })

  it('errors while the grant is missing, which is an ordinary state after a reload, and reads once it is back', async () => {
    const folders: FileSystemDirectoryHandle[] = []
    const storage = createHybridStorage(fakeOpfs(), () => folders)
    storage.onNewStorage(1, nativeSavePathFor('abc'), [{ path: 'a.bin', size: 1000 }])
    await expect(storage.read(1, 0, 0, 4)).rejects.toThrow(/is gone/)
    folders.push(personFolder({ 'a.bin': data }).handle)
    expect(await storage.read(1, 0, 0, 4)).toEqual(bytes(4, 5))
  })

  // a refused read says nothing of the file, so nothing is told that it is gone
  it('errors as the folder does when it refuses the read, of a file it gave before too', async () => {
    const { storage, folder, absent } = mounted({ 'a.bin': data }, [{ path: 'a.bin', size: 1000 }])
    const reads = async () => {
      folder.refuses = () => 'NotAllowedError'
      await expect(storage.read(1, 0, 0, 4)).rejects.toMatchObject({ name: 'NotAllowedError' })
      folder.refuses = () => undefined
      expect(await storage.read(1, 0, 0, 4)).toEqual(bytes(4, 5))
    }
    await reads()
    await reads()
    expect(absent).not.toHaveBeenCalled()
  })

  it('opens the file once for each read, and no other file once that one is gone', async () => {
    const { storage, folder, absent } = mounted({ 'pack/a.bin': data }, [{ path: 'pack/a.bin', size: 1000 }])
    await storage.read(1, 0, 0, 16)
    folder.opened.length = 0
    await storage.read(1, 0, 16, 16)
    await storage.read(1, 0, 32, 16)
    expect(folder.opened).toEqual(['pack/a.bin', 'pack/a.bin'])
    folder.rename('pack/a.bin', 'a.bin')
    await expect(storage.read(1, 0, 0, 16)).rejects.toThrow(/is gone/)
    expect(absent.mock.calls).toEqual([[nativeSavePathFor('abc'), 0, 0, 16]])
  })

  it('reads a file where it was found, whatever is at its path', async () => {
    const folder = personFolder({ 'a.bin': bytes(1000, 1), 'New/a.bin': data })
    const place = await (await folder.handle.getDirectoryHandle('New')).getFileHandle('a.bin')
    const storage = createHybridStorage(fakeOpfs(), () => [folder.handle], undefined, undefined, (savePath) => (savePath === nativeSavePathFor('abc') ? { 0: place } : undefined))
    storage.onNewStorage(1, nativeSavePathFor('abc'), [{ path: 'a.bin', size: 1000 }])
    storage.onNewStorage(2, nativeSavePathFor('def'), [{ path: 'a.bin', size: 1000 }])
    expect([await storage.read(1, 0, 0, 4), await storage.read(2, 0, 0, 4)]).toEqual([bytes(4, 5), bytes(4, 1)])
  })

  it('reads as zeros only a file that is gone and that the torrent does without', async () => {
    const { storage, absent } = mounted({ 'a.bin': data }, [{ path: 'a.bin', size: 1000 }, { path: 'b.bin', size: 1000 }])
    absent.mockReturnValue(true)
    expect([await storage.read(1, 0, 0, 4), await storage.read(1, 1, 0, 4)]).toEqual([bytes(4, 5), bytes(4, 0)])
  })

  it('rejects a file index the torrent does not have', () => {
    const { storage } = mounted({ 'a.bin': data }, [{ path: 'a.bin', size: 1000 }])
    expect(() => storage.read(1, 4, 0, 16)).toThrow(/no file 4/)
  })
})

describe('what must never happen to the user files', () => {
  /**
   * `removeTorrent(handle, true)` means "delete the download" and does exactly that on every other
   * storage. Here the download IS the user's own copy, and the whole reason the torrent points at
   * this folder is that Ripple stopped keeping a second one.
   */
  it('deletes nothing, and does not pass the delete down to OPFS either', async () => {
    const files = { 'a.bin': bytes(1000, 5) }
    const { storage, opfs } = mounted(files, [{ path: 'a.bin', size: 1000 }])
    await storage.deleteFiles!(1, 0)
    expect(opfs.deleteFiles).not.toHaveBeenCalled()
    expect(files['a.bin']).toEqual(bytes(1000, 5))
    // and it stays readable afterwards, so the delete really did nothing at all
    expect(await storage.read(1, 0, 0, 4)).toEqual(bytes(4, 5))
  })

  it('still deletes an ordinary OPFS torrent', async () => {
    const opfs = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [])
    storage.onNewStorage(2, '/dl/abc', [{ path: 'a.bin', size: 4 }])
    await storage.deleteFiles!(2, 0)
    expect(opfs.deleteFiles).toHaveBeenCalledWith(2, 0)
  })

  it('says once the files of an ordinary torrent are gone, and nothing for the person\'s own', async () => {
    let gone = () => {}
    const opfs = { ...fakeOpfs(), deleteFiles: () => new Promise<void>((resolve) => { gone = resolve }) } as unknown as MeasurableStorage
    const freed = vi.fn()
    const storage = createHybridStorage(opfs, () => [], undefined, undefined, undefined, undefined, undefined, freed)
    await storage.onNewStorage(1, '/dl/' + 'a'.repeat(40), [{ path: 'a.mkv', size: 10 }])
    await storage.onNewStorage(2, nativeSavePathFor('b'.repeat(40)), [{ path: 'b.mkv', size: 10 }])
    await storage.deleteFiles!(2, 0)
    const deleting = storage.deleteFiles!(1, 0)
    expect(freed).not.toHaveBeenCalled()
    gone()
    await deleting
    expect(freed).toHaveBeenCalledTimes(1)
  })

  it('refuses a write loudly rather than touching anything', () => {
    const { storage, opfs } = mounted({ 'a.bin': bytes(1000, 5) }, [{ path: 'a.bin', size: 1000 }])
    expect(() => storage.write(1, 0, 0, bytes(16, 1))).toThrow(/read only/)
    expect(opfs.write).not.toHaveBeenCalled()
  })

  it('still writes an ordinary OPFS torrent', () => {
    const opfs = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [])
    storage.onNewStorage(2, '/dl/abc', [{ path: 'a.bin', size: 4 }])
    storage.write(2, 0, 0, bytes(4, 1))
    expect(opfs.write).toHaveBeenCalled()
  })
})

describe('the quota the origin is charged', () => {
  it('reports nothing for files that are not in browser storage at all', async () => {
    const { storage, opfs } = mounted({ 'a.bin': bytes(1000, 5) }, [{ path: 'a.bin', size: 1000 }])
    expect(await storage.usageOf(nativeSavePathFor('abc'))).toBe(0)
    expect(opfs.usageOf).not.toHaveBeenCalled()
  })

  it('still asks OPFS about an OPFS path', async () => {
    const { storage } = mounted({}, [])
    expect(await storage.usageOf('/dl/abc')).toBe(1234)
  })

  it('asks OPFS about the one file named, and about a write it refused', async () => {
    const { storage, opfs } = mounted({}, [])
    await storage.onNewStorage(2, '/dl', [])
    await storage.usageOfStorage(2, 1)
    expect(opfs.usageOfStorage).toHaveBeenCalledWith(2, 1)
    expect(storage.refusedFile(2)).toBe(2)
    expect(opfs.refusedFile).toHaveBeenCalledWith(2)
  })

  it('measures a storage by its id, in the browser storage holding it, and none in a folder', async () => {
    const opfs = fakeOpfs()
    const cache = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [], () => null, cache)
    await storage.onNewStorage(1, nativeSavePathFor('abc'), [])
    await storage.onNewStorage(2, sourceSavePathFor('def'), [])
    await storage.onNewStorage(3, '/dl', [])
    await storage.onNewStorage(4, '/cache/' + 'a'.repeat(40), [])
    expect(await Promise.all([1, 2, 3, 4].map((id) => storage.usageOfStorage(id)))).toEqual([null, null, 4321, 4321])
    expect(opfs.usageOfStorage).toHaveBeenCalledTimes(1)
    expect(opfs.usageOfStorage).toHaveBeenCalledWith(3, undefined)
    expect(cache.usageOfStorage).toHaveBeenCalledTimes(1)
    expect(cache.usageOfStorage).toHaveBeenCalledWith(4, undefined)
  })
})

/**
 * The other answer, `no_error`, means "there is nothing to verify", not "everything is fine", and getting that
 * backwards is silent: the torrent starts with an EMPTY have-set, believes it holds nothing, and
 * seeds nothing. A torrent is pointed at this backend precisely because the files ARE there, and it
 * arrives with no resume data, so hashing them is the only way it learns what it has.
 */
describe('the check on startup', () => {
  it('is always a full one, also where the files are not to be seen, and a file that is not there stops it', async () => {
    const { storage, folder } = mounted({ 'a.bin': bytes(1000, 5) }, [{ path: 'a.bin', size: 1000 }])
    expect(await storage.check!(1)).toBe(STORAGE_NEED_FULL_CHECK)
    folder.refuses = () => 'NotAllowedError'
    expect(await storage.check!(1)).toBe(STORAGE_NEED_FULL_CHECK)
    folder.refuses = () => undefined
    folder.files.clear()
    expect(await storage.check!(1)).toBe(STORAGE_NEED_FULL_CHECK)
  })

  it('still asks OPFS about an OPFS torrent', async () => {
    const opfs = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [])
    storage.onNewStorage(2, '/dl/abc', [])
    await storage.check!(2)
    expect(opfs.check).toHaveBeenCalledWith(2)
  })
})

describe('unmounting', () => {
  it('forgets a native storage without telling OPFS about it', async () => {
    const { storage, opfs } = mounted({ 'a.bin': bytes(4, 5) }, [{ path: 'a.bin', size: 4 }])
    await storage.onRemoveStorage(1)
    expect(opfs.onRemoveStorage).not.toHaveBeenCalled()
    // it is no longer native, so the next read falls through to OPFS rather than the folder
    await storage.read(1, 0, 0, 4)
    expect(opfs.read).toHaveBeenCalled()
  })

  // the torrent may be added again where the file is now, and would be checked a second time
  it('says nothing of a file gone in a read that outlives the storage', async () => {
    const { storage, absent } = mounted({}, [{ path: 'a.bin', size: 4 }])
    const late = storage.read(1, 0, 0, 4)
    void storage.onRemoveStorage(1)
    await expect(late).rejects.toThrow(/is gone/)
    expect(absent).not.toHaveBeenCalled()
  })

  it('passes an OPFS unmount down', async () => {
    const opfs = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [])
    storage.onNewStorage(3, '/dl/abc', [])
    await storage.onRemoveStorage(3)
    expect(opfs.onRemoveStorage).toHaveBeenCalledWith(3)
  })
})

describe('the cache root', () => {
  it('hands a /cache torrent to the chunked storage and every other browser path to OPFS', async () => {
    const opfs = fakeOpfs()
    const cache = fakeOpfs()
    const storage = createHybridStorage(opfs, () => [], () => null, cache)
    const cached = '/cache/' + 'a'.repeat(40)
    const plain = '/dl/' + 'b'.repeat(40)
    await storage.onNewStorage(1, cached, [{ path: 'a.mkv', size: 10 }])
    await storage.onNewStorage(2, plain, [{ path: 'b.mkv', size: 10 }])
    await storage.read(1, 0, 0, 4)
    await storage.write(1, 0, 0, bytes(4, 1))
    await storage.deleteFiles!(1, 0)
    await storage.usageOf(cached)
    storage.refusedFile(1)
    await storage.read(2, 0, 0, 4)
    await storage.check!(1)
    await storage.release!(1)
    await storage.stop!(1)
    storage.onRemoveStorage(1)
    // read as mocks, not as the storage's methods
    const [toCache, toOpfs] = [cache, opfs] as unknown as Record<string, ReturnType<typeof vi.fn>>[]
    for (const call of ['check', 'release', 'stop', 'onRemoveStorage']) {
      expect(toCache![call], call).toHaveBeenCalledWith(1)
      expect(toOpfs![call], call).not.toHaveBeenCalled()
    }
    expect(toCache!.onNewStorage).toHaveBeenCalledWith(1, cached, expect.anything())
    expect(toCache!.read).toHaveBeenCalledWith(1, 0, 0, 4)
    expect(toCache!.write).toHaveBeenCalledTimes(1)
    expect(toCache!.deleteFiles).toHaveBeenCalledWith(1, 0)
    expect(toCache!.usageOf).toHaveBeenCalledWith(cached)
    expect(toCache!.refusedFile).toHaveBeenCalledWith(1)
    expect(toOpfs!.read).toHaveBeenCalledWith(2, 0, 0, 4)
    expect(toOpfs!.read).toHaveBeenCalledTimes(1)
    expect(toOpfs!.write).not.toHaveBeenCalled()
  })
})

describe('a torrent added where the storage is full', () => {
  it.each(['/dl/', '/cache/'])('is set up by its next write or read once there is room, under %s', async (place) => {
    const room = { bytes: Infinity, taken: true }
    installOpfs(memoryDir('', [], room))
    const storage = createHybridStorage(createResilientStorage(), () => [], () => null, createChunkedStorage())
    const full = { name: 'QuotaExceededError' }
    // the engine asks this once
    await expect(Promise.resolve(storage.onNewStorage(1, place + 'a'.repeat(40), [{ path: 'one.mkv', size: 10 }]))).rejects.toMatchObject(full)
    expect(storage.refusedFile(1)).toBe(-1)
    await expect(Promise.resolve(storage.read(1, 0, 0, 4))).rejects.toMatchObject(full)
    await expect(Promise.resolve(storage.write(1, 0, 0, bytes(4, 7)))).rejects.toMatchObject(full)

    room.taken = false
    // the engine reads a piece for its check without waiting for its write
    const written = storage.write(1, 0, 0, bytes(4, 7))
    expect(await storage.read(1, 0, 0, 4)).toEqual(bytes(4, 7))
    await written
  })

  it('says which file there was no room to make', async () => {
    const room = { bytes: Infinity, taken: false }
    installOpfs(memoryDir('', [], room))
    const storage = createChunkedStorage()
    await storage.onNewStorage(1, '/cache/' + 'a'.repeat(40), [{ path: 'one.mkv', size: 10 }, { path: 'two.mkv', size: 10 }])
    room.taken = true
    await expect(Promise.resolve(storage.write(1, 1, 0, bytes(4, 7)))).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(storage.refusedFile(1)).toBe(1)
  })
})

describe('the reserve downloads the person keeps leave for a temporary film', () => {
  // a folder torrent is the person's own and kept, so only its storage keeps it out of the reserve's reach
  it('never reaches a torrent in their folder, whose bytes are not in browser storage', async () => {
    installOpfs(memoryDir(''))
    const asked: number[] = []
    const refuseAll: Admit = (id) => { asked.push(id); return false }
    const storage = createHybridStorage(createResilientStorage(refuseAll), () => [personFolder({ 'film.mkv': bytes(1000, 5) }).handle], undefined, createChunkedStorage(1024, refuseAll))
    storage.onNewStorage(1, nativeSavePathFor('abc'), [{ path: 'film.mkv', size: 1000 }])
    await storage.onNewStorage(2, '/dl/' + 'b'.repeat(40), [{ path: 'own.mkv', size: 1000 }])

    expect(await storage.read(1, 0, 0, 16)).toEqual(bytes(16, 5))
    expect(await storage.check!(1)).toBe(STORAGE_NEED_FULL_CHECK)
    expect(storage.refusedFile(1)).toBeUndefined()
    expect(await storage.usageOf(nativeSavePathFor('abc'))).toBe(0)

    // THE CONTROL: the reserve is live in this storage, and refuses a download kept in browser storage beside it
    await expect(Promise.resolve().then(() => storage.write(2, 0, 0, bytes(16, 1)))).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(asked).toEqual([2])
  })
})
