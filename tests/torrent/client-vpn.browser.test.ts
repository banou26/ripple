// The page's half of the VPN switch: which engine worker it starts, what it gives each, and that a change of
// the stored choice replaces the worker and leaves exactly one. A browser test because the client registers
// window listeners as it is built.
import { RTCPeerConnection } from '@banou/ponyfill/webrtc'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { destroyTorrentClient, getTorrentClient, setVpn } from '../../src/torrent/client'
import { ICE_SERVERS } from '../../src/torrent/vpn-config'
import { ENGINE_STORE_MS, holdWhileStored } from '../../src/utils/page-work'

type Message = { type: string, id?: number, [key: string]: unknown }

class FakeWorker {
  static made: FakeWorker[] = []
  /** Whether a worker answers when asked to close its sockets, as an engine worker does. */
  static closes = true
  terminated = false
  posted: Message[] = []
  private listeners = new Set<(event: { data: unknown }) => void>()
  constructor (readonly url: URL, readonly options: WorkerOptions) {
    // a page that starts engines without end must fail its test, not fill the machine
    if (FakeWorker.made.length >= 40) throw new Error('more than 40 engine workers were started')
    FakeWorker.made.push(this)
  }
  postMessage (message: Message) {
    this.posted.push(message)
    if (message.type === 'close-sockets' && FakeWorker.closes) queueMicrotask(() => this.say({ type: 'answer', id: message.id }))
  }
  terminate () { this.terminated = true }
  addEventListener (type: string, listener: (event: { data: unknown }) => void) { if (type === 'message') this.listeners.add(listener) }
  removeEventListener (_type: string, listener: (event: { data: unknown }) => void) { this.listeners.delete(listener) }
  /** The worker speaks to its page. */
  say (data: unknown) { for (const listener of [...this.listeners]) listener({ data }) }
}

const page = vi.hoisted(() => ({ relayed: [] as unknown[], unreachable: false, served: [] as { port: unknown, options: unknown }[], closed: 0 }))

// whatever the constant is set to in the source, this file is about the switch working
vi.mock('../../src/torrent/vpn-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/vpn-config')>()),
  WEBRTC_PEERS: true,
}))
vi.mock('@fkn/lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fkn/lib')>()),
  relayWorker: async (worker: unknown) => { page.relayed.push(worker); if (page.unreachable) throw new Error('no way to FKN') },
}))
vi.mock('libtorrent-wasm/webtorrent/page', () => ({
  servePeerLinks: (port: unknown, options: unknown) => { page.served.push({ port, options }); return () => { page.closed++ } },
}))

const alive = () => FakeWorker.made.filter((worker) => !worker.terminated)

beforeEach(() => {
  localStorage.removeItem('ripple:vpn')
  FakeWorker.made = []
  FakeWorker.closes = true
  page.relayed = []
  page.unreachable = false
  page.served = []
  page.closed = 0
  vi.stubGlobal('Worker', FakeWorker)
  // no election: this page runs the engine, as in a browser with no Web Locks
  vi.stubGlobal('navigator', new Proxy(navigator, { get: (target, key) => key === 'locks' ? undefined : Reflect.get(target, key) }))
})

afterEach(() => {
  destroyTorrentClient()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.removeItem('ripple:vpn')
})

it('starts the engine behind the relay, bridged to it, while the VPN is on', () => {
  getTorrentClient()
  expect(FakeWorker.made).toHaveLength(1)
  expect(FakeWorker.made[0]!.options).toEqual({ type: 'module' })
  expect(page.relayed).toEqual([FakeWorker.made[0]])
})

it('starts the engine that has none of FKN\'s servers, bridged for the person\'s own connection, and makes its WebRTC connections, while the VPN is off', () => {
  localStorage.setItem('ripple:vpn', 'off')
  const client = getTorrentClient()
  const heard: unknown[] = []
  ;(client as unknown as { onRaw: (cb: (message: unknown) => void) => void }).onRaw((message) => heard.push(message))
  expect(FakeWorker.made).toHaveLength(1)
  expect(FakeWorker.made[0]!.options).toEqual({ type: 'module', name: 'direct' })
  expect(page.relayed, 'a worker that is not bridged cannot ask FKN Desktop for that connection').toEqual([FakeWorker.made[0]])

  const { port2 } = new MessageChannel()
  FakeWorker.made[0]!.say({ type: 'peer-links', port: port2 })
  expect(page.served).toEqual([{ port: port2, options: { RTCPeerConnection, iceServers: ICE_SERVERS } }])
  expect(heard, 'the port is the page\'s own business, not an engine message').toEqual([])
})

