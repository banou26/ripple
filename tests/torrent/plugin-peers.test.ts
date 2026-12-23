// What a plugin as a peer says to the engine, and what it asks the plugin for, message by message. That the real engine
// takes it is in plugin-peers-engine.test.ts.
import type { PeerStreamSocket, Session, TorrentFiles } from 'libtorrent-wasm'

import type { PluginAnswer, PluginRead } from '../../src/torrent/plugin-peers'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { concat } from '../../src/torrent/make-torrent'
import { pluginPeers } from '../../src/torrent/plugin-peers'

const BLOCK = 16 * 1024
const PIECE = 64 * BLOCK
const HASH_FAILED = 18
const PAUSED = 39

/** Two files, the second from the middle of piece 4. */
const FIRST = 4 * PIECE + PIECE / 2
const LAYOUT = {
  storageIndex: 0, pieceLength: PIECE, numPieces: 8, totalSize: 8 * PIECE, contentSize: 8 * PIECE,
  files: [
    { path: 'Pack/a', size: FIRST, offset: 0, pad: false },
    { path: 'Pack/b', size: 8 * PIECE - FIRST, offset: FIRST, pad: false },
  ],
} satisfies TorrentFiles

const words = (...values: number[]) => {
  const bytes = new Uint8Array(4 * values.length)
  values.forEach((value, i) => new DataView(bytes.buffer).setUint32(4 * i, value))
  return bytes
}
const message = (id: number, payload: Uint8Array) => concat([words(1 + payload.length), Uint8Array.of(id), payload])

/** The engine's end of a stream: `heard` is what the peer said on it, by name, a block by its piece and its number. */
const dial = (stream: PeerStreamSocket) => {
  const heard: string[] = []
  let closed = false
  let bytes = new Uint8Array(0)
  let greeted = false
  const NAMES: Record<number, string> = { 0: 'choke', 1: 'unchoke', 5: 'bitfield', 7: 'piece', 16: 'reject', 20: 'extended' }
  stream.on('data', (more: Uint8Array) => {
    bytes = concat([bytes, more]) as Uint8Array<ArrayBuffer>
    if (!greeted && bytes.length >= 68) { greeted = true; bytes = bytes.slice(68) }
    while (greeted && bytes.length >= 4) {
      const size = 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
      if (bytes.length < size) break
      const at = new DataView(bytes.buffer, bytes.byteOffset)
      const name = size === 4 ? 'alive' : NAMES[bytes[4]!] ?? String(bytes[4])
      heard.push(name === 'piece' || name === 'reject' ? `${name} ${at.getUint32(5)}:${at.getUint32(9) / BLOCK}` : name)
      bytes = bytes.slice(size)
    }
  })
  stream.on('close', () => { closed = true })
  stream.write(concat([new Uint8Array(28), new Uint8Array(20).fill(7), new Uint8Array(20)]))
  const blocks = (id: number, piece: number, from: number, count: number) =>
    stream.write(concat(Array.from({ length: count }, (_, i) => message(id, words(piece, (from + i) * BLOCK, BLOCK)))))
  return {
    heard,
    closed: () => closed,
    request: (piece: number, from = 0, count = 64) => blocks(6, piece, from, count),
    ask: (piece: number, at: number, length: number) => stream.write(message(6, words(piece, at, length))),
    cancel: (piece: number, from = 0, count = 64) => blocks(8, piece, from, count),
    destroy: () => stream.destroy(),
  }
}

const engine = { status: { state: 3, paused: false, errorCode: 0, flags: 0 }, dialled: [] as ReturnType<typeof dial>[] }
const session = {
  status: () => engine.status,
  files: () => LAYOUT,
  addPeerStream: (_handle: number, stream: PeerStreamSocket) => {
    engine.dialled.push(dial(stream))
    return { address: `100.64.1.${engine.dialled.length}`, port: 6881 }
  },
} as unknown as Session

/** What the plugin was asked for, and its answers. */
const plugin = () => {
  const asked: PluginRead[] = []
  const port = { postMessage: (read: PluginRead) => { asked.push(read) }, close: () => {}, onmessage: null } as unknown as MessagePort
  const say = (data: PluginAnswer | null) => port.onmessage?.({ data } as MessageEvent)
  return {
    port,
    reads: () => asked.filter((read) => !('abort' in read)),
    aborted: () => asked.filter((read) => 'abort' in read).map(({ id }) => id),
    send: async (id: number, length?: number) => {
      const read = asked.find((one) => one.id === id && 'length' in one) as { length: number }
      say({ id, data: new Uint8Array(length ?? read.length) })
      await vi.advanceTimersByTimeAsync(0)
    },
    fail: async (id: number) => { say({ id }); await vi.advanceTimersByTimeAsync(0) },
    leave: () => say(null),
  }
}

let peers: ReturnType<typeof pluginPeers>
const start = (files?: number[]) => {
  const one = plugin()
  peers.serve(session, { handle: 1, uri: 'npm:x', name: 'X', files, port: one.port })
  return { one, stream: engine.dialled.at(-1)! }
}

