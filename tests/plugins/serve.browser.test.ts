// A plugin asked what it can send of each torrent that downloads, connected through a stand-in for fkn.app's packages API.
// The engine is the test: it takes the `serve` commands and reads over their ports. What the real one does with them is in
// tests/torrent/plugin-peers-engine.test.ts.

// as a plugin's author gets them
import type { PluginTorrent, Served, Switch } from '../../src/sdk'
import type { PluginAnswer, PluginServe } from '../../src/torrent/plugin-peers'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { fasterWaits } from '../faster-waits'
import { entry, snapshot } from './engine-double'
import { fkn } from './packages-double'

fasterWaits(5)

const memory = vi.hoisted(() => ({ store: new Map<string, unknown>() }))
const engine = vi.hoisted(() => ({ double: undefined as unknown as import('./engine-double').EngineDouble }))

vi.mock('@fkn/lib/packages', () => import('./packages-double'))
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('idb-keyval', async () => {
  const made = (await import('./engine-double')).memoryStore()
  memory.store = made.store
  return made.module
})
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  engine.double = (await import('./engine-double')).engineDouble(real)
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => engine.double.client }
})

const { connectPlugin, RECONNECT_MS, removePlugin } = await import('../../src/plugins/host')
const { SERVE_MS } = await import('../../src/plugins/serve')
const { answer, SWITCHES_KEY } = await import('../../src/plugins/switches')

const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(40)) as [string, string, string, string]
const magnet = (hash: string) => `magnet:?xt=urn:btih:${hash}`

const STATUS = {
  state: 3, paused: false, autoManaged: true, errorCode: 0, error: '', flags: 0, progress: 0, totalDone: 0, totalWanted: 300, totalWantedDone: 0,
  downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, allTimeDownload: 0, allTimeUpload: 0, activeSeconds: 0, seedingSeconds: 0,
}
/** A torrent as the engine reports it: with its files, downloading unless `status` says otherwise. */
const torrent = (handle: number, hash: string, status: Partial<typeof STATUS> = {}) => ({
  ...snapshot({ handle, magnet: magnet(hash) }),
  files: {
    pieceLength: 16_384, numPieces: 1, totalSize: 300, contentSize: 300, storageIndex: handle,
    files: [{ path: 'Pack/a.bin', size: 100, offset: 0, pad: false }, { path: 'Pack/b.bin', size: 200, offset: 100, pad: false }],
  },
  status: { ...STATUS, ...status },
})
const state = (...torrents: object[]) => engine.double.say({ type: 'state', torrents })

/** The torrents the engine was handed the plugin for, newest last. */
const handed = () => engine.double.posted.filter((m) => m.type === 'serve') as unknown as PluginServe[]
/** The engine's end of a command: a read over its port, and whether it was told that the plugin is gone. */
const engineEnd = ({ port }: PluginServe) => {
  const answers = new Map<number, (answer: PluginAnswer) => void>()
  const end = { gone: false, id: 0 }
  port.onmessage = ({ data }: MessageEvent<PluginAnswer | null>) => { if (data) answers.get(data.id)?.(data); else end.gone = true }
  return {
    gone: () => end.gone,
    abort: (id: number) => port.postMessage({ id, abort: true }),
    read: (file: number, offset: number, length: number) => new Promise<PluginAnswer>((resolve) => {
      const id = ++end.id
      answers.set(id, resolve)
      port.postMessage({ id, file, offset, length })
    }),
  }
}

let n = 0
/** A plugin whose `serve` answers with `answers`, connected, its switch on unless told otherwise. */
const plugin = async (answers: (torrent: PluginTorrent) => unknown, { on = true, asks = ['serve'] as Switch[] } = {}) => {
  const uri = `npm:@someone/sender-${++n}`
  const asked: PluginTorrent[] = []
  fkn.plugins.set(uri, {
    name: `Sender ${n}`, version: '1.0.0',
    payload: { asks, serve: async (torrent: PluginTorrent) => { asked.push(torrent); return answers(torrent) } },
  })
  fkn.installed.push({ uri, name: `Sender ${n}`, version: '1.0.0', installedAt: 1 })
  await answer(uri, { serve: on })
  await connectPlugin(uri)
  return { uri, asked, hashes: () => asked.map(({ infoHash }) => infoHash) }
}
const bytesOf = (file: number, offset: number, length: number) => Uint8Array.from({ length }, (_, i) => file * 50 + offset + i)
const read: Served['read'] = async (file, offset, length) => bytesOf(file, offset, length)
const settle = () => new Promise((resolve) => setTimeout(resolve, 750))