it('says that FKN cannot be reached while the VPN is on, and with it off, where the engine runs on without, does not', async () => {
  page.unreachable = true
  const told: string[] = []
  getTorrentClient().onWorkerError(({ message }) => told.push(message))
  await vi.waitFor(() => expect(told).toEqual(['relayWorker: no way to FKN']))

  await setVpn(false)
  expect(page.relayed).toEqual(FakeWorker.made)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(told).toHaveLength(1)
})

it('replaces the worker when the VPN is switched, and ends the connections the page made for the old one', async () => {
  localStorage.setItem('ripple:vpn', 'off')
  getTorrentClient()
  FakeWorker.made[0]!.say({ type: 'peer-links', port: new MessageChannel().port2 })

  await setVpn(true)
  expect(localStorage.getItem('ripple:vpn')).toBeNull()
  expect(FakeWorker.made.map((worker) => [worker.options.name, worker.terminated])).toEqual([['direct', true], [undefined, false]])
  expect(page.closed).toBe(1)
  expect(page.relayed).toEqual(FakeWorker.made)

  await setVpn(false)
  expect(localStorage.getItem('ripple:vpn')).toBe('off')
  expect(FakeWorker.made.map((worker) => [worker.options.name, worker.terminated])).toEqual([['direct', true], [undefined, true], ['direct', false]])
})

it('lets a running engine write its resume data first, for 2 s at most', async () => {
  getTorrentClient()
  const first = FakeWorker.made[0]!
  first.say({ type: 'ready' })

  // answered: replaced as soon as it says so
  const off = setVpn(false)
  await vi.waitFor(() => expect(first.posted.map((message) => message.type)).toContain('flush-resume'))
  expect(alive()).toEqual([first])
  first.say({ type: 'answer', id: first.posted.find((message) => message.type === 'flush-resume')!.id })
  await off
  expect(first.terminated).toBe(true)

  // never answered: replaced all the same
  const second = FakeWorker.made[1]!
  second.say({ type: 'ready' })
  vi.useFakeTimers()
  const on = setVpn(true)
  await vi.advanceTimersByTimeAsync(1_999)
  expect(alive()).toEqual([second])
  await vi.advanceTimersByTimeAsync(1)
  await on
  expect(second.terminated).toBe(true)
  expect(alive()).toHaveLength(1)
})

const typesOf = (worker: FakeWorker) => worker.posted.map((message) => message.type)
const answerFlush = (worker: FakeWorker) => worker.say({ type: 'answer', id: worker.posted.find((message) => message.type === 'flush-resume')!.id })
const MAGNET = 'magnet:?xt=urn:btih:' + 'a'.repeat(40)

it('tells a starting engine once about an unfinished copy, before handing it the file', async () => {
  const client = getTorrentClient()
  const [worker] = FakeWorker.made
  if (!worker) throw new Error('no engine')
  const live = 'c'.repeat(40)
  const cancelled = 'd'.repeat(40)
  client.reserveStorage(live, true)
  client.reserveStorage(cancelled, true)
  client.reserveStorage(cancelled, false)
  client.addTorrentFile(new Uint8Array([1]), { created: true, savePath: '/dl/' + live })
  worker.say({ type: 'ready' })
  await vi.waitFor(() => expect(typesOf(worker)).toContain('add-torrent-file'))
  const commands = worker.posted.filter((m) => m.type === 'reserve-storage' || m.type === 'add-torrent-file')
  expect(commands).toEqual([{ type: 'reserve-storage', infoHash: live, on: true }, expect.objectContaining({ type: 'add-torrent-file' })])
})

it('reserves only the copy still being written when the next engine takes over', async () => {
  const client = getTorrentClient()
  const [first] = FakeWorker.made
  if (!first) throw new Error('no engine')
  first.say({ type: 'ready' })
  first.say({ type: 'state', torrents: [] })
  const finished = 'f'.repeat(40)
  const pending = 'a'.repeat(40)
  client.reserveStorage(finished, true)
  client.reserveStorage(pending, true)
  await vi.waitFor(() => expect(first.posted.filter((m) => m.type === 'reserve-storage')).toHaveLength(2))
  first.say({ type: 'list', list: [{ infoHash: finished, created: true, savePath: '/dl/' + finished }] })
  const switched = setVpn(false)
  await vi.waitFor(() => expect(typesOf(first)).toContain('flush-resume'))
  answerFlush(first)
  await switched
  const second = FakeWorker.made[1]
  if (!second) throw new Error('no replacement engine')
  second.say({ type: 'ready' })
  await vi.waitFor(() => expect(typesOf(second)).toContain('reserve-storage'))
  expect(second.posted.filter((m) => m.type === 'reserve-storage')).toEqual([{ type: 'reserve-storage', infoHash: pending, on: true }])
})