beforeEach(() => {
  vi.useFakeTimers()
  engine.status = { state: 3, paused: false, errorCode: 0, flags: 0 }
  engine.dialled = []
  peers = pluginPeers()
})
afterEach(() => { vi.useRealTimers() })

it('reads neighbouring blocks at once, 1 MiB at most and never across a file, four reads at a time', async () => {
  const { one, stream } = start()
  expect(stream.heard).toEqual(['extended', 'bitfield', 'unchoke'])
  for (const piece of [4, 0, 1, 2, 6]) stream.request(piece)
  stream.request(3, 0, 2)
  expect(one.reads()).toEqual([
    { id: 1, file: 0, offset: 4 * PIECE, length: PIECE / 2 },
    { id: 2, file: 1, offset: 0, length: PIECE / 2 },
    { id: 3, file: 0, offset: 0, length: PIECE },
    { id: 4, file: 0, offset: PIECE, length: PIECE },
  ])
  await one.send(2)
  expect(stream.heard.slice(3)).toEqual(Array.from({ length: 32 }, (_, i) => `piece 4:${32 + i}`))
  expect(one.reads().slice(4)).toEqual([{ id: 5, file: 0, offset: 2 * PIECE, length: PIECE }])
  await one.send(1)
  await one.send(3)
  expect(one.reads().slice(5)).toEqual([
    { id: 6, file: 1, offset: 6 * PIECE - FIRST, length: PIECE },
    // the two blocks of piece 3 came last
    { id: 7, file: 0, offset: 3 * PIECE, length: 2 * BLOCK },
  ])
})

it.each([
  ['fails', (one: ReturnType<typeof plugin>, id: number) => one.fail(id)],
  ['is too short', (one: ReturnType<typeof plugin>, id: number) => one.send(id, BLOCK - 1)],
  ['is too long', (one: ReturnType<typeof plugin>, id: number) => one.send(id, PIECE + 1)],
  ['takes over 30 s', () => vi.advanceTimersByTimeAsync(30_000).then(() => {})],
])('chokes and then rejects what a read was for and all that wait, when it %s', async (_how, end) => {
  const { one, stream } = start()
  for (const piece of [0, 1, 2, 3, 6]) stream.request(piece)
  stream.heard.length = 0
  await end(one, 1)
  expect(stream.heard[0]).toBe('choke')
  const rejected = new Set(stream.heard.slice(1).map((said) => said.split(':')[0]))
  expect(rejected).toContain('reject 0')
  expect(rejected).toContain('reject 6')
  expect(one.reads()).toHaveLength(4)
})

it('asks again after 5 s, twice as long each time up to 5 minutes, and after 5 s again once a read was good', async () => {
  const { one, stream } = start()
  const waits: number[] = []
  /** One read that fails, then how long it chokes. */
  const failOnce = async () => {
    stream.request(0, 0, 1)
    await one.fail(one.reads().at(-1)!.id)
    stream.heard.length = 0
    for (let s = 1; s <= 400; s++) {
      await vi.advanceTimersByTimeAsync(1_000)
      if (stream.heard.includes('unchoke')) { waits.push(s); return }
    }
  }
  for (let i = 0; i < 8; i++) await failOnce()
  expect(waits).toEqual([5, 10, 20, 40, 80, 160, 300, 300])
  stream.request(0, 0, 1)
  await one.send(one.reads().at(-1)!.id)
  await failOnce()
  expect(waits.at(-1)).toBe(5)
})

it('goes on doubling the wait when Ripple starts the stalled torrent again', async () => {
  const { one, stream } = start()
  const fail = async (at: typeof stream) => { at.request(0, 0, 1); await one.fail(one.reads().at(-1)!.id) }
  await fail(stream)
  stream.destroy()
  await vi.advanceTimersByTimeAsync(3_000)
  peers.refresh(session)
  const next = engine.dialled.at(-1)!
  await fail(next)
  next.heard.length = 0
  await vi.advanceTimersByTimeAsync(9_900)
  expect(next.heard).toEqual([])
  await vi.advanceTimersByTimeAsync(100)
  expect(next.heard).toEqual(['unchoke'])
})

it('doubles the wait once for reads that fail together, and takes the good ones among them', async () => {
  const { one, stream } = start()
  for (const piece of [0, 1, 2, 3]) stream.request(piece)
  stream.heard.length = 0
  await one.fail(1)
  await one.fail(2)
  await one.send(3)
  await one.fail(4)
  expect(stream.heard.filter((said) => said === 'choke')).toHaveLength(1)
  expect(stream.heard.filter((said) => said.startsWith('piece 2:'))).toHaveLength(64)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(stream.heard.at(-1)).toBe('unchoke')
})

it('refuses what is asked while it chokes a second later, since the engine may ask the same again at once', async () => {
  const { one, stream } = start()
  stream.request(0)
  await one.fail(1)
  stream.heard.length = 0
  stream.request(0, 0, 1)
  expect(stream.heard).toEqual([])
  await vi.advanceTimersByTimeAsync(1_000)
  expect(stream.heard).toEqual(['reject 0:0'])
  expect(one.reads()).toHaveLength(1)
})

