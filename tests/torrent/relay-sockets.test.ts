// What an engine worker holds at the relay, and that all of it is closed before the worker is ended: the relay
// keeps a socket until it is closed, takes peers on it and counts what arrives.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ownSockets, relaySockets } from '../../src/torrent/relay-sockets'

type Listener = (...args: unknown[]) => void

/** FKN's net and dgram as the relay behaves: a bind is answered a moment later, a close is confirmed a moment later. */
const relay = ({ refuse = false, answers = true, binds = true } = {}) => {
  const held = new Set<string>()
  const sent: string[] = []
  const mood = { refuse }
  const later = (answer: () => void) => { if (answers) setTimeout(answer, 1) }
  const emitter = () => {
    const listeners = new Map<string, Listener[]>()
    const on = (event: string, listener: Listener) => { listeners.set(event, [...(listeners.get(event) ?? []), listener]) }
    return { on, once: on, emit: (event: string, ...args: unknown[]) => { for (const listener of listeners.get(event) ?? []) listener(...args) } }
  }
  let made = 0
  const bindable = (kind: string) => {
    const name = `${kind} ${++made}`
    const socket = {
      ...emitter(),
      name,
      /** A bind the test answers itself, for one still on its way when the worker is asked to close. */
      granted: () => { held.add(name); socket.emit('listening') },
      bind: () => { if (binds) later(() => mood.refuse ? socket.emit('error', new Error('refused')) : socket.granted()) },
      listen: () => socket.bind(),
      send: () => { sent.push(name) },
      close: () => later(() => { held.delete(name); socket.emit('close') }),
    }
    return socket
  }
  const connection = (kind = 'connection') => {
    const name = `${kind} ${++made}`
    held.add(name)
    const socket = { ...emitter(), name, destroy: () => later(() => { held.delete(name); socket.emit('close') }) }
    return socket
  }
  return {
    held,
    sent,
    mood,
    connection,
    net: { connect: () => connection(), createServer: () => bindable('listener') },
    dgram: { createSocket: () => bindable('udp') },
    lookup: async () => ({ address: '198.51.100.7', family: 4 }),
  }
}

afterEach(() => { vi.useRealTimers() })

it('closes the listener, the connections it took, the UDP sockets and the dialled connections, and waits for the relay', async () => {
  const fkn = relay()
  const sockets = relaySockets(fkn)
  sockets.dgram.createSocket({ type: 'udp4' }).bind(0)
  sockets.dgram.createSocket('udp4').bind(0)
  const server = sockets.net.createServer()
  server.listen(0)
  sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  server.emit('connection', fkn.connection('accepted'))
  // THE CONTROL: all five are the relay's until somebody closes them
  expect([...fkn.held].sort()).toEqual(['accepted 5', 'connection 4', 'listener 3', 'udp 1', 'udp 2'])

  // read at the moment it resolves: the worker is ended then, and the relay keeps whatever is left
  expect(await sockets.close().then(() => [...fkn.held])).toEqual([])
})

it('cancels a pending TCP listen immediately and waits for the close event', async () => {
  vi.useFakeTimers()
  const sockets = relaySockets(relay({ binds: false }))
  const server = sockets.net.createServer()
  const close = vi.spyOn(server, 'close')
  server.listen(41000)
  const ended = vi.fn()
  void sockets.close().then(ended)
  expect(close).toHaveBeenCalledOnce()
  expect(ended).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(ended).toHaveBeenCalledOnce()
})