// the page says "Magnet added" as it sends one
it('gives the next engine what is asked for while the old one writes its resume data', async () => {
  const client = getTorrentClient()
  const first = FakeWorker.made[0]!
  first.say({ type: 'ready' })
  first.say({ type: 'state', torrents: [] })
  const off = setVpn(false)
  await vi.waitFor(() => expect(typesOf(first)).toContain('flush-resume'))
  client.addMagnet(MAGNET)
  // a handle says nothing to the next engine, so this one may still do it
  client.pause(1)
  await vi.waitFor(() => expect(typesOf(first)).toContain('pause'))
  answerFlush(first)
  await off
  expect(typesOf(first)).not.toContain('add-magnet')
  const second = FakeWorker.made[1]!
  second.say({ type: 'ready' })
  await vi.waitFor(() => expect(second.posted).toContainEqual(expect.objectContaining({ type: 'add-magnet', magnet: MAGNET })))
  expect(typesOf(second)).not.toContain('pause')
  // THE CONTROL: from then on it is sent what is asked for at once
  client.reserveStorage('b'.repeat(40), true)
  await vi.waitFor(() => expect(typesOf(second)).toContain('reserve-storage'))
})

it('keeps what waited for an engine from one that is ready only as it is ended', async () => {
  const client = getTorrentClient()
  const starting = FakeWorker.made[0]!
  FakeWorker.closes = false
  client.addMagnet(MAGNET)
  const off = setVpn(false)
  await vi.waitFor(() => expect(typesOf(starting)).toContain('close-sockets'))
  starting.say({ type: 'ready' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  starting.say({ type: 'answer', id: starting.posted.find((message) => message.type === 'close-sockets')!.id })
  await off
  expect(typesOf(starting)).not.toContain('add-magnet')
  FakeWorker.made[1]!.say({ type: 'ready' })
  await vi.waitFor(() => expect(typesOf(FakeWorker.made[1]!)).toContain('add-magnet'))
})

it('gives it to the engine that stays when the choice goes back while it saves', async () => {
  const client = getTorrentClient()
  const only = FakeWorker.made[0]!
  only.say({ type: 'ready' })
  const off = setVpn(false)
  await vi.waitFor(() => expect(typesOf(only)).toContain('flush-resume'))
  client.addMagnet(MAGNET)
  const on = setVpn(true)
  answerFlush(only)
  await Promise.all([off, on])
  expect(alive()).toEqual([only])
  await vi.waitFor(() => expect(typesOf(only)).toContain('add-magnet'))
})

// peers see the person's address until the engine is replaced, and an add used to put that off for 12 s
it('replaces the engine right after an add once it says what it was given is stored, and waits for that as long as it can take', async () => {
  getTorrentClient()
  const first = FakeWorker.made[0]!
  first.say({ type: 'ready' })
  vi.useFakeTimers()
  holdWhileStored()
  const off = setVpn(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(typesOf(first)).toContain('flush-resume')
  answerFlush(first)
  await off
  expect(first.terminated).toBe(true)

  const second = FakeWorker.made[1]!
  second.say({ type: 'ready' })
  const on = setVpn(true)
  await vi.advanceTimersByTimeAsync(ENGINE_STORE_MS - 1)
  expect(alive(), 'ended with an add it had yet to store').toEqual([second])
  await vi.advanceTimersByTimeAsync(1)
  await on
  expect(second.terminated).toBe(true)
})

// the relay keeps a worker's sockets until they are closed, and ending a worker closes none
it('has an engine behind the relay close what it holds there before it is ended, one still starting too, for 1.5 s at most', async () => {
  getTorrentClient()
  const starting = FakeWorker.made[0]!
  FakeWorker.closes = false

  // not ready yet: it may hold its port already, so it is asked past everything that waits for an engine
  const off = setVpn(false)
  await vi.waitFor(() => expect(starting.posted.map((message) => message.type)).toEqual(['close-sockets']))
  expect(alive(), 'ended before it said its sockets were closed').toEqual([starting])
  starting.say({ type: 'answer', id: starting.posted[0]!.id })
  await off
  expect(starting.terminated).toBe(true)

  // back behind the relay, with no wait for the other: what FKN Desktop holds for it goes with its bridge
  await setVpn(true)
  expect(FakeWorker.made[1]!.posted).toEqual([])
  // and that worker never answers: replaced all the same
  const silent = FakeWorker.made[2]!
  vi.useFakeTimers()
  const offAgain = setVpn(false)
  await vi.advanceTimersByTimeAsync(1_499)
  expect(silent.posted.map((message) => message.type)).toEqual(['close-sockets'])
  expect(alive()).toEqual([silent])
  await vi.advanceTimersByTimeAsync(1)
  await offAgain
  expect(silent.terminated).toBe(true)
  expect(alive()).toHaveLength(1)
})

it('makes no connection of the browser for an engine behind the relay, whatever its worker asks', () => {
  getTorrentClient()
  const heard: unknown[] = []
  ;(getTorrentClient() as unknown as { onRaw: (cb: (message: unknown) => void) => void }).onRaw((message) => heard.push(message))
  FakeWorker.made[0]!.say({ type: 'peer-links', port: new MessageChannel().port2 })
  expect(page.served).toEqual([])
  expect(heard).toEqual([])
})

it('follows a change another page stored', async () => {
  getTorrentClient()
  localStorage.setItem('ripple:vpn', 'off')
  window.dispatchEvent(new StorageEvent('storage', { key: 'ripple:vpn' }))
  await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(2))
  expect(FakeWorker.made[0]!.terminated).toBe(true)
  expect(FakeWorker.made[1]!.options.name).toBe('direct')
})

it('leaves one worker, on the last choice, after 20 changes in a row', async () => {
  getTorrentClient()
  const changes: Promise<void>[] = []
  for (let i = 0; i < 20; i++) {
    changes.push(setVpn(i % 2 === 1))
    // some within one step of the change before, some after a worker has answered ready
    if (i % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 3))
    if (i % 5 === 0) FakeWorker.made.at(-1)!.say({ type: 'ready' })
    for (const worker of alive()) {
      const flush = worker.posted.find((message) => message.type === 'flush-resume')
      if (flush) worker.say({ type: 'answer', id: flush.id })
    }
  }
  for (const worker of alive()) {
    const flush = worker.posted.find((message) => message.type === 'flush-resume')
    if (flush) worker.say({ type: 'answer', id: flush.id })
  }
  await Promise.all(changes)

  expect(FakeWorker.made.length).toBeGreaterThan(1)
  expect(alive()).toHaveLength(1)
  expect(alive()[0]).toBe(FakeWorker.made.at(-1))
  expect(alive()[0]!.options.name, 'the last change turned the VPN on').toBeUndefined()
  expect(localStorage.getItem('ripple:vpn')).toBeNull()
})

it('says which transport the engine runs on, to a page that asks later too', () => {
  const client = getTorrentClient()
  const early: string[] = []
  client.onTransport((transport) => early.push(transport))
  expect(early, 'nothing is known before an engine has said').toEqual([])
  FakeWorker.made[0]!.say({ type: 'ready' })
  FakeWorker.made[0]!.say({ type: 'state', torrents: [], transport: 'relay' })
  FakeWorker.made[0]!.say({ type: 'state', torrents: [], transport: 'relay' })
  FakeWorker.made[0]!.say({ type: 'state', torrents: [], transport: 'direct' })
  const late: string[] = []
  client.onTransport((transport) => late.push(transport))
  expect(early).toEqual(['relay', 'direct'])
  expect(late).toEqual(['direct'])
})

it('forgets the transport of an engine it replaced, until the new one says its own', async () => {
  const client = getTorrentClient()
  FakeWorker.made[0]!.say({ type: 'ready' })
  FakeWorker.made[0]!.say({ type: 'state', torrents: [], transport: 'relay' })
  const off = setVpn(false)
  await vi.waitFor(() => expect(FakeWorker.made[0]!.posted.map((message) => message.type)).toContain('flush-resume'))
  FakeWorker.made[0]!.say({ type: 'answer', id: FakeWorker.made[0]!.posted.find((message) => message.type === 'flush-resume')!.id })
  await off

  const told: string[] = []
  client.onTransport((transport) => told.push(transport))
  expect(told, 'the engine that said relay is gone').toEqual([])
  FakeWorker.made[1]!.say({ type: 'ready' })
  FakeWorker.made[1]!.say({ type: 'state', torrents: [], transport: 'direct' })
  expect(told).toEqual(['direct'])
})
