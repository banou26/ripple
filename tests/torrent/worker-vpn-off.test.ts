// With the VPN off the page connects WebRTC peers itself. FKN Desktop can also supply device sockets.
import { expect, it, vi } from 'vitest'

import { installWorkerGlobals } from '../utils/worker-rig'
import { TRACKERS } from '../../src/torrent/vpn-config'

const engine = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  swarms: [] as { session: unknown, options: Record<string, unknown> }[],
  ports: [] as unknown[],
  refresh: vi.fn(),
  /** Who hears what FKN says on the engine's last UDP socket. */
  udp: new Map<string, (() => void)[]>(),
  relay: { createSocket: vi.fn(), connect: vi.fn(), lookup: vi.fn(), createWebRTC: vi.fn(), rtcLinks: vi.fn() },
  offline: { net: { is: 'no net' }, dgram: { is: 'no dgram' }, dnsLookup: () => {} },
  peers: 0,
  paused: false,
  /** What the swarm says of each running torrent. */
  torrents: [] as { handle: number, trackers: Record<string, unknown>[] }[],
  /** libtorrent's own tracker rows for the inspected torrent. */
  own: [] as Record<string, unknown>[],
}))

// Install before the worker starts its own timers.
vi.useFakeTimers()
const rig = installWorkerGlobals({ estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }), name: 'direct' })

// whatever the constant is set to in the source, this file is about WebRTC peers running
vi.mock('../../src/torrent/vpn-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/vpn-config')>()),
  WEBRTC_PEERS: true,
}))
vi.mock('@fkn/lib/net', () => ({ connect: engine.relay.connect, isIPv4: () => true }))
vi.mock('@fkn/lib/dgram', () => ({ createSocket: engine.relay.createSocket }))
vi.mock('@fkn/lib/websocket', () => ({ WebSocket: class RelayWebSocket {} }))
vi.mock('@fkn/lib/dns', () => ({ lookup: engine.relay.lookup }))
vi.mock('libtorrent-wasm/webrtc', () => ({ createWebRTC: engine.relay.createWebRTC }))
vi.mock('libtorrent-wasm/webtorrent', () => ({
  webtorrentPeers: (session: unknown, options: Record<string, unknown>) => {
    engine.swarms.push({ session, options })
    return { refresh: engine.refresh, close: () => {}, snapshot: () => ({ torrents: engine.torrents, dropped: 0, unmade: 0 }), onchange: null }
  },
  pageLinks: (port: unknown) => { engine.ports.push(port); return { links: 'of the page' } },
  rtcLinks: engine.relay.rtcLinks,
}))
vi.mock('libtorrent-wasm', async () => {
  const { fakeSession } = await import('../utils/worker-rig')
  return {
    createSession: async (options: Record<string, unknown>) => {
      engine.created.push(options)
      return fakeSession({
        // a download that runs and finds nobody, until `peers` says otherwise
        status: () => ({
          state: 3, paused: engine.paused, autoManaged: true, errorCode: 0, totalDone: 0, downloadRate: 0, numPeers: engine.peers,
          activeSeconds: 0, seedingSeconds: 0, allTimeDownload: 0, allTimeUpload: 0, wasted: 0,
        }),
        saveResumeData: async () => new Uint8Array([1]),
        lastTrackers: () => engine.own,
        pauseTorrent: () => {},
        resumeTorrent: () => {},
      })
    },
    offlineHost: () => engine.offline,
    PRIORITY: { skip: 0 },
    TORRENT_FLAG: { uploadMode: 1 },
  }
})
vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>()
  return {
    get: async (key: string) => store.get(key),
    set: async (key: string, value: unknown) => { store.set(key, value) },
    del: async (key: string) => { store.delete(key) },
    update: async (key: string, fn: (prev: unknown) => unknown) => { store.set(key, fn(store.get(key))) },
  }
})

type Given = {
  dgram: { createSocket: (type: string) => { bind: (port: number) => void, on: (event: string, listener: () => void) => void } }
  dnsLookup: (name: string, options: object) => Promise<unknown>
  reserveListenPort: boolean
  storage: unknown
}
engine.relay.createSocket.mockImplementation(() => {
  engine.udp.clear()
  return { on: (event: string, listener: () => void) => { engine.udp.set(event, [...engine.udp.get(event) ?? [], listener]) }, bind: () => {} }
})

const lastState = () => rig.of('state').at(-1) as unknown as {
  transport?: string
  torrents: { handle: number, noPeersSince?: number, recovery: unknown }[]
  detail: { trackers: Record<string, unknown>[] } | null
}

