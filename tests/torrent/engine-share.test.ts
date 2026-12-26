// A torrent handle is a counter inside a libtorrent session, so without the generation guard
// a `remove` carrying a handle from a previous engine destroys another torrent's data.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TransportHost } from '../../src/torrent/engine-protocol'

import { CONTROL_CHANNEL, ENGINE_RESET, LEADER_SILENCE_MS, replyChannel } from '../../src/torrent/engine-protocol'
import { createChannelTransport, serveFollowers } from '../../src/torrent/engine-share'

// BroadcastChannel delivery is a task, not a microtask, so awaiting a promise is not enough.
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)) }

const makeHost = () => ({ message: vi.fn(), error: vi.fn() }) as TransportHost & {
  message: ReturnType<typeof vi.fn>
  error: ReturnType<typeof vi.fn>
}

const makeClient = (started = true) => {
  const sent: any[] = []
  const raws: Array<(msg: any) => void> = []
  return {
    sent,
    emit: (msg: any) => raws.forEach((cb) => cb(msg)),
    client: {
      sendRaw: (msg: any) => { sent.push(msg) },
      onRaw: (cb: (msg: any) => void) => { raws.push(cb); return () => {} },
      latestList: () => null,
      latestState: () => null,
      started: () => started,
      ended: () => null,
      read: vi.fn(async () => new Uint8Array([1, 2, 3])),
      ask: vi.fn(async (msg: any) => {
        if (msg.chunk === 9) throw new Error('that torrent is not being handed over')
        return new Uint8Array([4, 5])
      }),
    } as any,
  }
}

// every test shares the channel names, so each gets its own namespace via the constructor
const RealBroadcastChannel = globalThis.BroadcastChannel
let testIndex = 0
let opened: BroadcastChannel[] = []

beforeEach(() => {
  const prefix = `test${++testIndex}:`
  opened = []
  globalThis.BroadcastChannel = class extends RealBroadcastChannel {
    constructor(name: string) {
      super(prefix + name)
      opened.push(this)
    }
  }
})

afterEach(() => {
  globalThis.BroadcastChannel = RealBroadcastChannel
  // Node keeps the event loop alive for an open channel, so leaving one behind hangs the run.
  for (const channel of opened) { try { channel.close() } catch { } }
  opened = []
})

const track = <T>(channel: T): T => channel

