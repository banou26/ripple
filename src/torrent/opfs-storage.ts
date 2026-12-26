import type { StorageBackend } from 'libtorrent-wasm/types'

import { OPFSStorage, STORAGE_NEED_FULL_CHECK } from 'libtorrent-wasm/opfs'
import { createSyncAccessHandle as held, write } from '@banou/ponyfill/file-system'

const RETRY_DELAYS = [50, 150, 400, 900, 1_500]

export const isFatal = (error: unknown) => (error as { name?: string })?.name === 'QuotaExceededError'

/**
 * Asked before a write grows what libtorrent's storage `id` is charged by `growth` bytes. False refuses the write as the
 * browser does for want of room.
 */
export type Admit = (id: number, growth: number) => boolean

export const admitWrite = (admit: Admit | undefined, id: number, growth: number) => {
  if (growth > 0 && admit && !admit(id, growth)) throw new DOMException('kept for temporary films', 'QuotaExceededError')
}

// a worker-only call the DOM typings do not carry
type SyncAccessible = { createSyncAccessHandle: () => Promise<FileSystemSyncAccessHandle> }

/** `@banou/ponyfill`'s call, which holds `file` until Chrome answers. */
export const createSyncAccessHandle = (file: FileSystemFileHandle) => held(file as unknown as SyncAccessible)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Runs a disk operation, and on a failure drops its handles and tries again, since libtorrent stops a torrent on one
 * failed operation and a worker on its way out can still hold the lock (`NoModificationAllowedError`). Not for a refusal
 * for room, which is noted in `refused` with its file, or -1 for the torrent's folder, nor while the storage is deleted
 * (`dying`). A sync success returns sync, for the streaming hot path.
 */
export const retrying = (dying: Set<number>, refused: Map<number, number>) => {
  const retryAfter = async <T>(id: number, fileIndex: number, evict: () => void, op: () => T | Promise<T>, first: unknown): Promise<T> => {
    let last = first
    for (const delay of RETRY_DELAYS) {
      if (isFatal(last)) break
      evict()
      await sleep(delay)
      if (dying.has(id)) throw last
      try { return await op() } catch (error) { last = error }
    }
    if (isFatal(last)) refused.set(id, fileIndex)
    throw last
  }
  return <T>(id: number, fileIndex: number, evict: () => void, op: () => T | Promise<T>): T | Promise<T> => {
    try {
      const result = op()
      if (result instanceof Promise) return result.catch((error) => retryAfter(id, fileIndex, evict, op, error))
      return result
    } catch (error) {
      return retryAfter(id, fileIndex, evict, op, error)
    }
  }
}

// OPFSStorage's own fields: it has no public way to drop one cached handle, to measure a torrent, or to write through
// `@banou/ponyfill`, whose `write` turns Firefox's short count into Chromium's `QuotaExceededError`.
type StorageInternals = {
  storages?: Map<number, {
    rootDir?: FileSystemDirectoryHandle
    files?: Map<number, { close: () => void, getSize: () => number }>
    fileMeta?: Array<{ path: string, size: number }>
  }>
  openFile: (id: number, fileIndex: number) => FileSystemSyncAccessHandle | Promise<FileSystemSyncAccessHandle>
}

export type MeasurableStorage = StorageBackend & {
  /** Bytes the origin is charged for the torrent last mounted at `savePath`, or null when none is. */
  usageOf: (savePath: string) => Promise<number | null>
  /**
   * The same for libtorrent's storage `id` (`TorrentFiles.storageIndex`), or for its file `fileIndex` alone. Null when its
   * bytes are not in browser storage. By id, since every torrent added from a .torrent shares one save path.
   */
  usageOfStorage: (id: number, fileIndex?: number) => Promise<number | null>
  /** The file the browser last had no room for, or -1 for the torrent's folder, until the torrent is mounted again. */
  refusedFile: (id: number) => number | undefined
  /**
   * Keeps the first `head` bytes of a file in place and its bytes from `tail` on in a parts file
   * (`.ripple-parts/<fileIndex>-<tail>`), so the origin is not charged for what lies between. `tail` is where the file's
   * last piece starts, and stays the same once set. Null removes the parts file, and a `head` of 0 the file itself.
   */
  cutFile?: (id: number, fileIndex: number, head: number, tail: number | null) => Promise<void>
}

/** In the torrent's own save directory. */
export const PARTS_DIR = '.ripple-parts'

type Part = { from: number, dir: FileSystemDirectoryHandle, name: string, file: FileSystemFileHandle, open?: FileSystemSyncAccessHandle | Promise<FileSystemSyncAccessHandle> }