it('refuses a request for more than a block, as the engine makes past the end of a v2 file it lost', async () => {
  const { one, stream } = start()
  stream.heard.length = 0
  // 12,768 bytes less than none
  stream.ask(0, 2 * BLOCK, 2 ** 32 - 12_768)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(stream.heard).toEqual(['reject 0:2'])
  expect(one.reads()).toEqual([])
})

it('answers a cancel, and aborts a read once nobody needs any of it', async () => {
  const { one, stream } = start()
  stream.request(0)
  stream.request(1)
  stream.heard.length = 0
  stream.cancel(0, 0, 63)
  expect(stream.heard).toEqual(Array.from({ length: 63 }, (_, i) => `reject 0:${i}`))
  expect(one.aborted()).toEqual([])
  stream.cancel(0, 63, 1)
  expect(one.aborted()).toEqual([1])
  stream.heard.length = 0
  await one.send(2)
  // the engine chose, so the plugin is no slower for it
  expect(stream.heard).toEqual(Array.from({ length: 64 }, (_, i) => `piece 1:${i}`))
})

it('says something every two minutes, or the engine takes it for gone after four', async () => {
  const { stream } = start()
  stream.heard.length = 0
  await vi.advanceTimersByTimeAsync(240_000)
  expect(stream.heard).toEqual(['alive', 'alive'])
})

it('ends its part at once when the plugin is gone, but not that of a newer answer of it', async () => {
  const { one, stream } = start()
  const { one: newer, stream: next } = start()
  expect(stream.closed()).toBe(true)
  one.leave()
  expect(next.closed()).toBe(false)
  newer.leave()
  expect(next.closed()).toBe(true)
  await vi.advanceTimersByTimeAsync(10_000)
  peers.refresh(session)
  expect(engine.dialled).toHaveLength(2)
})

it('opens one stream at a time, only while the torrent downloads, and not again within 3 s', async () => {
  const { stream } = start()
  peers.refresh(session)
  expect(engine.dialled).toHaveLength(1)
  stream.destroy()
  await vi.advanceTimersByTimeAsync(2_900)
  peers.refresh(session)
  expect(engine.dialled).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(100)
  peers.refresh(session)
  expect(engine.dialled).toHaveLength(2)

  for (const stopped of [{ paused: true }, { state: 4 }, { errorCode: 5 }, { flags: 2 }]) {
    engine.status = { ...engine.status, state: 3, paused: false, errorCode: 0, flags: 0, ...stopped }
    peers.refresh(session)
    expect(engine.dialled.at(-1)!.closed()).toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    peers.refresh(session)
    expect(engine.dialled.at(-1)!.closed()).toBe(true)
    engine.status = { state: 3, paused: false, errorCode: 0, flags: 0 }
    peers.refresh(session)
    expect(engine.dialled.at(-1)!.closed()).toBe(false)
  }
})

it.each([
  ['a piece it had a part in failed', 0, {}, [], 1],
  ['a piece it had no part in failed', 1, {}, [], 2],
  ['the torrent was paused meanwhile', 0, { paused: true }, [], 2],
  ['the torrent was paused and resumed between two passes', 0, {}, [{ type: PAUSED, message: 'Pack paused' }], 2],
])('is asked again after the engine closed it, unless a piece it had a part in failed: %s', async (_when, piece, meanwhile, said, streams) => {
  const { one, stream } = start()
  stream.request(0, 0, 1)
  await one.send(1)
  peers.hear([{ type: HASH_FAILED, message: `Pack hash for piece ${piece} failed` }])
  stream.destroy()
  peers.hear(said)
  const running = engine.status
  engine.status = { ...running, ...meanwhile }
  peers.refresh(session)
  engine.status = running
  await vi.advanceTimersByTimeAsync(3_000)
  peers.refresh(session)
  expect(engine.dialled).toHaveLength(streams)
  // and an answer of the same plugin after it changes nothing
  start()
  expect(engine.dialled).toHaveLength(streams === 1 ? 1 : 3)
})

it('marks its own rows of the peers list by their address, not by the name they say, also once it is gone', () => {
  const { one } = start()
  const row = (endpoint: string) => ({ endpoint, client: 'X' }) as Parameters<typeof peers.mark>[0][number]
  const marked = () => peers.mark([row('webrtc:257'), row('webrtc:258'), row('1.2.3.4:257')])
  // 100.64.1.1 is number 257 of the addresses the engine makes up
  const rows = [
    { endpoint: 'webrtc:257', client: 'X', plugin: true }, { endpoint: 'webrtc:258', client: 'X' }, { endpoint: '1.2.3.4:257', client: 'X' },
  ]
  expect(marked()).toEqual(rows)
  // the engine lists it for a moment yet
  one.leave()
  expect(marked()).toEqual(rows)
})