describe('the leader server', () => {
  it('relays a command stamped with its own generation', async () => {
    const { client, sent } = makeClient()
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    let gen: string | undefined
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') gen = data.gen })
    const stop = serveFollowers(client)
    await settle()

    expect(gen, 'the server never announced a generation').toBeTruthy()
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'pause', handle: 7 } })
    await settle()

    expect(sent).toContainEqual({ type: 'pause', handle: 7 })
    stop()
  })

  it('drops a command carrying a handle from a previous engine', async () => {
    const { client, sent } = makeClient()
    const stop = serveFollowers(client)
    await settle()

    control_post({ to: 'leader', from: 'tab-b', gen: 'a-dead-generation', msg: { type: 'remove', handle: 7, deleteFiles: true } })
    await settle()

    expect(sent, 'a stale handle reached the new session').toEqual([])
    stop()
  })

  it('drops a departing tab\'s viewers when it says goodbye', async () => {
    const { client, sent } = makeClient()
    const stop = serveFollowers(client)
    await settle()

    control_post({ to: 'leader', from: 'tab-b', gen: null, msg: { type: 'bye' } })
    await settle()

    expect(sent).toContainEqual({ type: 'unwatch-owner', owner: 'tab-b' })
    stop()
  })

  // a chunk the player hands over can come from an engine in another tab, and only the asker wants it
  it('answers a follower\'s ask on that follower\'s own channel', async () => {
    const { client, sent } = makeClient()
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    let gen: string | undefined
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') gen = data.gen })
    const stop = serveFollowers(client)
    const replies = track(new BroadcastChannel(replyChannel('tab-b')))
    const heard: any[] = []
    replies.addEventListener('message', ({ data }) => heard.push(data.msg))
    await settle()

    control.postMessage({ to: 'leader', from: 'tab-b', gen: null, msg: { type: 'hello' } })
    await settle()
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'export-chunk', id: 5, infoHash: 'a', fileIndex: 0, chunk: 1 } })
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'export-chunk', id: 6, infoHash: 'a', fileIndex: 0, chunk: 9 } })
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'import-start', id: 7, infoHash: 'a', magnet: 'magnet:?xt=urn:btih:a' } })
    // the answer is how a follower tells this engine from one too old to start many at once
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'start-many', id: 8, infoHashes: ['a'] } })
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'save-progress', id: 9 } })
    await settle()

    expect(heard).toContainEqual({ type: 'answer', id: 5, value: new Uint8Array([4, 5]) })
    expect(heard).toContainEqual({ type: 'answer', id: 6, error: 'that torrent is not being handed over' })
    expect(heard).toContainEqual({ type: 'answer', id: 7, value: new Uint8Array([4, 5]) })
    expect(heard).toContainEqual({ type: 'answer', id: 8, value: new Uint8Array([4, 5]) })
    expect(heard).toContainEqual({ type: 'answer', id: 9, value: new Uint8Array([4, 5]) })
    expect(sent.filter((m) => ['export-chunk', 'import-start', 'start-many', 'save-progress'].includes(m.type)), 'an ask went out unanswered').toEqual([])
    stop()
  })

  // a follower says hello once, to the engine serving then: one started since, in this page or another, never hears it
  it('answers a follower that never said hello to this engine', async () => {
    const { client } = makeClient()
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    let gen: string | undefined
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') gen = data.gen })
    const stop = serveFollowers(client)
    const replies = track(new BroadcastChannel(replyChannel('tab-b')))
    const heard: any[] = []
    replies.addEventListener('message', ({ data }) => heard.push(data.msg))
    await settle()

    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'read', id: 3, handle: 1, fileIndex: 0, offset: 0, len: 3, prioritize: true, viewer: 'player', partial: true } })
    await settle()

    expect(heard).toContainEqual({ type: 'read-result', id: 3, data: new Uint8Array([1, 2, 3]) })
    // a follower's player takes a short answer as its own engine's would give it
    expect(client.read).toHaveBeenCalledWith(1, 0, 0, 3, true, 'player', expect.any(AbortSignal), true)
    stop()
  })

  it('aborts a follower read on cancel-read without forwarding the follower read id', async () => {
    const signals = new Map<number, AbortSignal>()
    const { client, sent } = makeClient()
    client.read = vi.fn((handle: number, _file: number, _offset: number, _len: number, _prio: boolean, _viewer: string, signal?: AbortSignal) => {
      if (signal) signals.set(handle, signal)
      return new Promise(() => {})
    })
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    let gen: string | undefined
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') gen = data.gen })
    const stop = serveFollowers(client)
    await settle()

    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'read', id: 31, handle: 1, fileIndex: 0, offset: 0, len: 3, prioritize: true, viewer: 'player' } })
    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'read', id: 32, handle: 2, fileIndex: 0, offset: 0, len: 3, prioritize: true, viewer: 'player' } })
    await settle()
    expect(signals.get(1)?.aborted).toBe(false)
    expect(signals.get(2)?.aborted).toBe(false)

    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'cancel-read', id: 31, handle: 1 } })
    await settle()

    expect(signals.get(1)?.aborted).toBe(true)
    expect(signals.get(2)?.aborted).toBe(false)
    expect(sent.filter((m) => m.type === 'cancel-read')).toEqual([])
    stop()
  })

  it('aborts in-flight follower reads when a departing follower says bye', async () => {
    const signals: AbortSignal[] = []
    const { client, sent } = makeClient()
    client.read = vi.fn((_h: number, _file: number, _offset: number, _len: number, _prio: boolean, _viewer: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal)
      return new Promise(() => {})
    })
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    let gen: string | undefined
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') gen = data.gen })
    const stop = serveFollowers(client)
    await settle()

    control.postMessage({ to: 'leader', from: 'tab-b', gen, msg: { type: 'read', id: 41, handle: 1, fileIndex: 0, offset: 0, len: 3, prioritize: true, viewer: 'player' } })
    await settle()
    expect(signals[0]?.aborted).toBe(false)

    control.postMessage({ to: 'leader', from: 'tab-b', gen: null, msg: { type: 'bye' } })
    await settle()

    expect(signals[0]?.aborted).toBe(true)
    expect(sent).toContainEqual({ type: 'unwatch-owner', owner: 'tab-b' })
    stop()
  })

  it('tells a follower that joins which transport the engine runs on, and how many nodes its DHT knows', async () => {
    const { client } = makeClient()
    Object.assign(client, { latestState: () => [], latestReachable: () => null, latestInboundNow: () => null, latestDhtNodes: () => 120, latestRateLimits: () => null, latestTransport: () => 'direct' })
    const stop = serveFollowers(client)
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    const replies = track(new BroadcastChannel(replyChannel('tab-b')))
    const heard: any[] = []
    replies.addEventListener('message', ({ data }) => heard.push(data.msg))
    await settle()

    control.postMessage({ to: 'leader', from: 'tab-b', gen: null, msg: { type: 'hello' } })
    await settle()

    expect(heard.find((m) => m.type === 'state')).toMatchObject({ type: 'state', transport: 'direct', dhtNodes: 120 })
    stop()
  })

  it('tells every tab the engine\'s answer to an add, so the tab whose plugin asked can settle it', async () => {
    const { client, emit } = makeClient()
    const stop = serveFollowers(client)
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    const heard: any[] = []
    control.addEventListener('message', ({ data }) => { if (data.to === 'all') heard.push(data.msg) })
    await settle()

    emit({ type: 'added', addId: 'plugin-1', handle: 4, magnet: 'magnet:?xt=urn:btih:abc' })
    emit({ type: 'add-failed', addId: 'plugin-2', message: 'That is not a valid magnet link' })
    await settle()

    expect(heard.filter((m) => m.addId)).toEqual([
      { type: 'added', addId: 'plugin-1', handle: 4, magnet: 'magnet:?xt=urn:btih:abc' },
      { type: 'add-failed', addId: 'plugin-2', message: 'That is not a valid magnet link' },
    ])
    stop()
  })

  it('stays silent to a new follower until its own engine has a session', async () => {
    const { client } = makeClient(false)
    const stop = serveFollowers(client)
    const control = track(new BroadcastChannel(CONTROL_CHANNEL))
    const heard: any[] = []
    control.addEventListener('message', ({ data }) => { if (data?.to === 'all') heard.push(data.msg) })
    await settle()
    heard.length = 0

    control.postMessage({ to: 'leader', from: 'tab-b', gen: null, msg: { type: 'hello' } })
    await settle()

    expect(heard.filter((m) => m?.type === 'ready')).toEqual([])
    stop()
  })

  it.each([
    { type: 'storage-unavailable' },
    { type: 'fatal', message: 'out of memory' },
  ])('tells a new follower how its engine ended, started before or not: $type', async (ended) => {
    for (const started of [false, true]) {
      const { client } = makeClient(started)
      client.ended = () => ended
      const stop = serveFollowers(client)
      const host = makeHost()
      const transport = createChannelTransport(host, `late-${started}`)
      await settle()
      expect(host.message.mock.calls.map(([msg]) => msg)).toEqual([ended])
      transport.destroy()
      stop()
    }
  })
})