beforeEach(() => {
  fkn.reset()
  memory.store.clear()
  engine.double.posted.length = 0
  engine.double.start([entry(A), entry(B), entry(C, { ephemeral: true }), entry(D)])
})
afterEach(async () => {
  vi.useRealTimers()
  for (const uri of [...fkn.plugins.keys()]) await removePlugin(uri)
})

it('asks it once about each torrent that downloads and whose files are known, a temporary one too', async () => {
  state(torrent(1, A), torrent(2, B, { paused: true }), torrent(3, C), { ...torrent(4, D), files: null })
  const { uri, asked, hashes } = await plugin(({ infoHash }) => infoHash === A ? { files: [1], read } : { read })
  await vi.waitFor(() => expect(handed()).toHaveLength(2))
  expect(asked).toMatchObject([
    { infoHash: A, state: 'downloading', temporary: false, files: [{ index: 0, name: 'Pack/a.bin', size: 100 }, { index: 1, name: 'Pack/b.bin', size: 200 }] },
    { infoHash: C, temporary: true },
  ])
  expect(handed()).toMatchObject([
    { handle: 1, uri, name: `Sender ${n}`, files: [1] },
    { handle: 3, uri, name: `Sender ${n}`, files: undefined },
  ])
  state(torrent(1, A), torrent(2, B, { paused: true }), torrent(3, C), { ...torrent(4, D), files: null })
  await settle()
  expect(hashes()).toEqual([A, C])
  state(torrent(1, A, { paused: true }), torrent(2, B), torrent(3, C), torrent(4, D))
  await vi.waitFor(() => expect(hashes()).toEqual([A, C, B, D]))
  state(torrent(1, A), torrent(2, B), torrent(3, C), torrent(4, D))
  await settle()
  expect(hashes()).toEqual([A, C, B, D])
})