it('closes a socket whose bind was still on its way, as soon as the relay answers it', async () => {
  const fkn = relay({ binds: false })
  const sockets = relaySockets(fkn)
  const late = sockets.dgram.createSocket('udp4')
  late.bind(0)
  let closed = false
  const closing = sockets.close().then(() => { closed = true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(closed, 'the worker would be ended with a bind on its way').toBe(false)
  late.granted()
  expect([...fkn.held]).toEqual(['udp 1'])
  await closing
  expect([...fkn.held]).toEqual([])
})

// the engine makes a UDP socket it never binds, which says nothing at all: found on the rig, where every change
// of the VPN took the whole second
it('does not wait for a socket nobody bound, a bind the relay refused, nor a socket that closed by itself', async () => {
  const fkn = relay({ refuse: true })
  const sockets = relaySockets(fkn)
  sockets.dgram.createSocket('udp4')
  sockets.net.createServer()
  sockets.dgram.createSocket('udp4').bind(0)
  sockets.net.createServer().listen(0)
  const gone = sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  gone.destroy()
  await new Promise((resolve) => setTimeout(resolve, 10))
  vi.useFakeTimers()
  let closed = false
  void sockets.close().then(() => { closed = true })
  await vi.advanceTimersByTimeAsync(0)
  expect(closed, 'waited on a socket the relay does not hold').toBe(true)
})

it('gives a relay that never answers one second, then lets the worker be ended', async () => {
  vi.useFakeTimers()
  const fkn = relay({ answers: false })
  const sockets = relaySockets(fkn)
  sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  let closed = false
  void sockets.close().then(() => { closed = true })
  await vi.advanceTimersByTimeAsync(999)
  expect(closed).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(closed).toBe(true)
})

// an engine opens a socket again when one closes under it, 250 ms later at the soonest
it('hands out nothing of the relay once it was closed, and what it hands out fails as a host with no network does', async () => {
  const fkn = relay()
  const sockets = relaySockets(fkn)
  await sockets.close()
  const udp = sockets.dgram.createSocket({ type: 'udp4' })
  udp.bind(0)
  sockets.net.createServer().listen(0)
  const refused = new Promise<{ code?: string }>((resolve) => sockets.net.connect({ host: '198.51.100.20', port: 6881 }).on('error', resolve))
  expect((await refused).code).toBe('ECONNREFUSED')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect([...fkn.held]).toEqual([])
})

describe('over the person\'s own connection', () => {
  const PEER = { host: '198.51.100.20', port: 6881 }
  const refusal = (sockets: ReturnType<typeof ownSockets>) => new Promise<{ code?: string }>((resolve) => { sockets.net.connect(PEER).on('error', resolve) })

  it('is open while its UDP socket is, dials over it, and lets go of all of it', async () => {
    const fkn = relay()
    const sockets = ownSockets(fkn)
    const lost = vi.fn()
    const udp = sockets.dgram.createSocket('udp4')
    udp.on('error', lost)
    expect(sockets.open()).toBe(false)
    udp.bind(0)
    udp.send(new Uint8Array(4))
    await expect.poll(() => sockets.open()).toBe(true)
    expect(fkn.sent, 'sent before the socket was up').toEqual([])
    udp.send(new Uint8Array(4))
    expect(fkn.sent).toEqual(['udp 1'])
    sockets.net.connect(PEER)
    expect(await sockets.lookup('tracker.example')).toMatchObject({ address: '198.51.100.7' })
    expect([...fkn.held].sort()).toEqual(['connection 2', 'udp 1'])
    await sockets.close()
    expect([...fkn.held]).toEqual([])
    expect(sockets.open()).toBe(false)
    expect(lost).not.toHaveBeenCalled()
  })

  it('asks nothing more where it is refused, and has the engine ask again a minute later', async () => {
    vi.useFakeTimers()
    const fkn = relay({ refuse: true })
    const connect = vi.spyOn(fkn.net, 'connect')
    const sockets = ownSockets(fkn)
    const refused = vi.fn()
    const udp = sockets.dgram.createSocket('udp4')
    udp.on('error', refused)
    udp.bind(0)
    await vi.advanceTimersByTimeAsync(10)
    expect(sockets.open()).toBe(false)
    const dialled = refusal(sockets)
    await vi.advanceTimersByTimeAsync(10)
    expect((await dialled).code).toBe('ECONNREFUSED')
    expect(await sockets.lookup('tracker.example')).toBeUndefined()
    udp.send(new Uint8Array(4))
    expect(fkn.sent).toEqual([])
    expect(connect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(59_900)
    expect(refused, 'the engine would ask again and again').not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    expect(refused).toHaveBeenCalledTimes(1)

    // the person took their own connection back in FKN Desktop meanwhile
    fkn.mood.refuse = false
    sockets.dgram.createSocket('udp4').bind(0)
    await vi.advanceTimersByTimeAsync(10)
    expect(sockets.open()).toBe(true)
    sockets.net.connect(PEER)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('drops a pending retry when the engine closes, even if a bind is still in flight', async () => {
    vi.useFakeTimers()
    const fkn = relay({ refuse: true })
    const sockets = ownSockets(fkn)
    const refused = vi.fn()
    const bind = () => {
      const socket = sockets.dgram.createSocket('udp4')
      socket.on('error', refused)
      socket.bind(0)
    }
    bind()
    await vi.advanceTimersByTimeAsync(10)
    bind()
    const closed = sockets.close()
    await vi.advanceTimersByTimeAsync(5_100)
    await closed
    sockets.retryWhileSearching(Date.now())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refused).not.toHaveBeenCalled()
    expect(fkn.held.size).toBe(0)
  })

  it('tells the engine at once of a socket it had and lost', async () => {
    const fkn = relay()
    const made = vi.spyOn(fkn.dgram, 'createSocket')
    const sockets = ownSockets(fkn)
    const lost = vi.fn()
    const udp = sockets.dgram.createSocket('udp4')
    udp.on('error', lost)
    udp.bind(0)
    await expect.poll(() => sockets.open()).toBe(true)
    const theirs = made.mock.results[0]!.value as { emit: (event: string, ...args: unknown[]) => void }
    theirs.emit('error', new Error('the network went'))
    expect(lost).toHaveBeenCalledTimes(1)
    theirs.emit('close')
    expect(sockets.open()).toBe(false)
  })
})