const notFound = (error: unknown) => {
  if ((error as { name?: string })?.name === 'NotFoundError') return null
  throw error
}

// joined without a promise when neither side is one, for the streaming hot path
const both = <A, B, T>(a: A | Promise<A>, b: B | Promise<B>, join: (a: A, b: B) => T): T | Promise<T> =>
  a instanceof Promise || b instanceof Promise ? Promise.all([a, b]).then(([x, y]) => join(x, y)) : join(a, b)

export const createResilientStorage = (admit?: Admit): MeasurableStorage => {
  const storage = new OPFSStorage()
  // a retry re-opens with create:true, so inside a delete it would leave the file behind
  const dying = new Set<number>()
  // an add is the only place where libtorrent's storage id and the save path are seen together
  const idBySavePath = new Map<string, number>()
  const refused = new Map<number, number>()

  const internals = storage as unknown as StorageInternals

  const evictHandle = (id: number, fileIndex: number) => {
    const entry = internals.storages?.get(id)
    const handle = entry?.files?.get(fileIndex)
    if (!handle) return
    entry!.files!.delete(fileIndex)
    try { handle.close() } catch { }
  }

  // Measured, not taken from the bytes downloaded: OPFS charges a file's extent, so a video whose index at the end was
  // read is charged in full. `getSize()` on an open handle, since `getFile()` needs a lock that handle holds.
  const usageOfFiles = async (id: number, only?: number): Promise<number | null> => {
    const entry = internals.storages?.get(id)
    if (!entry?.fileMeta || !entry.rootDir) return null
    let total = 0
    for (let fileIndex = 0; fileIndex < entry.fileMeta.length; fileIndex++) {
      if (only !== undefined && fileIndex !== only) continue
      const open = entry.files?.get(fileIndex)
      if (open) {
        try { total += open.getSize(); continue } catch { /* closing under us: fall through */ }
      }
      const segments = entry.fileMeta[fileIndex]!.path.split('/').filter(Boolean)
      const name = segments.pop()
      if (!name) continue
      let dir: FileSystemDirectoryHandle | null = entry.rootDir
      for (const segment of segments) dir = dir ? await dir.getDirectoryHandle(segment).catch(() => null) : null
      if (!dir) continue
      // absent is the ordinary answer for a file not written yet
      total += await dir.getFileHandle(name).then((fh) => fh.getFile()).then((f) => f.size).catch(() => 0)
    }
    return total
  }

  const retry = retrying(dying, refused)
  const guard = <T>(id: number, fileIndex: number, op: () => T | Promise<T>): T | Promise<T> =>
    retry(id, fileIndex, () => evictHandle(id, fileIndex), op)

  const put = (id: number, handle: FileSystemSyncAccessHandle, at: number, bytes: Uint8Array) => {
    admitWrite(admit, id, at + bytes.length - handle.getSize())
    write(handle, bytes, { at })
  }

  const writeAt = (id: number, fileIndex: number, offset: number, bytes: Uint8Array) => {
    const handle = internals.openFile(id, fileIndex)
    return handle instanceof Promise ? handle.then((h) => put(id, h, offset, bytes)) : put(id, handle, offset, bytes)
  }

  const parts = new Map<number, Map<number, Part>>()
  const partOf = (id: number, fileIndex: number) => parts.get(id)?.get(fileIndex)
  // a storage's parts files are listed before any of its reads or writes, which the engine starts without waiting
  const mounting = new Map<number, Promise<void>>()
  // a cut waits for the reads and writes of its file still running, and new ones wait for the cut
  const cutting = new Map<string, Promise<void>>()
  const running = new Map<string, Set<Promise<unknown>>>()
  const key = (id: number, fileIndex: number) => `${id}:${fileIndex}`
  // a torrent whose own content is named PARTS_DIR keeps no parts files, so its files are never taken for them
  const holdsPartsDir = (id: number) => !!internals.storages?.get(id)?.fileMeta?.some(({ path }) => path.split('/').find(Boolean) === PARTS_DIR)

  const openPart = (part: Part) => {
    if (!part.open) {
      const opening: Promise<FileSystemSyncAccessHandle> = createSyncAccessHandle(part.file).then((handle) => {
        if (part.open === opening) part.open = handle
        return handle
      })
      part.open = opening
    }
    return part.open
  }
  const closePart = (part: Part) => {
    const open = part.open
    part.open = undefined
    if (open instanceof Promise) void open.then((handle) => handle.close(), () => {})
    else try { open?.close() } catch { }
  }
  const closeParts = (id: number) => { for (const part of parts.get(id)?.values() ?? []) closePart(part) }

  const readPart = (id: number, fileIndex: number, part: Part, at: number, len: number) => retry(id, fileIndex, () => closePart(part), () => {
    const read = (handle: FileSystemSyncAccessHandle) => {
      const out = new Uint8Array(len)
      const got = handle.read(out, { at })
      if (got < len) out.fill(0, got)
      return out
    }
    const handle = openPart(part)
    return handle instanceof Promise ? handle.then(read) : read(handle)
  })

  const writePart = (id: number, fileIndex: number, part: Part, at: number, bytes: Uint8Array) => retry(id, fileIndex, () => closePart(part), () => {
    const handle = openPart(part)
    return handle instanceof Promise ? handle.then((h) => put(id, h, at, bytes)) : put(id, handle, at, bytes)
  })

  // only a page's read crosses a piece's start, never the engine's own requests
  const readAt = (id: number, fileIndex: number, offset: number, len: number): Uint8Array | Promise<Uint8Array> => {
    const part = partOf(id, fileIndex)
    const main = (at: number, n: number) => guard(id, fileIndex, () => storage.read(id, fileIndex, at, n))
    if (!part || offset + len <= part.from) return main(offset, len)
    if (offset >= part.from) return readPart(id, fileIndex, part, offset - part.from, len)
    const cut = part.from - offset
    return both(main(offset, cut), readPart(id, fileIndex, part, 0, len - cut), (below, above) => {
      const out = new Uint8Array(len)
      out.set(below)
      out.set(above, cut)
      return out
    })
  }

  const writeTo = (id: number, fileIndex: number, offset: number, bytes: Uint8Array): void | Promise<void> => {
    const part = partOf(id, fileIndex)
    const main = (at: number, b: Uint8Array) => guard(id, fileIndex, () => writeAt(id, fileIndex, at, b))
    if (!part || offset + bytes.length <= part.from) return main(offset, bytes)
    if (offset >= part.from) return writePart(id, fileIndex, part, offset - part.from, bytes)
    const cut = part.from - offset
    return both(main(offset, bytes.subarray(0, cut)), writePart(id, fileIndex, part, 0, bytes.subarray(cut)), () => undefined)
  }

  const routed = <T>(id: number, fileIndex: number, op: () => T | Promise<T>): T | Promise<T> => {
    const wait = mounting.get(id) ?? cutting.get(key(id, fileIndex))
    if (wait) return wait.then(() => routed(id, fileIndex, op))
    const result = op()
    if (result instanceof Promise) {
      const k = key(id, fileIndex)
      const set = running.get(k) ?? new Set()
      running.set(k, set.add(result))
      void result.catch(() => {}).finally(() => { set.delete(result); if (!set.size) running.delete(k) })
    }
    return result
  }

  // null when the file is not there: it is not made, as a read would make it
  const located = async (id: number, fileIndex: number) => {
    const entry = internals.storages?.get(id)
    const segments = entry?.fileMeta?.[fileIndex]?.path.split('/').filter(Boolean) ?? []
    const name = segments.pop()
    let dir: FileSystemDirectoryHandle | null = entry?.rootDir ?? null
    for (const segment of segments) dir = dir && await dir.getDirectoryHandle(segment).catch(notFound)
    if (!dir || !name || !await dir.getFileHandle(name).catch(notFound)) return null
    return { dir, name }
  }

  // A file still longer than where its part starts is a cut that stopped halfway: its own bytes are the ones to keep, and
  // they are moved again.
  const settle = async (id: number, fileIndex: number, part: Part) => {
    const at = await located(id, fileIndex)
    if (!at) return
    // without a handle where none is open, so a mount opens no file it has nothing to move in
    const open = internals.storages?.get(id)?.files?.get(fileIndex)
    const size = open ? open.getSize() : (await (await at.dir.getFileHandle(at.name)).getFile()).size
    if (size <= part.from) return
    const main = await internals.openFile(id, fileIndex)
    const moved = new Uint8Array(size - part.from)
    main.read(moved, { at: part.from })
    const into = await openPart(part)
    write(into, moved, { at: 0 })
    into.truncate(moved.length)
    into.flush()
    main.truncate(part.from)
    main.flush()
  }

  const loadParts = async (id: number) => {
    const dir = !holdsPartsDir(id) && await internals.storages?.get(id)?.rootDir?.getDirectoryHandle(PARTS_DIR).catch(notFound)
    if (!dir) return
    const found = new Map<number, Part>()
    for await (const handle of (dir as unknown as { values: () => AsyncIterable<FileSystemHandle> }).values()) {
      const named = /^(\d+)-(\d+)$/.exec(handle.name)
      if (handle.kind === 'file' && named) found.set(Number(named[1]), { from: Number(named[2]), dir, name: handle.name, file: handle as FileSystemFileHandle })
    }
    parts.set(id, found)
    for (const [fileIndex, part] of found) await settle(id, fileIndex, part)
  }

  const keepHead = async (id: number, fileIndex: number, head: number) => {
    const at = await located(id, fileIndex)
    if (!at) return
    evictHandle(id, fileIndex)
    if (!head) return at.dir.removeEntry(at.name)
    const handle = await internals.openFile(id, fileIndex)
    if (handle.getSize() <= head) return
    handle.truncate(head)
    handle.flush()
  }

  const cutFile = async (id: number, fileIndex: number, head: number, tail: number | null) => {
    await mounting.get(id)
    const k = key(id, fileIndex)
    for (let wait = cutting.get(k); wait; wait = cutting.get(k)) await wait
    if (tail !== null && head >= tail && partOf(id, fileIndex)) return
    let done = () => {}
    cutting.set(k, new Promise<void>((resolve) => { done = resolve }))
    try {
      await Promise.allSettled([...running.get(k) ?? []])
      const entry = internals.storages?.get(id)
      if (!entry?.rootDir || !entry.fileMeta) throw new Error(`unknown storage ${id}`)
      if (holdsPartsDir(id)) throw new Error(`storage ${id} has a file under ${PARTS_DIR}`)
      let part = partOf(id, fileIndex)
      if (tail !== null && !part) {
        const dir = await entry.rootDir.getDirectoryHandle(PARTS_DIR, { create: true })
        const name = `${fileIndex}-${tail}`
        part = { from: tail, dir, name, file: await dir.getFileHandle(name, { create: true }) }
        parts.set(id, (parts.get(id) ?? new Map<number, Part>()).set(fileIndex, part))
      } else if (tail === null && part) {
        closePart(part)
        parts.get(id)?.delete(fileIndex)
        await part.dir.removeEntry(part.name)
        part = undefined
      }
      if (part) await settle(id, fileIndex, part)
      await keepHead(id, fileIndex, head)
    } finally {
      cutting.delete(k)
      done()
    }
  }

  const usageOfStorage = async (id: number, only?: number): Promise<number | null> => {
    const total = await usageOfFiles(id, only)
    if (total === null) return null
    let inParts = 0
    for (const [fileIndex, part] of parts.get(id) ?? []) {
      if (only !== undefined && fileIndex !== only) continue
      const open = part.open
      inParts += open && !(open instanceof Promise) ? open.getSize() : await part.file.getFile().then((f) => f.size, () => 0)
    }
    return total + inParts
  }

  return {
    usageOf: async (savePath) => {
      const id = idBySavePath.get(savePath)
      return id === undefined ? null : usageOfStorage(id)
    },
    usageOfStorage,
    refusedFile: (id) => refused.get(id),
    cutFile,
    onNewStorage: (id, savePath, files) => {
      dying.delete(id)
      refused.delete(id)
      idBySavePath.set(savePath, id)
      closeParts(id)
      parts.delete(id)
      // a listing that fails refuses every read and write until the next mount, rather than serve zeros
      const mounted = Promise.resolve(guard(id, -1, () => storage.onNewStorage(id, savePath, files))).then(() => guard(id, -1, () => loadParts(id)))
      mounting.set(id, mounted)
      mounted.then(() => { if (mounting.get(id) === mounted) mounting.delete(id) }, () => {})
      return mounted
    },
    onRemoveStorage: (id) => {
      dying.add(id)
      for (const [savePath, mounted] of idBySavePath) if (mounted === id) idBySavePath.delete(savePath)
      closeParts(id)
      parts.delete(id)
      mounting.delete(id)
      return storage.onRemoveStorage(id)
    },
    read: (id, fileIndex, offset, len) => routed(id, fileIndex, () => readAt(id, fileIndex, offset, len)),
    write: (id, fileIndex, offset, bytes) => routed(id, fileIndex, () => writeTo(id, fileIndex, offset, bytes)),
    // release and stop are routine, so they must not mark the storage dying
    release: (id) => { closeParts(id); return storage.release(id) },
    // a rejection would reach the engine as a disk error and stop the torrent
    check: (id) => storage.check(id).catch(() => STORAGE_NEED_FULL_CHECK),
    deleteFiles: async (id, flags) => {
      dying.add(id)
      closeParts(id)
      const root = internals.storages?.get(id)?.rootDir
      await storage.deleteFiles(id, flags)
      await root?.removeEntry(PARTS_DIR, { recursive: true }).catch(() => {})
    },
    stop: (id) => { closeParts(id); return storage.stop(id) },
  }
}
