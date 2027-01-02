import type { Alert, PeerInfo as EnginePeer, Session, TorrentFiles } from 'libtorrent-wasm'

import { Stream } from 'libtorrent-wasm/webtorrent'

import { bencode, concat } from './make-torrent'
import { isDownloading } from './types'

export type PluginServe = {
  handle: number
  /** The plugin's own name for itself: one stream at a time for each and each torrent. */
  uri: string
  name: string
  /** The files it has, by the engine's index. Every file when left out. */
  files?: number[]
  /**
   * Carries a {@link PluginRead} for each read and the same with `abort` once nobody needs it, and back the read's
   * {@link PluginAnswer}, or null once the plugin is gone, since a port does not say it closed in every browser.
   */
  port: MessagePort
}
export type ReaderServe = {
  handle: number
  uri: string
  name: string
  files?: number[]
  kind: 'nzb'
  read: (file: number, offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array | undefined>
}
export type PluginRead = { id: number, file: number, offset: number, length: number } | { id: number, abort: true }
/** `data` is left out when the plugin did not send the bytes. */
export type PluginAnswer = { id: number, data?: Uint8Array }

/** `plugin` marks a plugin peer; `nzb` marks a Usenet/NZB webseed stream. */
export type PeerInfo = EnginePeer & { plugin?: true, nzb?: true }

// the peer protocol's messages: BEP 3, 6 (reject) and 10 (extended)
const MSG = { choke: 0, unchoke: 1, bitfield: 5, request: 6, piece: 7, cancel: 8, reject: 16, extended: 20 }
const HANDSHAKE_BYTES = 68
// a request for more is refused, as by any peer: libtorrent-wasm 0.3.37 asks past the end of a v2 file it lost, for 4 GB
const BLOCK_BYTES = 16 * 1024
/** The most one read asks for, how many run at a time for a torrent, and how long each may take. */
export const READ_BYTES = 1024 * 1024
export const READS = 4
export const READ_MS = 30_000
/** How long a plugin that did not send what it was asked for is left alone, twice as long each time up to the second. */
export const RETRY_MS = 5_000
export const RETRY_MAX_MS = 5 * 60_000
const REFUSE_MS = 1_000
// libtorrent drops a peer that says nothing for its `peer_timeout`, 240 s in this engine
const KEEP_ALIVE_MS = 120_000
const REOPEN_MS = 3_000
// libtorrent's hash_failed_alert, peer_ban_alert and torrent_paused_alert
const HASH_FAILED = 18
const PEER_BANNED = 19
const PAUSED = 39

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** Settles once: with nothing when the plugin did not send the bytes, or once `signal` aborts. */
type Read = (file: number, offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array | undefined>
type Span = { file: number, offset: number, length: number }
/** A block the engine asked for: the 12 bytes that name it, and its answer once any of its `missing` parts was read. */
type Block = { request: Uint8Array, answer?: Uint8Array, missing: number, wanted: boolean }
/** `at` is where its bytes go in the answer. */
type Part = Span & { block: Block, at: number }
type Run = Span & { parts: Part[], abort: AbortController }

/** The files with bytes in each piece. A pad has none of its own. */
const filesByPiece = ({ files, pieceLength, numPieces }: TorrentFiles): Span[][] => {
  const pieces: Span[][] = Array.from({ length: numPieces }, () => [])
  for (const [file, { offset, size, pad }] of files.entries()) {
    if (pad || !size) continue
    const span = { file, offset, length: size }
    for (let piece = Math.floor(offset / pieceLength); piece * pieceLength < offset + size; piece++) pieces[piece]?.push(span)
  }
  return pieces
}

/** The answer to a request, its bytes still zeroes. */
const answerTo = (request: Uint8Array) => concat([request.subarray(0, 8), new Uint8Array(viewOf(request).getUint32(8))])

/** A stream to a plugin that has the pieces lying wholly in its files, wants none, and answers a request with what it reads. */
const streamOf = (peer: Peer, layout: TorrentFiles) => {
  const pieces = filesByPiece(layout)
  const asked = new Map<string, Block>()
  // by where each starts, in the order the engine asked
  const waiting = new Map<string, Part>()
  const running = new Set<Run>()
  let unread: Uint8Array = new Uint8Array(0)
  let greeted = false
  let choked = true
  let retry: ReturnType<typeof setTimeout> | undefined

  const say = (id: number, payload: Uint8Array = new Uint8Array(0)) => {
    const head = new Uint8Array(5)
    viewOf(head).setUint32(0, 1 + payload.length)
    head[4] = id
    stream.push(concat([head, payload]))
  }

  const greet = (infoHash: Uint8Array) => {
    const reserved = new Uint8Array(8)
    reserved[5] = 0x10
    reserved[7] = 0x04
    // the engine keeps one connection for each peer id
    const peerId = crypto.getRandomValues(new Uint8Array(20))
    stream.push(concat([new TextEncoder().encode('\x13BitTorrent protocol'), reserved, infoHash, peerId]))
    say(MSG.extended, concat([new Uint8Array(1), bencode({ v: peer.command.name })]))
    const served = peer.command.files && new Set(peer.command.files)
    const has = pieces.map((spans) => Number(spans.every(({ file }) => !served || served.has(file)))).join('')
    say(MSG.bitfield, Uint8Array.from({ length: Math.ceil(has.length / 8) }, (_, i) => parseInt(has.slice(i * 8, i * 8 + 8).padEnd(8, '0'), 2)))
    choked = false
    say(MSG.unchoke)
  }

  const settle = (block: Block, id: number, payload: Uint8Array) => {
    if (!block.wanted) return
    block.wanted = false
    asked.delete(block.request.join())
    if (id === MSG.piece) peer.sent.add(viewOf(block.request).getUint32(0))
    say(id, payload)
  }
  const refuse = (block: Block) => settle(block, MSG.reject, block.request)

  const want = (request: Uint8Array) => {
    const view = viewOf(request)
    const piece = view.getUint32(0)
    const from = piece * layout.pieceLength + view.getUint32(4)
    const to = from + view.getUint32(8)
    const block: Block = { request, missing: 0, wanted: true }
    asked.set(request.join(), block)
    // not at once: when a piece it had a part in was wrong, libtorrent asks the same block again at each reject, choked
    // or not, and would never leave its tick
    if (choked || to - from > BLOCK_BYTES) return void setTimeout(refuse, REFUSE_MS, block)
    for (const { file, offset, length } of pieces[piece] ?? []) {
      const start = Math.max(from, offset)
      const end = Math.min(to, offset + length)
      if (start >= end) continue
      block.missing++
      waiting.set(`${file}:${start - offset}`, { file, offset: start - offset, length: end - start, block, at: 8 + start - from })
    }
    if (!block.missing) settle(block, MSG.piece, answerTo(request))
  }

  /** The first bytes that wait, with those right after them in the same file. */
  const nextRun = (): Run | undefined => {
    for (const [first, part] of waiting) {
      waiting.delete(first)
      if (!part.block.wanted) continue
      const run: Run = { file: part.file, offset: part.offset, length: part.length, parts: [part], abort: new AbortController() }
      for (;;) {
        const next = `${run.file}:${run.offset + run.length}`
        const after = waiting.get(next)
        if (!after?.block.wanted || run.length + after.length > READ_BYTES) return run
        waiting.delete(next)
        run.parts.push(after)
        run.length += after.length
      }
    }
  }

  const fetch = async (run: Run) => {
    running.add(run)
    const timer = setTimeout(() => run.abort.abort(), READ_MS)
    const bytes = await peer.read(run.file, run.offset, run.length, run.abort.signal)
    clearTimeout(timer)
    running.delete(run)
    if (bytes?.length === run.length) {
      peer.wait = RETRY_MS
      for (const { block, at, offset, length } of run.parts) {
        block.answer ??= answerTo(block.request)
        block.answer.set(bytes.subarray(offset - run.offset, offset - run.offset + length), at)
        if (!--block.missing) settle(block, MSG.piece, block.answer)
      }
    } else if (run.parts.some(({ block }) => block.wanted)) {
      // the choke goes first: libtorrent asks an unchoked peer for the next blocks at each reject
      if (!choked) {
        choked = true
        say(MSG.choke)
        retry = setTimeout(() => { choked = false; say(MSG.unchoke) }, peer.wait)
        peer.wait = Math.min(peer.wait * 2, RETRY_MAX_MS)
      }
      for (const { block } of [...run.parts, ...waiting.values()]) refuse(block)
    }
    pump()
  }

  const pump = () => {
    for (const { parts, abort } of running) if (!parts.some(({ block }) => block.wanted)) abort.abort()
    while (running.size < READS) {
      const run = nextRun()
      if (!run) return
      void fetch(run)
    }
  }

  const receive = (bytes: Uint8Array) => {
    unread = concat([unread, bytes])
    if (!greeted) {
      if (unread.length < HANDSHAKE_BYTES) return
      greeted = true
      greet(unread.slice(28, 48))
      unread = unread.subarray(HANDSHAKE_BYTES)
    }
    while (unread.length >= 4) {
      const size = 4 + viewOf(unread).getUint32(0)
      if (unread.length < size) break
      const payload = unread.slice(5, size)
      // a keep-alive has no id
      const id = size > 4 ? unread[4] : undefined
      if (id === MSG.request) want(payload)
      else if (id === MSG.cancel) {
        const block = asked.get(payload.join())
        if (block) refuse(block)
      }
      unread = unread.subarray(size)
    }
    pump()
  }

  const close = () => {
    clearInterval(beat)
    clearTimeout(retry)
    for (const block of asked.values()) block.wanted = false
    pump()
    peer.end = undefined
    peer.endedAt = Date.now()
  }
  const beat = setInterval(() => stream.push(new Uint8Array(4)), KEEP_ALIVE_MS)
  const stream = new Stream({ write: (bytes) => { receive(bytes); return true }, close })
  peer.end = () => { stream.end(); close() }
  return stream
}

const readsOver = (port: MessagePort, gone: () => void): Read => {
  const answers = new Map<number, (data?: Uint8Array) => void>()
  let last = 0
  port.onmessage = ({ data }: MessageEvent<PluginAnswer | null>) => {
    if (!data) { port.close(); return gone() }
    answers.get(data.id)?.(data.data)
    answers.delete(data.id)
  }
  return (file, offset, length, signal) => new Promise((resolve) => {
    const id = ++last
    answers.set(id, resolve)
    signal.addEventListener('abort', () => {
      if (!answers.delete(id)) return
      port.postMessage({ id, abort: true } satisfies PluginRead)
      resolve(undefined)
    })
    port.postMessage({ id, file, offset, length } satisfies PluginRead)
  })
}

/** How the engine's peer list names the peer at `address`, one `addPeerStream` gave: by the last 22 bits of it. */
const endpointOf = (address: string) =>
  `webrtc:${address.split('.').reduce((number, part) => number * 256 + Number(part), 0) % 2 ** 22}`

type Peer = {
  command: { handle: number, uri: string, name: string, files?: number[] }
  kind: 'plugin' | 'nzb'
  read: Read
  address?: string
  end?: () => void
  endedAt: number
  /** How long it is left alone after its next read that fails, whichever stream that is on. */
  wait: number
  sent: Set<number>
  /** One of them failed the torrent's check, with bytes of others in it. */
  suspect: boolean
}

/**
 * Plugins and NZB readers as peers of the engine's torrents, one stream at a time for each source and torrent while
 * the torrent downloads. `refresh` goes after the pump of each state pass, and `hear` takes every alert the engine posts.
 */
export const pluginPeers = () => {
  const peers = new Map<string, Peer>()
  /** Those that sent bytes that are not the torrent's, for as long as this engine runs. */
  const wrong = new Set<string>()
  /** The rows of all streams so far, since the engine lists one for a moment after it ended, and gives no address twice. */
  const rows = new Map<string, 'plugin' | 'nzb'>()

  const forget = (key: string) => {
    const peer = peers.get(key)
    peers.delete(key)
    peer?.end?.()
  }
  const exclude = (key: string) => { wrong.add(key); forget(key) }

  const open = (session: Session, peer: Peer, layout: TorrentFiles) => {
    peer.address = session.addPeerStream(peer.command.handle, streamOf(peer, layout)).address
    rows.set(endpointOf(peer.address), peer.kind)
  }

  const refresh = (session: Session) => {
    for (const [key, peer] of peers) {
      const layout = session.files(peer.command.handle)
      if (!isDownloading(session.status(peer.command.handle))) {
        peer.suspect = false
        peer.end?.()
      } else if (layout && !peer.end && Date.now() - peer.endedAt >= REOPEN_MS) {
        // libtorrent says nothing when it bans a peer for its part in a piece that others had a part in too: it only
        // closes the stream, of a torrent that goes on downloading
        if (peer.suspect) exclude(key)
        else open(session, peer, layout)
      }
    }
  }

  return {
    refresh,
    /** The newest answer of a plugin about a torrent takes the place of the one before. */
    serve: (session: Session, command: PluginServe) => {
      const key = `${command.handle}:${command.uri}`
      forget(key)
      if (wrong.has(key)) return
      const peer: Peer = {
        command,
        kind: 'plugin',
        // the one before says it is gone too, and maybe after this one came
        read: readsOver(command.port, () => { if (peers.get(key) === peer) forget(key) }),
        endedAt: 0,
        wait: RETRY_MS,
        sent: new Set(),
        suspect: false,
      }
      peers.set(key, peer)
      refresh(session)
    },
    serveReader: (session: Session, command: ReaderServe) => {
      const key = `${command.handle}:${command.uri}`
      forget(key)
      if (wrong.has(key)) return
      const peer: Peer = {
        command: { handle: command.handle, uri: command.uri, name: command.name, files: command.files },
        kind: command.kind,
        read: command.read,
        endedAt: 0,
        wait: RETRY_MS,
        sent: new Set(),
        suspect: false,
      }
      peers.set(key, peer)
      refresh(session)
    },
    stop: (handle: number, uri: string) => forget(`${handle}:${uri}`),
    stopHandle: (handle: number) => {
      for (const key of [...peers.keys()]) if (key.startsWith(`${handle}:`)) forget(key)
    },
    active: (handle: number, uri: string) => !!peers.get(`${handle}:${uri}`)?.end,
    hear: (alerts: readonly Alert[]) => {
      for (const { type, message } of alerts) {
        for (const [key, peer] of peers) {
          if (type === PEER_BANNED && peer.address && message.includes(` ${peer.address}:`)) exclude(key)
          if (type === HASH_FAILED && peer.sent.has(Number(message.match(/(\d+) failed$/)?.[1]))) peer.suspect = true
          // a pause closes every stream, and one that a resume follows at once is in no status
          if (type === PAUSED) peer.suspect = false
        }
      }
    },
    on: (handle: number) => [...peers.values()].filter(({ command, end }) => end && command.handle === handle).length,
    mark: (list: readonly EnginePeer[]): PeerInfo[] => list.map((row) => {
      const kind = rows.get(row.endpoint)
      if (kind === 'nzb') return { ...row, nzb: true }
      if (kind === 'plugin') return { ...row, plugin: true }
      return row
    }),
  }
}
