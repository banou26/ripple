import { expose } from 'osra'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createClientHost, createConnectionHub } from '../../src/client-api/host'
import { CLIENT_MAX_READ_BYTES, createRipple, RIPPLE_PROTOCOL } from '../../src/sdk'
import type { RippleHub } from '../../src/sdk'
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'
import { cacheSavePathFor } from '../../src/torrent/library'
import type { StorageFull } from '../../src/torrent/storage-budget'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { NO_TOTALS, NO_UPTIME } from '../../src/torrent/uptime'

const expectBytesEqual = (actual: Uint8Array, expected: Uint8Array) => {
  expect(actual.byteLength).toBe(expected.byteLength)
  expect(Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength).equals(
    Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength),
  )).toBe(true)
}

const HASH_A = '0123456789abcdef0123456789abcdef01234567'
const MAGNET_A = `magnet:?xt=urn:btih:${HASH_A}&dn=Show`
const HASH_B = 'fedcba9876543210fedcba9876543210fedcba98'
const MAGNET_B = `magnet:?xt=urn:btih:${HASH_B}&dn=SavedMovie`

const bencode = (value: unknown): Uint8Array => {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const write = (v: unknown) => {
    if (typeof v === 'number') {
      parts.push(enc.encode(`i${v}e`))
    } else if (typeof v === 'string') {
      const bytes = enc.encode(v)
      parts.push(enc.encode(`${bytes.byteLength}:`), bytes)
    } else if (v instanceof Uint8Array) {
      parts.push(enc.encode(`${v.byteLength}:`), v)
    } else if (Array.isArray(v)) {
      parts.push(enc.encode('l'))
      for (const item of v) write(item)
      parts.push(enc.encode('e'))
    } else if (v && typeof v === 'object') {
      parts.push(enc.encode('d'))
      for (const key of Object.keys(v).sort()) {
        write(key)
        write((v as Record<string, unknown>)[key])
      }
      parts.push(enc.encode('e'))
    }
  }
  write(value)
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

const makeTorrentFileBytes = (name: string, files: { path: string[], length: number }[], pieceLength = 16384): Uint8Array => {
  const total = files.reduce((sum, f) => sum + f.length, 0)
  const numPieces = Math.max(1, Math.ceil(total / pieceLength))
  return bencode({
    announce: 'https://tracker.example/announce',
    info: {
      name,
      'piece length': pieceLength,
      pieces: new Uint8Array(numPieces * 20),
      files: files.map((f) => ({ length: f.length, path: f.path })),
    },
  })
}

const bitfieldFrom = (numPieces: number, pieceLength: number, totalLength: number, heldPieces: number[]) => {
  const pieces = new Uint8Array(Math.ceil(numPieces / 8))
  for (const p of heldPieces) {
    pieces[p >> 3]! |= 0x80 >> (p & 7)
  }
  return { numPieces, pieceLength, length: totalLength, pieces }
}

type ViewerRecord = {
  handle: number
  fileIndex: number
  fromOffset: number
  held: boolean
  bulk: boolean
}

const createMockTorrentClient = (options?: { storageUnavailable?: boolean }) => {
  let snapshots: TorrentSnapshot[] = []
  let viewerSeq = 0
  let handleSeq = 10
  const stateCbs = new Set<(torrents: TorrentSnapshot[]) => void>()
  const addAnswerCbs = new Set<(answer: { addId: string, added: boolean, already: boolean }) => void>()
  const storageFullCbs = new Set<(full: StorageFull) => void>()
  const storageUnavailableCbs = new Set<() => void>()
  const workerErrorCbs = new Set<(error: { message: string, fatal: boolean }) => void>()
  const resetCbs = new Set<() => void>()

  const watches = new Map<string, ViewerRecord>()
  const filePayloads = new Map<string, Uint8Array>()
  const addCalls: { kind: 'magnet' | 'torrent', magnet?: string, bytes?: Uint8Array, opts: Record<string, unknown> }[] = []
  const cancelReadCalls: number[] = []
  const reservedHashes: { infoHash: string, on: boolean }[] = []

  const pendingReadResolvers = new Map<number, {
    fileKey: string
    offset: number
    len: number
    resolve: (data: Uint8Array) => void
    reject: (err: Error) => void
  }>()
  let readSeq = 0
  let deferReads = false

  const emitState = (next: TorrentSnapshot[]) => {
    snapshots = next
    for (const cb of [...stateCbs]) cb(snapshots)
  }

  const setPlanSpy = vi.fn()
  const removeSpy = vi.fn()
  const setTemporarySpy = vi.fn()
  const setLocationSpy = vi.fn()
  const pauseSpy = vi.fn()
  const resumeSpy = vi.fn()

  const client: TorrentClient = {
    ready: Promise.resolve(),
    onState: (cb) => { stateCbs.add(cb); if (snapshots.length) cb(snapshots); return () => stateCbs.delete(cb) },
    onList: () => () => {},
    onStorageUnavailable: (cb) => {
      storageUnavailableCbs.add(cb)
      if (options?.storageUnavailable) cb()
      return () => storageUnavailableCbs.delete(cb)
    },
    onStorageFull: (cb) => { storageFullCbs.add(cb); return () => storageFullCbs.delete(cb) },
    onWorkerError: (cb) => { workerErrorCbs.add(cb); return () => workerErrorCbs.delete(cb) },
    onAddFailed: () => () => {},
    onAddAnswer: (cb) => { addAnswerCbs.add(cb); return () => addAnswerCbs.delete(cb) },
    onReachable: () => () => {},
    onInboundNow: () => () => {},
    onDhtNodes: () => () => {},
    onTransport: () => () => {},
    onDetail: () => () => {},
    inspect: () => {},
    torrentDetail: async () => null,
    setFlags: () => {},
    reannounce: () => {},
    addTrackers: async () => [],
    moveInQueue: () => {},
    setLimits: () => {},
    setSessionLimits: () => {},
    setSeedingPolicy: () => {},
    onRateLimits: () => () => {},
    latestRateLimits: () => null,
    onOwnership: () => () => {},
    owns: () => true,
    onEngineReset: (cb) => { resetCbs.add(cb); return () => resetCbs.delete(cb) },
    importList: () => {},
    clearList: () => {},
    addMagnet: (magnet, opts: { addId?: string, ephemeral?: boolean, [k: string]: unknown } = {}) => {
      addCalls.push({ kind: 'magnet', magnet, opts })
      if (opts.addId) {
        const addId = opts.addId
        queueMicrotask(() => {
          const existing = snapshots.find((s) => s.magnet.includes(magnet.slice(magnet.indexOf('btih:'))))
          if (!existing) {
            const h = ++handleSeq
            const baseSnap: TorrentSnapshot = {
              handle: h,
              uptime: { ...NO_UPTIME },
              sessionUptime: { ...NO_UPTIME },
              totals: { ...NO_TOTALS, ...NO_UPTIME },
              magnet,
              files: null,
              status: {
                state: 2, progress: 0, totalDone: 0, totalWanted: 0, totalWantedDone: 0,
                downloadRate: 0, uploadRate: 0, numPeers: 1, numSeeds: 1,
                numPiecesTotal: 0, numPiecesHave: 0, hasMetadata: false,
                paused: false, autoManaged: true, sequential: false, flags: 0, queuePosition: 0,
                allTimeDownload: 0, allTimeUpload: 0, sessionDownload: 0, sessionUpload: 0,
                sessionPayloadDownload: 0, sessionPayloadUpload: 0, wasted: 0,
                swarmSeeds: 1, swarmPeers: 1, numConnections: 1, connectionsLimit: 50,
                availability: 1, activeSeconds: 0, seedingSeconds: 0, addedAt: 1, completedAt: 0,
                lastSeenComplete: 0, hadIncoming: false, savePath: '/cache/x', errorCode: 0, error: '',
              },
              bitfield: null,
              recovery: null,
              userPaused: false,
              windowed: false,
              ephemeral: opts.ephemeral === true,
              swarmDownloads: -1,
              displayDownloadRate: 0,
            }
            emitState([...snapshots, baseSnap])
          }
          for (const cb of [...addAnswerCbs]) cb({ addId, added: true, already: false })
        })
      }
    },
    addTorrentFile: (bytes, opts: { addId?: string, [k: string]: unknown } = {}) => {
      addCalls.push({ kind: 'torrent', bytes: new Uint8Array(bytes), opts })
      if (opts.addId) {
        const addId = opts.addId
        queueMicrotask(() => {
          for (const cb of [...addAnswerCbs]) cb({ addId, added: true, already: false })
        })
      }
    },
    createSource: () => {},
    startSource: () => {},
    start: () => {},
    startMany: () => {},
    removeMissing: () => {},
    read: (handle, fileIndex, offset, len, _prioritize, _viewer, signal) => {
      const id = ++readSeq
      if (signal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      const key = `${handle}:${fileIndex}`
      const payload = filePayloads.get(key)
      if (!deferReads && payload) {
        return Promise.resolve(payload.slice(offset, offset + len))
      }
      return new Promise<Uint8Array>((resolve, reject) => {
        pendingReadResolvers.set(id, { fileKey: key, offset, len, resolve, reject })
        signal?.addEventListener('abort', () => {
          pendingReadResolvers.delete(id)
          cancelReadCalls.push(id)
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    },
    pause: pauseSpy,
    resume: resumeSpy,
    forceStart: () => {},
    retry: () => {},
    recheck: () => {},
    remove: removeSpy,
    flushResume: () => {},
    relocate: () => {},
    setLocation: setLocationSpy,
    reserveStorage: (infoHash, on) => { reservedHashes.push({ infoHash, on }) },
    setTemporary: setTemporarySpy,
    setPlan: setPlanSpy,
    deleteFile: () => {},
    deleteLocalFiles: () => {},
    setFolder: () => {},
    exportStart: async () => null,
    exportChunk: async () => new Uint8Array(0),
    exportEnd: () => {},
    importStart: async () => {},
    importTorrent: () => {},
    newViewerId: () => `viewer:${++viewerSeq}`,
    watch: (viewer, handle, fileIndex, fromOffset = 0, _readLen, held = false, bulk = false) => {
      watches.set(viewer, { handle, fileIndex, fromOffset, held, bulk })
    },
    prepare: () => {},
    unwatch: (viewer) => {
      watches.delete(viewer)
    },
    destroy: () => {},
    useTransport: () => {},
    closeSockets: async () => {},
    latestList: () => null,
    latestState: () => snapshots,
    latestReachable: () => null,
    latestInboundNow: () => null,
    latestDhtNodes: () => null,
    latestTransport: () => null,
    started: () => true,
    onEngineResetRaw: undefined as any,
    sendRaw: () => {},
    ask: async () => {},
    onRaw: () => () => {},
  } as unknown as TorrentClient

  return {
    client,
    snapshots: () => snapshots,
    emitState,
    emitAddAnswer: (ans: { addId: string, added: boolean, already: boolean }) => {
      for (const cb of [...addAnswerCbs]) cb(ans)
    },
    emitStorageFull: (full: StorageFull) => {
      for (const cb of [...storageFullCbs]) cb(full)
    },
    emitStorageUnavailable: () => {
      for (const cb of [...storageUnavailableCbs]) cb()
    },
    emitWorkerError: (message: string, fatal: boolean) => {
      for (const cb of [...workerErrorCbs]) cb({ message, fatal })
    },
    emitReset: () => {
      snapshots = []
      for (const cb of [...resetCbs]) cb()
    },
    setFilePayload: (handle: number, fileIndex: number, data: Uint8Array) => {
      filePayloads.set(`${handle}:${fileIndex}`, data)
    },
    setDeferReads: (on: boolean) => { deferReads = on },
    flushPendingReads: () => {
      for (const [id, entry] of [...pendingReadResolvers]) {
        pendingReadResolvers.delete(id)
        const payload = filePayloads.get(entry.fileKey) ?? new Uint8Array(0)
        entry.resolve(payload.slice(entry.offset, entry.offset + entry.len))
      }
    },
    watches,
    addCalls,
    cancelReadCalls,
    reservedHashes,
    pendingReadResolvers,
    spies: { setPlanSpy, removeSpy, setTemporarySpy, setLocationSpy, pauseSpy, resumeSpy },
  }
}

const makeSnapshot = (params: {
  handle: number
  magnet: string
  ephemeral: boolean
  files: { path: string, size: number, offset: number, pad?: boolean }[]
  pieceLength: number
  heldPieces: number[]
  state?: number
  downloadRate?: number
  errorCode?: number
  error?: string
  tooBig?: boolean
}): TorrentSnapshot => {
  const totalSize = params.files.reduce((sum, f) => sum + f.size, 0)
  const contentSize = params.files.filter((f) => !f.pad).reduce((sum, f) => sum + f.size, 0)
  const numPieces = Math.max(1, Math.ceil(totalSize / params.pieceLength))
  return {
    handle: params.handle,
    uptime: { ...NO_UPTIME, activeSeconds: 1 },
    sessionUptime: { ...NO_UPTIME, activeSeconds: 1 },
    totals: { ...NO_TOTALS, ...NO_UPTIME, activeSeconds: 1 },
    magnet: params.magnet,
    files: {
      storageIndex: 0,
      pieceLength: params.pieceLength,
      numPieces,
      totalSize,
      contentSize,
      files: params.files.map((f) => ({ path: f.path, size: f.size, offset: f.offset, pad: f.pad === true })),
    },
    status: {
      state: params.state ?? 3,
      progress: heldPiecesRatio(numPieces, params.heldPieces),
      totalDone: 0,
      totalWanted: contentSize,
      totalWantedDone: 0,
      downloadRate: params.downloadRate ?? 0,
      uploadRate: 0,
      numPeers: 2,
      numSeeds: 1,
      numPiecesTotal: numPieces,
      numPiecesHave: params.heldPieces.length,
      hasMetadata: true,
      paused: false,
      autoManaged: true,
      sequential: false,
      flags: 0,
      queuePosition: -1,
      allTimeDownload: 0,
      allTimeUpload: 0,
      sessionDownload: 0,
      sessionUpload: 0,
      sessionPayloadDownload: 0,
      sessionPayloadUpload: 0,
      wasted: 0,
      swarmSeeds: 1,
      swarmPeers: 2,
      numConnections: 2,
      connectionsLimit: 50,
      availability: 1,
      activeSeconds: 1,
      seedingSeconds: 0,
      addedAt: 1,
      completedAt: 0,
      lastSeenComplete: 0,
      hadIncoming: false,
      savePath: params.ephemeral ? cacheSavePathFor(HASH_A) : `/dl/${HASH_B}`,
      errorCode: params.errorCode ?? 0,
      error: params.error ?? '',
    },
    bitfield: bitfieldFrom(numPieces, params.pieceLength, totalSize, params.heldPieces),
    recovery: null,
    userPaused: false,
    windowed: params.tooBig === true,
    ...(params.tooBig ? { tooBig: true } : {}),
    ephemeral: params.ephemeral,
    swarmDownloads: -1,
    displayDownloadRate: params.downloadRate ?? 0,
  }
}

const heldPiecesRatio = (numPieces: number, heldPieces: number[]) =>
  numPieces > 0 ? heldPieces.length / numPieces : 0

describe('Ripple client SDK + host hub', () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('adds magnets temporarily, waits for metadata, excludes pad files, and cleans up on release without touching library plans', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async (onClosed) => {
      cleanups.push(() => onClosed?.())
      return hub
    })

    expect(await client.available()).toBe('ready')
    // available() checks hello() without even spinning up the TorrentClient worker
    expect(engine.addCalls).toHaveLength(0)

    const torrent = await client.add({ magnet: MAGNET_A })
    expect(torrent.infoHash).toBe(HASH_A)
    expect(engine.addCalls).toHaveLength(1)
    expect(engine.addCalls[0]?.opts).toMatchObject({ ephemeral: true, hold: true })

    // Pre-seeded library entry would remain untouched too
    const metaWait = torrent.files()

    // Hybrid torrent layout: content file 0, pad file 1 (16384 bytes), content file 2, empty file 3
    engine.emitState([
      makeSnapshot({
        handle: 11,
        magnet: MAGNET_A,
        ephemeral: true,
        pieceLength: 16384,
        heldPieces: [0, 2],
        files: [
          { path: 'Show/ep1.mkv', size: 16384, offset: 0 },
          { path: '.pad/16384', size: 16384, offset: 16384, pad: true },
          { path: 'Show/subs.srt', size: 8192, offset: 32768 },
          { path: 'Show/empty.txt', size: 0, offset: 40960 },
        ],
      }),
    ])

    const files = await metaWait
    expect(files.map((f) => ({ index: f.index, path: f.path, name: f.name, size: f.size, progress: f.progress }))).toEqual([
      { index: 0, path: 'Show/ep1.mkv', name: 'ep1.mkv', size: 16384, progress: 1 },
      { index: 2, path: 'Show/subs.srt', name: 'subs.srt', size: 8192, progress: 1 },
      { index: 3, path: 'Show/empty.txt', name: 'empty.txt', size: 0, progress: 1 },
    ])

    expect(await torrent.file(2)).toMatchObject({ path: 'Show/subs.srt' })
    expect(await torrent.file('Show/subs.srt')).toMatchObject({ index: 2 })
    expect(await torrent.file('subs.srt')).toMatchObject({ index: 2 })
    await expect(torrent.file('missing.txt')).rejects.toMatchObject({ code: 'not-found' })

    // 1 held anchor + 2 non-empty content viewers (index 0 and index 2); 0-byte file skipped from watch
    expect([...engine.watches.values()].filter((w) => w.held)).toHaveLength(1)
    expect([...engine.watches.values()].filter((w) => !w.held).map((w) => w.fileIndex).sort((a, b) => a - b)).toEqual([0, 2])

    await torrent.release()
    expect(torrent.released).toBe(true)
    expect(engine.watches.size).toBe(0)
    expect(engine.spies.setPlanSpy).not.toHaveBeenCalled()
    expect(engine.spies.removeSpy).not.toHaveBeenCalled()
    expect(engine.spies.setTemporarySpy).not.toHaveBeenCalled()
  })

  it('adds .torrent bytes under ephemeral cache path and validates inputs/selection', async () => {
    const engine = createMockTorrentClient()
    const torrentBytes = makeTorrentFileBytes('Pack', [
      { path: ['01.bin'], length: 16384 },
      { path: ['02.bin'], length: 16384 },
    ])

    const origAddTorrentFile = engine.client.addTorrentFile
    engine.client.addTorrentFile = (bytes, opts) => {
      origAddTorrentFile(bytes, opts)
      // Simulate worker resolving handle + magnet on add
      void readTorrentFile(bytes).then((subject) => {
        if (!subject || engine.snapshots().length > 0) return
        engine.emitState([
          makeSnapshot({
            handle: 22,
            magnet: subject.magnet,
            ephemeral: true,
            pieceLength: 16384,
            heldPieces: [],
            files: [
              { path: 'Pack/01.bin', size: 16384, offset: 0 },
              { path: 'Pack/02.bin', size: 16384, offset: 16384 },
            ],
          }),
        ])
      })
    }

    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async () => hub)

    // Invalid selection relative to .torrent metadata is rejected cleanly
    await expect(client.add({ torrentFile: torrentBytes }, { files: [9] })).rejects.toMatchObject({ code: 'invalid' })

    const torrent = await client.add({ torrentFile: torrentBytes }, { files: [1], sequential: true })
    // Real sha1 of info dict matches what worker.ts/torrent-file computes
    expect(engine.addCalls[0]).toMatchObject({
      kind: 'torrent',
      opts: {
        ephemeral: true,
        savePath: cacheSavePathFor(torrent.infoHash),
      },
    })
    expect(engine.addCalls[0]?.opts.wanted).toBeUndefined()
    expect(engine.addCalls[0]?.opts.sequential).toBeUndefined()
    expect(engine.reservedHashes).toEqual([])

    const status1 = await torrent.status()
    expect(status1.files.map((f) => f.selected)).toEqual([false, true])
    expect([...engine.watches.values()].filter((w) => !w.held)).toEqual([
      { handle: 22, fileIndex: 1, fromOffset: 0, held: false, bulk: false },
    ])

    // Switch to file 0, then [] (idle with anchor kept), then null (all)
    const status0 = await torrent.selectFiles([0])
    expect(status0.files.map((f) => f.selected)).toEqual([true, false])
    expect([...engine.watches.values()].filter((w) => !w.held).map((w) => w.fileIndex)).toEqual([0])

    await torrent.selectFiles([])
    expect([...engine.watches.values()].filter((w) => !w.held)).toEqual([])
    expect([...engine.watches.values()].filter((w) => w.held)).toHaveLength(1)

    await expect(torrent.selectFiles([99])).rejects.toMatchObject({ code: 'invalid' })

    await torrent.selectFiles(null)
    expect([...engine.watches.values()].filter((w) => !w.held).map((w) => w.fileIndex)).toEqual([0, 1])

    await torrent[Symbol.asyncDispose]()
    expect(torrent.released).toBe(true)
  })

  it('enforces strict per-connection isolation: callers cannot inspect or read user library torrents or another connection handle', async () => {
    const engine = createMockTorrentClient()
    // Pre-existing saved user library torrent
    engine.emitState([
      makeSnapshot({
        handle: 99,
        magnet: MAGNET_B,
        ephemeral: false,
        pieceLength: 16384,
        heldPieces: [0],
        files: [{ path: 'SavedMovie.mp4', size: 16384, offset: 0 }],
      }),
    ])

    const hubA = createConnectionHub(() => engine.client)
    const hubB = createConnectionHub(() => engine.client)
    cleanups.push(() => { hubA.dispose(); hubB.dispose() })

    // Neither hub can address user's saved library torrent by infoHash or arbitrary handleId
    expect(await hubA.status(HASH_B)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await hubA.selectFiles(HASH_B, [0])).toMatchObject({ ok: false, code: 'not-found' })
    expect(await hubA.read(HASH_B, 0, 0, 10, { readId: 'r1' })).toMatchObject({ ok: false, code: 'not-found' })

    // Connection A adds MAGNET_B (ephemeral: true stays false in worker for saved library row, no UI mutation!)
    const addedA = await hubA.add({ magnet: MAGNET_B })
    expect(addedA.ok).toBe(true)
    if (!addedA.ok) throw new Error('unexpected failure')

    // Connection B cannot see Connection A's handleId OR pre-existing library torrent
    expect(await hubB.status(addedA.value.handleId)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await hubB.selectFiles(addedA.value.handleId, null)).toMatchObject({ ok: false, code: 'not-found' })
    expect(await hubB.read(addedA.value.handleId, 0, 0, 10, { readId: 'r2' })).toMatchObject({ ok: false, code: 'not-found' })
    await hubB.release(addedA.value.handleId)
    expect(await hubA.status(addedA.value.handleId)).toMatchObject({ ok: true })

    // Connection A releasing only drops Connection A's viewers, never calling remove or setPlan on user's saved torrent
    await hubA.release(addedA.value.handleId)
    expect(engine.spies.removeSpy).not.toHaveBeenCalled()
    expect(engine.spies.setPlanSpy).not.toHaveBeenCalled()
    expect(await hubA.status(addedA.value.handleId)).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('supports progress events, waitForComplete, multi-chunk >4MiB reads, byte-range streams, blob/file/arrayBuffer, and cancellation', async () => {
    const engine = createMockTorrentClient()
    const bigSize = CLIENT_MAX_READ_BYTES + 1234
    const bigBytes = new Uint8Array(bigSize)
    for (let i = 0; i < bigBytes.byteLength; i++) bigBytes[i] = (i * 31) & 0xff
    const pieceLength = 1024 * 1024

    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async () => hub)

    const torrent = await client.add({ magnet: MAGNET_A }, { files: [0] })
    engine.setFilePayload(11, 0, bigBytes)

    const seenProgress: number[] = []
    const unsub = torrent.onProgress((s) => seenProgress.push(s.progress))

    // Halfway complete
    engine.emitState([
      makeSnapshot({
        handle: 11,
        magnet: MAGNET_A,
        ephemeral: true,
        pieceLength,
        heldPieces: [0, 1],
        files: [
          { path: 'Media/video.mp4', size: bigSize, offset: 0 },
          { path: 'Media/extra.bin', size: pieceLength, offset: bigSize },
        ],
      }),
    ])

    const completePromise = torrent.waitForComplete()
    await Promise.resolve()

    // Full 5 pieces for file 0 (even though file 1 has 0 pieces, selected files [0] is 100%)
    engine.emitState([
      makeSnapshot({
        handle: 11,
        magnet: MAGNET_A,
        ephemeral: true,
        pieceLength,
        heldPieces: [0, 1, 2, 3, 4],
        files: [
          { path: 'Media/video.mp4', size: bigSize, offset: 0 },
          { path: 'Media/extra.bin', size: pieceLength, offset: bigSize },
        ],
      }),
    ])

    const completedStatus = await completePromise
    expect(completedStatus.progress).toBe(1)
    expect(seenProgress.length).toBeGreaterThanOrEqual(2)
    unsub()

    const file = await torrent.file(0)
    // Multi-chunk read > 4 MiB + EOF clamp
    const fullRead = await file.read(0, bigSize + 500)
    expectBytesEqual(fullRead, bigBytes)
    expect(await file.read(bigSize, 10)).toEqual(new Uint8Array(0))

    // Byte-range stream
    const rangeChunks: Uint8Array[] = []
    const reader = file.stream({ start: 100, end: 2500, chunkSize: 1000 }).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      rangeChunks.push(value)
    }
    const streamed = new Uint8Array(rangeChunks.reduce((sum, c) => sum + c.byteLength, 0))
    let at = 0
    for (const c of rangeChunks) { streamed.set(c, at); at += c.byteLength }
    expectBytesEqual(streamed, bigBytes.slice(100, 2500))

    // Whole-file helpers
    const ab = await file.arrayBuffer()
    expectBytesEqual(new Uint8Array(ab), bigBytes)
    const blob = await file.blob({ type: 'video/mp4' })
    expect(blob.type).toBe('video/mp4')
    expectBytesEqual(new Uint8Array(await blob.arrayBuffer()), bigBytes)
    const webFile = await file.file({ type: 'video/mp4', lastModified: 12345 })
    expect(webFile.name).toBe('video.mp4')
    expect(webFile.type).toBe('video/mp4')
    expect(webFile.lastModified).toBe(12345)
    expectBytesEqual(new Uint8Array(await webFile.arrayBuffer()), bigBytes)

    // Unselected file reading with prioritize: true temporarily creates and removes a viewer; cancel triggers cancelRead
    engine.setDeferReads(true)
    const ac = new AbortController()
    const abortedRead = (await torrent.file(1)).read(0, 128, { signal: ac.signal })
    await vi.waitFor(() => expect(engine.pendingReadResolvers.size).toBe(1))
    ac.abort()
    await expect(abortedRead).rejects.toMatchObject({ code: 'aborted' })
    expect(engine.cancelReadCalls.length).toBe(1)

    // Stream reader.cancel() aborts underlying RPC read
    const slowReader = file.stream({ start: 0, end: 1000, chunkSize: 256 }).getReader()
    const firstPull = slowReader.read()
    await vi.waitFor(() => expect(engine.pendingReadResolvers.size).toBe(1))
    await Promise.allSettled([firstPull, slowReader.cancel()])
    expect(engine.cancelReadCalls.length).toBeGreaterThanOrEqual(2)

    await torrent.release()
  })

  it('rejects waitForComplete on empty selection, storage-full, storage-unavailable, or worker error', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async () => hub)

    const torrent = await client.add({ magnet: MAGNET_A }, { files: [] })
    engine.emitState([
      makeSnapshot({
        handle: 11,
        magnet: MAGNET_A,
        ephemeral: true,
        pieceLength: 16384,
        heldPieces: [],
        files: [{ path: 'clip.mp4', size: 16384, offset: 0 }],
      }),
    ])
    await expect(torrent.waitForComplete()).rejects.toMatchObject({ code: 'invalid' })
    await expect(torrent.waitForComplete({ files: [] })).rejects.toMatchObject({ code: 'invalid' })

    await torrent.selectFiles([0])
    const waiting = torrent.waitForComplete()
    engine.emitStorageFull(true)
    await expect(waiting).rejects.toMatchObject({ code: 'storage-full' })

    engine.emitStorageFull(false)
    // it streams through a window, so storage is not full, and still it is never whole here
    const never = torrent.waitForComplete()
    engine.emitState([
      makeSnapshot({
        handle: 11, magnet: MAGNET_A, ephemeral: true, pieceLength: 16384, heldPieces: [], tooBig: true,
        files: [{ path: 'clip.mp4', size: 16384, offset: 0 }],
      }),
    ])
    await expect(never).rejects.toMatchObject({ code: 'storage-full' })
    await expect(torrent.status()).resolves.toMatchObject({ storageFull: false, tooBig: true })
    engine.emitState([
      makeSnapshot({
        handle: 11, magnet: MAGNET_A, ephemeral: true, pieceLength: 16384, heldPieces: [],
        files: [{ path: 'clip.mp4', size: 16384, offset: 0 }],
      }),
    ])
    const waiting2 = torrent.waitForComplete()
    engine.emitStorageUnavailable()
    await expect(waiting2).rejects.toMatchObject({ code: 'storage-unavailable' })
  })

  it('refuses a read until the next engine has named the torrent, whose number is another\'s there', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async () => hub)
    const torrent = await client.add({ magnet: MAGNET_A })
    const film = { magnet: MAGNET_A, ephemeral: true, pieceLength: 16384, heldPieces: [0], files: [{ path: 'clip.mp4', size: 16384, offset: 0 }] }
    engine.setFilePayload(11, 0, new Uint8Array(16384).fill(1))
    engine.setFilePayload(12, 0, new Uint8Array(16384).fill(2))
    engine.emitState([makeSnapshot({ handle: 11, ...film })])
    const file = await torrent.file(0)
    expect((await file.read(0, 1))[0]).toBe(1)

    engine.emitReset()
    await expect(file.read(0, 1)).rejects.toMatchObject({ code: 'unavailable' })
    engine.emitState([makeSnapshot({ handle: 12, ...film })])
    expect((await file.read(0, 1))[0]).toBe(2)
  })

  it('goes on once another engine runs, whatever stopped the one before it', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())
    const client = createRipple(async () => hub)
    await client.add({ magnet: MAGNET_A })

    engine.emitWorkerError('the engine did not load', true)
    engine.emitStorageUnavailable()
    await expect(client.add({ magnet: MAGNET_B })).rejects.toMatchObject({ code: 'storage-unavailable' })
    engine.emitReset()
    await expect(client.add({ magnet: MAGNET_B })).resolves.toBeTruthy()
  })

  it('works end-to-end across a real MessageChannel + osra transport and cleans up on connection close', async () => {
    const engine = createMockTorrentClient()
    const bytes = new TextEncoder().encode('hello-over-osra')
    const controller = new AbortController()
    const channel = new MessageChannel()
    channel.port1.start()
    channel.port2.start()

    let closeServerConnection!: () => void
    const stopHost = createClientHost({
      getClient: () => engine.client,
      onConnect: (createPayload, handler) => {
        const info = { from: 'https://consumer.example', brokered: true, protocol: RIPPLE_PROTOCOL, uri: 'npm:@banou/ripple', name: '@banou/ripple', version: '0.0.130' }
        const payload = createPayload(info)
        const connClosed = new Promise<void>((resolve) => {
          closeServerConnection = resolve
          cleanups.push(() => {
            resolve()
            controller.abort()
            channel.port1.close()
            channel.port2.close()
          })
        })
        void expose(payload as RippleHub, {
          key: 'ripple-test-osra',
          transport: {
            receive: channel.port2,
            emit: (msg, transfer) => channel.port2.postMessage(msg, transfer ?? []),
          },
          unregisterSignal: controller.signal,
        }).then((remote) => {
          handler?.({ ...info, remote: remote as never, closed: connClosed, port: channel.port2 })
        })
        return { unsubscribe: () => {} }
      },
    })
    cleanups.push(() => stopHost.unsubscribe())

    // Confirm wrong protocol is rejected by host
    expect(() => createClientHost({
      getClient: () => engine.client,
      onConnect: (createPayload) => {
        createPayload({ from: 'https://consumer.example', brokered: true, protocol: 'wrong@1', uri: 'npm:@banou/ripple', name: '@banou/ripple', version: '0.0.130' })
        return { unsubscribe: () => {} }
      },
    })).toThrow('unsupported protocol wrong@1')

    let dropClient!: () => void
    const client = createRipple(async (onClosed) => {
      if (onClosed) dropClient = onClosed
      const remote = await expose({}, {
        key: 'ripple-test-osra',
        transport: {
          receive: channel.port1,
          emit: (msg, transfer) => channel.port1.postMessage(msg, transfer ?? []),
        },
        unregisterSignal: controller.signal,
      })
      return remote as RippleHub
    })

    const torrent = await client.add({ magnet: MAGNET_A })
    engine.setFilePayload(11, 0, bytes)
    engine.emitState([
      makeSnapshot({
        handle: 11,
        magnet: MAGNET_A,
        ephemeral: true,
        pieceLength: 16384,
        heldPieces: [0],
        files: [{ path: 'hello.txt', size: bytes.byteLength, offset: 0 }],
      }),
    ])

    const f = await torrent.file(0)
    expect(new TextDecoder().decode(await f.read(0, bytes.byteLength))).toBe('hello-over-osra')

    dropClient()
    await expect(torrent.status()).rejects.toMatchObject({ code: 'unavailable' })
    expect(engine.watches.size).toBeGreaterThanOrEqual(1)

    closeServerConnection()
    await vi.waitFor(() => expect(engine.watches.size).toBe(0))
  })

  it('stops subscribing without spinning when subscribe returns an error or rejects', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())

    const failingSub = vi.fn<RippleHub['subscribe']>(async () => ({
      ok: false,
      code: 'not-found',
      message: 'gone',
    }))
    const clientA = createRipple(async () => ({ ...hub, subscribe: failingSub }))
    const torrentA = await clientA.add({ magnet: MAGNET_A }, { files: [0] })
    await expect(torrentA.waitForComplete({ signal: AbortSignal.timeout(400) })).rejects.toMatchObject({ code: 'not-found' })
    expect(failingSub).toHaveBeenCalledTimes(1)

    const throwingSub = vi.fn<RippleHub['subscribe']>(async () => {
      throw new Error('channel dead')
    })
    const clientB = createRipple(async () => ({ ...hub, subscribe: throwingSub }))
    const torrentB = await clientB.add({ magnet: MAGNET_A }, { files: [0] })
    await expect(torrentB.waitForComplete({ signal: AbortSignal.timeout(400) })).rejects.toMatchObject({ code: 'unavailable' })
    expect(throwingSub).toHaveBeenCalledTimes(1)
  })

  it('aborts pending add immediately, aborts connection signal on dispose/outdated, rejects duplicate readId, and pairs symbol-less hosts FIFO', async () => {
    const engine = createMockTorrentClient()
    const hub = createConnectionHub(() => engine.client)
    cleanups.push(() => hub.dispose())

    // Abort during slow add rejects immediately and releases late handle when add finishes
    let finishSlowAdd!: (res: Awaited<ReturnType<RippleHub['add']>>) => void
    const releasedLate: string[] = []
    const slowClient = createRipple(async () => ({
      ...hub,
      add: () => new Promise((resolve) => { finishSlowAdd = resolve }),
      release: async (handleId: string) => { releasedLate.push(handleId) },
    }))
    const ac = new AbortController()
    const pendingAdd = slowClient.add({ magnet: MAGNET_A }, { signal: ac.signal })
    await vi.waitFor(() => expect(finishSlowAdd).toBeTypeOf('function'))
    ac.abort()
    await expect(pendingAdd).rejects.toMatchObject({ code: 'aborted' })
    finishSlowAdd({ ok: true, value: { handleId: 'late-1', infoHash: HASH_A, status: (await (await createRipple(async () => hub).add({ magnet: MAGNET_A })).status()) } })
    await vi.waitFor(() => expect(releasedLate).toEqual(['late-1']))

    // dispose() and outdated ensure() both abort the transport signal passed to connect
    let capturedSignal: AbortSignal | undefined
    const clientSig = createRipple(async (_onClosed, sig) => {
      capturedSignal = sig
      return hub
    })
    await clientSig.add({ magnet: MAGNET_A })
    expect(capturedSignal?.aborted).toBe(false)
    await clientSig.dispose()
    expect(capturedSignal?.aborted).toBe(true)

    let outdatedSignal: AbortSignal | undefined
    const clientOutdated = createRipple(async (_onClosed, sig) => {
      outdatedSignal = sig
      return { ...hub, hello: async () => ({ protocol: 99, min: 99 }) }
    })
    expect(await clientOutdated.available()).toBe('outdated')
    expect(outdatedSignal?.aborted).toBe(true)

    // Duplicate in-flight readId is rejected cleanly while the first read completes
    engine.setDeferReads(true)
    const dupHash = '0123456789abcdef0123456789abcdef99999999'
    const dupMagnet = `magnet:?xt=urn:btih:${dupHash}&dn=Dup`
    const directAdd = await hub.add({ magnet: dupMagnet })
    expect(directAdd.ok).toBe(true)
    if (!directAdd.ok) return
    const dupSnap = engine.snapshots().find((s) => s.magnet.includes(dupHash))
    expect(dupSnap).toBeDefined()
    if (!dupSnap) return
    const payload = new TextEncoder().encode('read-collision')
    engine.setFilePayload(dupSnap.handle, 0, payload)
    engine.emitState([
      ...engine.snapshots().filter((s) => s.handle !== dupSnap.handle),
      makeSnapshot({
        handle: dupSnap.handle,
        magnet: dupMagnet,
        ephemeral: true,
        pieceLength: 16384,
        heldPieces: [0],
        files: [{ path: 'dup.bin', size: payload.byteLength, offset: 0 }],
      }),
    ])
    const firstRead = hub.read(directAdd.value.handleId, 0, 0, payload.byteLength, { readId: 'same-id' })
    const dupRead = await hub.read(directAdd.value.handleId, 0, 0, payload.byteLength, { readId: 'same-id' })
    expect(dupRead).toMatchObject({ ok: false, code: 'invalid' })
    engine.flushPendingReads()
    expect(await firstRead).toMatchObject({ ok: true, value: payload })

    // Two concurrent symbol-less createClientHost connections from the same (from, protocol) pair FIFO and dispose
    const closeResolvers: (() => void)[] = []
    const hostPayloads: Record<string, unknown>[] = []
    const stopFifo = createClientHost({
      getClient: () => engine.client,
      onConnect: (createPayload, handler) => {
        const makeInfo = () => ({ from: 'https://same.example', brokered: true, protocol: RIPPLE_PROTOCOL, uri: 'npm:@banou/ripple', name: '@banou/ripple', version: '0.0.130' })
        for (let i = 0; i < 2; i++) {
          const stripped = { ...createPayload(makeInfo()) as Record<string, unknown> }
          hostPayloads.push(stripped)
        }
        for (let i = 0; i < 2; i++) {
          const connClosed = new Promise<void>((resolve) => { closeResolvers.push(resolve) })
          handler?.({ ...makeInfo(), remote: undefined as never, closed: connClosed, port: {} as MessagePort })
        }
        return { unsubscribe: () => {} }
      },
    })
    cleanups.push(() => stopFifo.unsubscribe())
    const h0 = hostPayloads[0] as RippleHub
    const h1 = hostPayloads[1] as RippleHub
    expect(await h0.add({ magnet: MAGNET_A })).toMatchObject({ ok: true })
    expect(await h1.add({ magnet: MAGNET_A })).toMatchObject({ ok: true })
    closeResolvers[0]?.()
    await vi.waitFor(async () => {
      expect(await h0.status('missing')).toMatchObject({ ok: false, code: 'disposed' })
    })
    expect(await h1.status('missing')).toMatchObject({ ok: false, code: 'not-found' })
    closeResolvers[1]?.()
    await vi.waitFor(async () => {
      expect(await h1.status('missing')).toMatchObject({ ok: false, code: 'disposed' })
    })
  })
})