it('hands the engine each read\'s bytes, nothing for one it rejects, and aborts one that nobody needs', async () => {
  const signals: AbortSignal[] = []
  await plugin(() => ({
    read: async (file: number, offset: number, length: number, { signal }: { signal: AbortSignal }) => {
      signals.push(signal)
      if (offset === 7) throw new Error('not now')
      if (offset === 9) await new Promise(() => {})
      return bytesOf(file, offset, length)
    },
  }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  const end = engineEnd(handed()[0]!)
  expect(await end.read(1, 20, 5)).toEqual({ id: 1, data: bytesOf(1, 20, 5) })
  expect(await end.read(1, 7, 5)).toEqual({ id: 2, data: undefined })
  // osra keeps a channel open for a signal that crossed until it aborts
  await vi.waitFor(() => expect(signals.map(({ aborted }) => aborted), 'the reads that are over').toEqual([true, true]))
  void end.read(0, 9, 5)
  await vi.waitFor(() => expect(signals).toHaveLength(3))
  await settle()
  expect(signals[2]!.aborted).toBe(false)
  end.abort(3)
  await vi.waitFor(() => expect(signals[2]!.aborted).toBe(true))
  expect(end.gone()).toBe(false)
})

it('asks nothing while its switch is off, and ends its part at once when it is turned off', async () => {
  state(torrent(1, A))
  let signal: AbortSignal | undefined
  const { uri, hashes } = await plugin(() => ({
    read: (_file: number, _offset: number, _length: number, options: { signal: AbortSignal }) => { signal = options.signal; return new Promise(() => {}) },
  }), { on: false })
  await settle()
  expect(hashes()).toEqual([])
  await answer(uri, { serve: true })
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  const end = engineEnd(handed()[0]!)
  void end.read(0, 0, 5)
  await vi.waitFor(() => expect(signal).toBeDefined())
  await answer(uri, { serve: false })
  await vi.waitFor(() => expect(end.gone()).toBe(true))
  await vi.waitFor(() => expect(signal!.aborted).toBe(true))
  state(torrent(1, A), torrent(2, B))
  await settle()
  expect(hashes()).toEqual([A])
  await answer(uri, { serve: true })
  await vi.waitFor(() => expect(hashes()).toEqual([A, A, B]))
})

it('looks its switch up again for every read', async () => {
  const reads: number[] = []
  const { uri } = await plugin(() => ({ read: async (file: number, offset: number, length: number) => { reads.push(offset); return bytesOf(file, offset, length) } }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  const end = engineEnd(handed()[0]!)
  // another tab turned it off, and this one has not heard yet
  memory.store.set(SWITCHES_KEY, { [uri]: { serve: false } })
  expect(await end.read(0, 3, 5)).toEqual({ id: 1, data: undefined })
  memory.store.set(SWITCHES_KEY, { [uri]: { serve: true } })
  expect((await end.read(0, 4, 5)).data).toHaveLength(5)
  expect(reads).toEqual([4])
})

it.each([
  ['null', () => null],
  ['an answer without read', () => ({ files: [0] })],
  ['files that are no list of indexes', () => ({ files: ['a.bin'], read })],
  ['a throw', () => { throw new Error('no') }],
])('takes %s for nothing to send, and does not ask again', async (_what, answers) => {
  const { hashes } = await plugin(answers)
  state(torrent(1, A))
  await vi.waitFor(() => expect(hashes()).toEqual([A]))
  await settle()
  state(torrent(1, A))
  await settle()
  expect(handed()).toEqual([])
  expect(hashes()).toEqual([A])
})

it('hands the engine no answer that comes after its switch was turned off', async () => {
  let late = (_answer: Served) => {}
  const { uri, hashes } = await plugin(() => new Promise<Served>((resolve) => { late = resolve }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(hashes()).toEqual([A]))
  await answer(uri, { serve: false })
  await settle()
  late({ read })
  await settle()
  expect(handed()).toEqual([])
})

it('asks about a torrent once its hash is known, which one the engine alone can read lacks at first', async () => {
  const { hashes } = await plugin(() => ({ read }))
  state({ ...torrent(1, A), magnet: '' })
  await settle()
  expect(hashes()).toEqual([])
  state(torrent(1, A))
  await vi.waitFor(() => expect(hashes()).toEqual([A]))
})

it('takes no answer within 30 s for nothing to send', async () => {
  let late = (_answer: Served) => {}
  const { hashes } = await plugin(() => new Promise<Served>((resolve) => { late = resolve }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  state(torrent(1, A))
  await vi.waitFor(() => expect(hashes()).toEqual([A]))
  await vi.advanceTimersByTimeAsync(SERVE_MS)
  vi.useRealTimers()
  late({ read })
  await settle()
  expect(handed()).toEqual([])
})

it('asks again about each torrent that downloads after serveChanged, at most once a second', async () => {
  const { uri, hashes } = await plugin(() => ({ read }))
  state(torrent(1, A), torrent(2, B), torrent(3, C))
  await vi.waitFor(() => expect(hashes()).toEqual([A, B, C]))
  state(torrent(1, A), torrent(2, B), torrent(3, C, { paused: true }))
  const ripple = await fkn.rippleOf(uri)
  await ripple.serveChanged()
  await vi.waitFor(() => expect(hashes()).toEqual([A, B, C, A, B]))
  state(torrent(1, A), torrent(2, B), torrent(3, C))
  await vi.waitFor(() => expect(hashes(), 'the paused one, once it goes on').toEqual([A, B, C, A, B, C]))
  const from = Date.now()
  await Promise.all([ripple.serveChanged(), ripple.serveChanged(), ripple.serveChanged()])
  await vi.waitFor(() => expect(hashes()).toHaveLength(9), { timeout: 3_000 })
  expect(Date.now() - from).toBeGreaterThan(100)
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  expect(hashes()).toHaveLength(9)
})

/**
 * A plugin whose `serve` gives one of `answers` after the other. Its reads send the answer's number: from 7 none, from 8
 * one too few, from 9 nothing until they are ended, and from 10 not even then.
 */
const changing = async (...answers: ({ files?: number[] } | null)[]) => {
  const signals: AbortSignal[] = []
  let asked = 0
  const { uri } = await plugin(() => {
    const now = ++asked
    const answer = answers[now - 1]
    return answer && {
      ...answer,
      read: async (_file: number, offset: number, length: number, { signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        if (offset === 7) throw new Error('not now')
        if (offset === 9) await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))) })
        if (offset === 10) await new Promise(() => {})
        return new Uint8Array(offset === 8 ? length - 1 : length).fill(now)
      },
    }
  })
  state(torrent(1, A))
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  return {
    signals,
    end: engineEnd(handed()[0]!),
    change: async () => {
      const before = asked
      await (await fkn.rippleOf(uri)).serveChanged()
      await vi.waitFor(() => expect(asked).toBe(before + 1), { timeout: 3_000 })
      await settle()
    },
  }
}

it('goes on where serveChanged names the same files, and reads from the new answer', async () => {
  const { signals, end, change } = await changing({ files: [1, 0] }, { files: [1, 0] })
  expect((await end.read(1, 0, 3)).data).toEqual(Uint8Array.of(1, 1, 1))
  void end.read(1, 9, 3)
  await vi.waitFor(() => expect(signals).toHaveLength(2))
  await change()
  expect((await end.read(1, 0, 3)).data).toEqual(Uint8Array.of(2, 2, 2))
  expect({ gone: end.gone(), aborted: signals[1]!.aborted, handed: handed().length }).toEqual({ gone: false, aborted: false, handed: 1 })
})

it.each([
  ['names other files', { files: [0, 1] }, 9, false, [[1], [0, 1]]],
  ['says that it has none any more', null, 9, false, [[1]]],
  // after which the engine may leave it alone for minutes
  ['names the same files after a read that failed', { files: [1] }, 7, false, [[1], [1]]],
  ['names the same files after a read that was too short', { files: [1] }, 8, false, [[1], [1]]],
  ['names the same files after a read that the engine ended', { files: [1] }, 10, true, [[1], [1]]],
])('starts over once when serveChanged %s', async (_what, next, offset, ended, files) => {
  const { signals, end, change } = await changing({ files: [1] }, next, next)
  void end.read(1, offset, 3)
  await vi.waitFor(() => expect(signals).toHaveLength(1))
  if (ended) end.abort(1)
  await change()
  await vi.waitFor(() => expect(end.gone()).toBe(true))
  await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true))
  expect(handed().map((command) => command.files)).toEqual(files)
  // the read that ended was none of the new one's
  await change()
  expect(handed().map((command) => command.files)).toEqual(files)
})

it('takes each answer as it comes, but none to an earlier question after that to a later one', async () => {
  const late: ((answer: Served | null) => void)[] = []
  const { uri } = await plugin(() => new Promise((resolve) => { late.push(resolve) }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(late).toHaveLength(1))
  const ripple = await fkn.rippleOf(uri)
  for (const count of [2, 3]) {
    await ripple.serveChanged()
    await vi.waitFor(() => expect(late).toHaveLength(count), { timeout: 3_000 })
  }
  late[0]!({ files: [0], read })
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  late[2]!({ files: [1], read })
  await vi.waitFor(() => expect(handed()).toHaveLength(2))
  const end = engineEnd(handed()[1]!)
  late[1]!(null)
  await settle()
  expect(end.gone()).toBe(false)
  expect(handed()).toHaveLength(2)
})

it('asks the plugin again about the torrents of a new engine, and of one added again after a removal', async () => {
  const { hashes } = await plugin(() => ({ read }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  const first = engineEnd(handed()[0]!)
  engine.double.attach()
  engine.double.say({ type: 'ready' })
  engine.double.say({ type: 'list', list: [entry(A), entry(B)] })
  // the new engine numbers them its own way, from its first state on
  state(torrent(1, B), torrent(2, A))
  await vi.waitFor(() => expect(first.gone()).toBe(true))
  await vi.waitFor(() => expect(handed().map(({ handle }) => handle)).toEqual([1, 1, 2]))
  expect(hashes()).toEqual([A, B, A])
  const removed = engineEnd(handed()[2]!)
  state(torrent(1, B))
  await vi.waitFor(() => expect(removed.gone()).toBe(true))
  state(torrent(1, B), torrent(2, A))
  await vi.waitFor(() => expect(hashes()).toEqual([A, B, A, A]))
})

it('ends its part when its frame closes, and asks it again once it is back', async () => {
  const { uri, hashes } = await plugin(() => ({ read }))
  state(torrent(1, A))
  await vi.waitFor(() => expect(handed()).toHaveLength(1))
  const end = engineEnd(handed()[0]!)
  fkn.closeFrames(uri)
  await vi.waitFor(() => expect(end.gone()).toBe(true))
  state(torrent(1, A), torrent(2, B))
  await settle()
  expect(hashes()).toEqual([A])
  await vi.waitFor(() => expect(hashes()).toEqual([A, A, B]), { timeout: RECONNECT_MS + 3_000 })
  const back = engineEnd(handed()[1]!)
  await removePlugin(uri)
  await vi.waitFor(() => expect(back.gone()).toBe(true))
})

it('asks nothing in a tab that does not run the engine', async () => {
  engine.double.start([entry(A)], [], false)
  state(torrent(1, A))
  const { hashes } = await plugin(() => ({ read }))
  await settle()
  expect(hashes()).toEqual([])
  engine.double.start([entry(A)])
  state(torrent(1, A))
  await vi.waitFor(() => expect(hashes(), 'once it does (control)').toEqual([A]))
})

it('asks a plugin that has serve but does not ask for the switch nothing', async () => {
  state(torrent(1, A))
  const { hashes } = await plugin(() => ({ read }), { asks: ['read'] })
  await settle()
  expect(hashes()).toEqual([])
})