it('starts the engine on the person\'s own connection, and hands the page the port its connections are asked on with the first torrent', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('ready')).toHaveLength(1))

  expect(engine.created).toHaveLength(1)
  const { dgram, dnsLookup, reserveListenPort, storage } = engine.created[0] as Given
  // a port at the relay would be asked for before the start
  expect(reserveListenPort).toBe(false)
  expect(storage).toBeDefined()
  dgram.createSocket('udp4')
  expect(engine.relay.createSocket.mock.calls).toEqual([[{ type: 'udp4', relay: { id: 'device' } }]])
  // with no lookup of its own the engine would ask 1.1.1.1
  await dnsLookup('tracker.example', { family: 4 })
  expect(engine.relay.lookup.mock.calls).toEqual([['tracker.example', { family: 4, relay: { id: 'device' } }]])
  engine.relay.createSocket.mockClear()
  engine.relay.lookup.mockClear()

  await vi.advanceTimersByTimeAsync(2_000)
  expect(rig.of('peer-links'), 'peers were looked for with no torrent').toEqual([])
  rig.send({ type: 'add-magnet', magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}` })
  await vi.waitFor(() => expect(rig.of('added')).toHaveLength(1))
  const links = rig.of('peer-links')
  expect(links).toHaveLength(1)
  expect(links[0]!.port).toBeInstanceOf(MessagePort)
  expect(engine.ports).toHaveLength(1)
  expect(engine.ports[0]).toBeInstanceOf(MessagePort)
  expect(engine.ports[0], 'the worker keeps one end and the page gets the other').not.toBe(links[0]!.port)
})

it('finds peers through the browser\'s own WebSocket, at the two trackers, with nothing of the relay', () => {
  expect(engine.swarms).toHaveLength(1)
  const { options } = engine.swarms[0]!
  expect(options.WebSocket).toBe(WebSocket)
  expect(options.trackers).toEqual(TRACKERS)
  expect(options.links).toEqual({ links: 'of the page' })
  expect(options.relay).toBeUndefined()
  for (const call of Object.values(engine.relay)) expect(call).toHaveBeenCalledTimes(0)
})

it('says which transport it runs on, and lets the swarm act on each pump', async () => {
  await vi.waitFor(() => expect(lastState().transport).toBe('direct'))
  const before = engine.refresh.mock.calls.length
  await vi.advanceTimersByTimeAsync(1_500)
  expect(engine.refresh.mock.calls.length - before).toBe(3)
  // on every beat: a tab that joins later is told by the one it hears first
  expect(rig.of('state').slice(-3).map((state) => state.transport)).toEqual(['direct', 'direct', 'direct'])
})

it('says since when a download has had nobody, takes it back with a peer, and never calls that a stall', async () => {
  await vi.advanceTimersByTimeAsync(1_000)
  const since = lastState().torrents[0]!.noPeersSince
  expect(since).toBeTypeOf('number')

  // past the 10 s a new torrent is left alone and the 120 s after which a relay engine calls it stalled
  await vi.advanceTimersByTimeAsync(140_000)
  expect(lastState().torrents[0]!.noPeersSince, 'the moment it was left alone, not the last look').toBe(since)
  expect(lastState().torrents[0]!.recovery, 'nobody found is ordinary here').toBeNull()

  engine.peers = 1
  await vi.advanceTimersByTimeAsync(1_000)
  expect('noPeersSince' in lastState().torrents[0]!, 'the beat carries it for a torrent that has peers').toBe(false)
})

// a paused download looks for nobody, and a row that said Still searching of it would not be true
it('says nothing of a paused download, and counts from the moment it runs again', async () => {
  engine.peers = 0
  await vi.advanceTimersByTimeAsync(1_000)
  const since = lastState().torrents[0]!.noPeersSince
  // THE CONTROL: running with nobody, it says since when
  expect(since).toBeTypeOf('number')

  engine.paused = true
  await vi.advanceTimersByTimeAsync(1_000)
  expect('noPeersSince' in lastState().torrents[0]!).toBe(false)

  await vi.advanceTimersByTimeAsync(60_000)
  engine.paused = false
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().torrents[0]!.noPeersSince, 'counted from before the pause').toBeGreaterThan(since! + 60_000)
})

// libtorrent has no use for a WebSocket tracker, so its rows never list the ones every peer here comes through
it('lists the WebSocket trackers of the inspected torrent after libtorrent\'s own, with what each last said', async () => {
  const { handle } = lastState().torrents[0]!
  // as the engine reads trackers with nothing behind them: a v1 torrent's ask that failed at once and one in flight,
  // and a hybrid's, whose failures do count, with the error the tab would show beside its state
  engine.own = [
    { url: 'udp://tracker.example.org:6969/announce', message: '', tier: 0, fails: 0, updating: false, verified: false, nextAnnounceIn: 101, seeders: -1, leechers: -1, downloaded: -1 },
    { url: 'udp://192.0.2.7:1337/announce', message: '', tier: 1, fails: 0, updating: true, verified: false, nextAnnounceIn: -1, seeders: -1, leechers: -1, downloaded: -1 },
    { url: 'http://tracker.example.net/announce', message: 'timed out', tier: 2, fails: 2, updating: false, verified: false, nextAnnounceIn: 49, seeders: -1, leechers: -1, downloaded: -1 },
  ]
  // nothing reaches them, so none is working, nor being announced to, nor due again, nor has an error to give
  const notContacted = [
    { url: 'udp://tracker.example.org:6969/announce', message: '', tier: 0, fails: -1, updating: false, verified: false, nextAnnounceIn: -1, seeders: -1, leechers: -1, downloaded: -1 },
    { url: 'udp://192.0.2.7:1337/announce', message: '', tier: 1, fails: -1, updating: false, verified: false, nextAnnounceIn: -1, seeders: -1, leechers: -1, downloaded: -1 },
    { url: 'http://tracker.example.net/announce', message: '', tier: 2, fails: -1, updating: false, verified: false, nextAnnounceIn: -1, seeders: -1, leechers: -1, downloaded: -1 },
  ]
  engine.torrents = [
    { handle: handle + 1, trackers: [{ url: 'wss://another.example.org', connected: true, seeders: 9, leechers: 9, answeredAt: 1, failure: null }] },
    {
      handle,
      trackers: [
        { url: TRACKERS[0]!, connected: true, seeders: 4, leechers: 2, answeredAt: 1_700_000_000_000, failure: null },
        { url: TRACKERS[1]!, connected: false, seeders: null, leechers: null, answeredAt: null, failure: null },
        { url: 'wss://tracker.example.org', connected: true, seeders: null, leechers: null, answeredAt: 1_700_000_000_000, failure: 'unregistered torrent' },
      ],
    },
  ]
  rig.send({ type: 'inspect', handle })
  await vi.advanceTimersByTimeAsync(1_000)

  const quiet = { tier: 0, updating: false, nextAnnounceIn: -1, downloaded: -1 }
  expect(lastState().detail!.trackers).toEqual([
    ...notContacted,
    { ...quiet, url: TRACKERS[0], message: '', fails: 0, verified: true, seeders: 4, leechers: 2 },
    // never answered is not zero failures
    { ...quiet, url: TRACKERS[1], message: '', fails: -1, verified: false, seeders: -1, leechers: -1 },
    { ...quiet, url: 'wss://tracker.example.org', message: 'unregistered torrent', fails: 1, verified: true, seeders: -1, leechers: -1 },
  ])

  // a torrent the swarm does not run, a paused one for instance, has libtorrent's rows alone
  engine.torrents = []
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().detail!.trackers).toEqual(notContacted)
  rig.send({ type: 'inspect', handle: null })
})

it('answers a page that waits for the resume data to be written', async () => {
  rig.send({ type: 'flush-resume', id: 41 })
  await vi.waitFor(() => expect(rig.of('answer')).toEqual([{ type: 'answer', id: 41 }]))
})

const refuseDevice = () => {
  const { dgram } = engine.created[0] as Given
  const socket = dgram.createSocket('udp4')
  const heard = vi.fn()
  socket.on('error', heard)
  socket.bind(0)
  for (const listener of engine.udp.get('error')!) listener()
  return heard
}

it('retries a refused device socket early only while looking for peers', async () => {
  engine.peers = 1
  const waiting = refuseDevice()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(waiting).not.toHaveBeenCalled()
  engine.peers = 0
  await vi.advanceTimersByTimeAsync(500)
  expect(waiting).toHaveBeenCalledOnce()

  const next = refuseDevice()
  await vi.advanceTimersByTimeAsync(4_999)
  expect(next).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(501)
  expect(next).toHaveBeenCalledOnce()

  engine.paused = true
  const paused = refuseDevice()
  await vi.advanceTimersByTimeAsync(59_999)
  expect(paused).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(paused).toHaveBeenCalledOnce()
  expect(waiting).toHaveBeenCalledOnce()
  expect(next).toHaveBeenCalledOnce()
  engine.paused = false
})

it('also checks for a device while reading a magnet before adding it', async () => {
  engine.paused = true
  const waiting = refuseDevice()
  await vi.advanceTimersByTimeAsync(6_000)
  expect(waiting).not.toHaveBeenCalled()
  rig.send({ type: 'read-magnet', id: 91, magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}` })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(waiting).toHaveBeenCalledOnce()
  expect(lastState().torrents).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(130_000)
  expect(rig.of('answer')).toContainEqual(expect.objectContaining({ id: 91, error: expect.any(String) }))
  const idle = refuseDevice()
  await vi.advanceTimersByTimeAsync(6_000)
  expect(idle).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(54_000)
  expect(idle).toHaveBeenCalledOnce()
  engine.paused = false
})

it('says it runs on the person\'s own connection once FKN Desktop gave it a socket, and then calls a download with nobody stalled', async () => {
  engine.peers = 0
  rig.send({ type: 'inspect', handle: lastState().torrents[0]!.handle })
  ;(engine.created[0] as Given).dgram.createSocket('udp4').bind(0)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().transport).toBe('direct')

  for (const listener of engine.udp.get('listening')!) listener()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(lastState().transport).toBe('device')
  // libtorrent's own trackers are asked now, so their rows say what they said
  expect(lastState().detail!.trackers).toEqual(engine.own)
  await vi.advanceTimersByTimeAsync(140_000)
  expect(lastState().torrents[0]!.recovery).toMatchObject({ reason: 'stalled' })
})