// a BroadcastChannel never receives its own posts, so post from a throwaway one
const control_post = (data: any) => {
  const channel = new BroadcastChannel(CONTROL_CHANNEL)
  channel.postMessage(data)
  setTimeout(() => channel.close(), 50)
}

describe('the follower transport', () => {
  it('holds commands until a leader announces itself, then sends them', async () => {
    const host = makeHost()
    const transport = createChannelTransport(host, 'test-doc')
    const leader = track(new BroadcastChannel(CONTROL_CHANNEL))
    const fromFollower: any[] = []
    leader.addEventListener('message', ({ data }) => { if (data?.to === 'leader') fromFollower.push(data.msg) })

    transport.post({ type: 'pause', handle: 1 }, [])
    await settle()
    expect(fromFollower.filter((m) => m.type === 'pause'), 'sent into a gap where no leader was listening').toEqual([])

    leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'ready' } })
    await settle()
    expect(fromFollower.filter((m) => m.type === 'pause')).toHaveLength(1)

    transport.destroy()
  })

  it('recovers from a quiet spell on an ordinary broadcast, not just on ready', async () => {
    vi.useFakeTimers()
    try {
      const host = makeHost()
      const transport = createChannelTransport(host, 'test-doc')
      const leader = track(new BroadcastChannel(CONTROL_CHANNEL))
      const fromFollower: any[] = []
      leader.addEventListener('message', ({ data }) => { if (data?.to === 'leader') fromFollower.push(data.msg) })

      leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'ready' } })
      await vi.advanceTimersByTimeAsync(50)

      await vi.advanceTimersByTimeAsync(LEADER_SILENCE_MS + 1_000)
      leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'state', torrents: [] } })
      await vi.advanceTimersByTimeAsync(50)

      transport.post({ type: 'pause', handle: 1 }, [])
      await vi.advanceTimersByTimeAsync(50)

      expect(fromFollower.filter((m) => m.type === 'pause'), 'the follower never started talking again').toHaveLength(1)
      transport.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the client to drop everything when the generation changes', async () => {
    const host = makeHost()
    const transport = createChannelTransport(host, 'test-doc')
    const leader = track(new BroadcastChannel(CONTROL_CHANNEL))

    leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'ready' } })
    await settle()
    expect(host.message.mock.calls.flat().filter((m: any) => m?.type === ENGINE_RESET)).toEqual([])

    leader.postMessage({ to: 'all', gen: 'g2', msg: { type: 'ready' } })
    await settle()
    expect(host.message.mock.calls.flat().filter((m: any) => m?.type === ENGINE_RESET)).toHaveLength(1)

    transport.destroy()
  })

  it('stamps its generation on what it sends, so the leader can judge it', async () => {
    const host = makeHost()
    const transport = createChannelTransport(host, 'test-doc')
    const leader = track(new BroadcastChannel(CONTROL_CHANNEL))
    const envelopes: any[] = []
    leader.addEventListener('message', ({ data }) => { if (data?.to === 'leader') envelopes.push(data) })

    leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'ready' } })
    await settle()
    transport.post({ type: 'pause', handle: 1 }, [])
    await settle()

    expect(envelopes.find((e) => e.msg.type === 'pause')?.gen).toBe('g1')
    transport.destroy()
  })
})

