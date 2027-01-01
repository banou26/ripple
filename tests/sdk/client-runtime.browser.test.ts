import { expose } from 'osra'
import { afterEach, describe, expect, it } from 'vitest'

import { createConnectionHub } from '../../src/client-api/host'
import { createRipple } from '../../src/sdk'
import type { RippleHub } from '../../src/sdk'
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { NO_TOTALS } from '../../src/torrent/uptime'

const bencode = (value: unknown): Uint8Array => {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const write = (v: unknown) => {
    if (typeof v === 'number') parts.push(enc.encode(`i${v}e`))
    else if (typeof v === 'string') {
      const b = enc.encode(v)
      parts.push(enc.encode(`${b.byteLength}:`), b)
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
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.byteLength }
  return out
}

describe('Ripple SDK browser runtime over MessageChannel + osra', () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('adds a real .torrent, streams bytes, builds File/Blob/ArrayBuffer, and handles AbortSignal cancellation in Chromium', async () => {
    const payload = new Uint8Array(32768)
    for (let i = 0; i < payload.byteLength; i++) payload[i] = (i * 17 + 5) & 0xff

    const torrentBytes = bencode({
      announce: 'https://tracker.example/announce',
      info: {
        name: 'clip.bin',
        'piece length': 16384,
        pieces: new Uint8Array(40),
        length: payload.byteLength,
      },
    })
    const parsed = await readTorrentFile(torrentBytes)
    if (!parsed) throw new Error('expected valid synthetic .torrent')

    const stateCbs = new Set<(torrents: TorrentSnapshot[]) => void>()
    const addAnswerCbs = new Set<(ans: { addId: string, added: boolean, already: boolean }) => void>()
    let snapshots: TorrentSnapshot[] = []
    let viewerSeq = 0
    const cancelledReads: number[] = []
    let deferRead = false

    const clientMock: TorrentClient = {
      ready: Promise.resolve(),
      onState: (cb) => { stateCbs.add(cb); if (snapshots.length) cb(snapshots); return () => stateCbs.delete(cb) },
      onList: () => () => {},
      onStorageUnavailable: () => () => {},
      onStorageFull: () => () => {},
      onWorkerError: () => () => {},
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
      setNetworkSettings: () => {},
      setSeedingPolicy: () => {},
      onRateLimits: () => () => {},
      latestRateLimits: () => null,
      onOwnership: () => () => {},
      owns: () => true,
      onEngineReset: () => () => {},
      importList: () => {},
      clearList: () => {},
      addMagnet: () => {},
      addTorrentFile: (_bytes, opts: { addId?: string } = {}) => {
        queueMicrotask(() => {
          snapshots = [{
            handle: 7,
            uptime: { ...NO_TOTALS, activeSeconds: 1 },
            sessionUptime: { ...NO_TOTALS, activeSeconds: 1 },
            totals: { ...NO_TOTALS, downloaded: payload.byteLength, activeSeconds: 1 },
            magnet: parsed.magnet,
            files: {
              storageIndex: 0,
              pieceLength: 16384,
              numPieces: 2,
              totalSize: payload.byteLength,
              contentSize: payload.byteLength,
              files: [{ path: 'clip.bin', size: payload.byteLength, offset: 0, pad: false }],
            },
            status: {
              state: 4, progress: 1, totalDone: payload.byteLength, totalWanted: payload.byteLength, totalWantedDone: payload.byteLength,
              downloadRate: 0, uploadRate: 0, numPeers: 1, numSeeds: 1, numPiecesTotal: 2, numPiecesHave: 2,
              hasMetadata: true, paused: false, autoManaged: true, sequential: false, flags: 0, queuePosition: -1,
              allTimeDownload: payload.byteLength, allTimeUpload: 0, sessionDownload: payload.byteLength, sessionUpload: 0,
              sessionPayloadDownload: payload.byteLength, sessionPayloadUpload: 0, wasted: 0, swarmSeeds: 1, swarmPeers: 1,
              numConnections: 1, connectionsLimit: 50, availability: 1, activeSeconds: 1, seedingSeconds: 0,
              addedAt: 1, completedAt: 1, lastSeenComplete: 1, hadIncoming: false, savePath: '/cache/x', errorCode: 0, error: '',
            },
            bitfield: { numPieces: 2, pieceLength: 16384, length: payload.byteLength, pieces: new Uint8Array([0xc0]) },
            recovery: null,
            userPaused: false,
            windowed: false,
            ephemeral: true,
            swarmDownloads: -1,
            displayDownloadRate: 0,
          }]
          for (const cb of [...stateCbs]) cb(snapshots)
          if (opts.addId) for (const cb of [...addAnswerCbs]) cb({ addId: opts.addId, added: true, already: false })
        })
      },
      createSource: () => {},
      startSource: () => {},
      start: () => {},
      startMany: () => {},
      removeMissing: () => {},
      read: (_h, _fileIndex, offset, len, _prioritize, _viewer, signal) => {
        if (!deferRead) return Promise.resolve(payload.slice(offset, offset + len))
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            cancelledReads.push(offset)
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          }, { once: true })
        })
      },
      pause: () => {},
      resume: () => {},
      forceStart: () => {},
      retry: () => {},
      recheck: () => {},
      remove: () => {},
      flushResume: () => {},
      relocate: () => {},
      setLocation: () => {},
      reserveStorage: () => {},
      setTemporary: () => {},
      setPlan: () => {},
      deleteFile: () => {},
      deleteLocalFiles: () => {},
      setFolders: () => {},
      findFiles: async () => false,
      exportStart: async () => null,
      exportChunk: async () => new Uint8Array(0),
      exportEnd: () => {},
      importStart: async () => {},
      importTorrent: () => {},
      newViewerId: () => `v:${++viewerSeq}`,
      watch: () => {},
      prepare: () => {},
      unwatch: () => {},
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
      sendRaw: () => {},
      ask: async () => {},
      onRaw: () => () => {},
    } as unknown as TorrentClient

    const hub = createConnectionHub(() => clientMock)
    const channel = new MessageChannel()
    const abortCtrl = new AbortController()
    channel.port1.start()
    channel.port2.start()

    cleanups.push(() => {
      hub.dispose()
      abortCtrl.abort()
      channel.port1.close()
      channel.port2.close()
    })

    void expose(hub, {
      key: 'ripple-browser-runtime-test',
      transport: {
        receive: channel.port2,
        emit: (msg, transfer) => channel.port2.postMessage(msg, transfer ?? []),
      },
      unregisterSignal: abortCtrl.signal,
    })

    const sdk = createRipple(async () => {
      const remote = await expose({}, {
        key: 'ripple-browser-runtime-test',
        transport: {
          receive: channel.port1,
          emit: (msg, transfer) => channel.port1.postMessage(msg, transfer ?? []),
        },
        unregisterSignal: abortCtrl.signal,
      })
      return remote as RippleHub
    })

    const torrent = await sdk.add({ torrentFile: torrentBytes })
    const file = await torrent.file('clip.bin')

    const parts: Uint8Array[] = []
    const reader = file.stream({ start: 512, end: 8192, chunkSize: 2048 }).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    const streamed = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0))
    let at = 0
    for (const p of parts) { streamed.set(p, at); at += p.byteLength }
    expect(streamed).toEqual(payload.slice(512, 8192))

    const blob = await file.blob({ type: 'application/octet-stream' })
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(payload)

    const webFile = await file.file({ type: 'application/octet-stream', lastModified: 999 })
    expect(webFile.name).toBe('clip.bin')
    expect(webFile.lastModified).toBe(999)
    expect(new Uint8Array(await webFile.arrayBuffer())).toEqual(payload)

    const ab = await file.arrayBuffer()
    expect(new Uint8Array(ab)).toEqual(payload)

    deferRead = true
    const ac = new AbortController()
    const aborted = file.read(64, 128, { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 30))
    ac.abort()
    await expect(aborted).rejects.toMatchObject({ code: 'aborted' })
    expect(cancelledReads).toContain(64)

    await sdk.dispose()
    expect(torrent.released).toBe(true)
  })
})