// A command issued before any leader has spoken is HELD, and the transport is then replaced the moment
// this document wins the election. Dropping the backlog there loses the page's own request in silence:
// /watch calls addMagnet on mount, inside exactly that window, and the engine then never hears about
// the torrent while the player waits on metadata forever.
describe('a queued command survives the swap to leadership', () => {
  it('hands its undelivered commands to whatever replaces it', async () => {
    const host = makeHost()
    const transport = createChannelTransport(host, 'test-doc')

    // no leader has spoken, so these are held rather than sent
    transport.post({ type: 'add-magnet', magnet: 'magnet:?xt=urn:btih:abc' }, [])
    transport.post({ type: 'watch', viewer: 'v1' }, [])

    const carried = transport.pending!()
    expect(carried.map((m) => m.type)).toEqual(['add-magnet', 'watch'])

    // taken exactly once: replaying a command twice would add the torrent twice
    expect(transport.pending!()).toEqual([])
    transport.destroy()
  })

  it('does not hand over a command it already delivered', async () => {
    const host = makeHost()
    const leader = new BroadcastChannel(CONTROL_CHANNEL)
    const transport = createChannelTransport(host, 'test-doc')

    // any post-session broadcast proves a leader is up, which flushes and un-queues
    leader.postMessage({ to: 'all', gen: 'g1', msg: { type: 'ready' } })
    await settle()
    transport.post({ type: 'pause', handle: 1 }, [])
    await settle()

    expect(transport.pending!()).toEqual([])
    transport.destroy()
    leader.close()
  })
})
