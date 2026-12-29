import { EventEmitter } from 'node:events'
import { createSession, offlineHost } from 'libtorrent-wasm'
import { expect, it, vi } from 'vitest'

import { ownSockets } from '../../src/torrent/relay-sockets'

it('looks up the first DHT nodes and asks for an existing magnet when the device connects', async () => {
  const hash = 'ab'.repeat(20)
  const wanted = Buffer.concat([Buffer.from('9:info_hash20:'), Buffer.from(hash, 'hex')])
  const failed = new Set<string>()
  const resolved = new Set<string>()
  const routes: unknown[] = []
  let available = false
  let refuse: (() => void) | undefined
  let asked = false
  const sockets = ownSockets({
    net: offlineHost().net,
    lookup: async (name: string, options: { relay: unknown }) => {
      routes.push(options.relay)
      if (!available) {
        failed.add(name)
        throw new Error('Device unavailable')
      }
      resolved.add(name)
      return { address: '198.51.100.1', family: 4 }
    },
    dgram: {
      createSocket: (options: { relay: unknown }) => {
        routes.push(options.relay)
        const socket = new EventEmitter()
        return Object.assign(socket, {
          bind: () => {
            if (available) queueMicrotask(() => socket.emit('listening'))
            else refuse = () => socket.emit('error', new Error('Device unavailable'))
          },
          address: () => ({ port: 40000, address: '203.0.113.7', family: 'IPv4' }),
          close: () => queueMicrotask(() => socket.emit('close')),
          send: (buffer: Uint8Array, offset: number, length: number) => {
            const packet = Buffer.from(buffer).subarray(offset, offset + length)
            if (packet.includes('9:get_peers') && packet.includes(wanted)) asked = true
          },
        })
      },
    },
  })
  const session = await createSession({
    net: sockets.net, dgram: sockets.dgram, dnsLookup: sockets.lookup, reserveListenPort: false,
  })
  try {
    for (let i = 0; i < 30; i++) session.tick()
    const handle = session.addMagnet('magnet:?xt=urn:btih:' + hash, '/dl')
    await vi.waitFor(() => {
      session.popAlerts()
      expect(session.infohash(handle)).toBe(hash)
      expect(refuse).toBeDefined()
      expect(failed.size).toBeGreaterThan(0)
    }, { timeout: 5_000 })
    refuse!()
    expect(asked).toBe(false)
    expect(sockets.open()).toBe(false)

    available = true
    sockets.retryWhileSearching(Date.now() + 5_000)
    await vi.waitFor(() => expect(sockets.open()).toBe(true), { timeout: 5_000 })
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 6_000 })
    expect([...resolved].some((name) => failed.has(name))).toBe(true)
    for (const route of routes) expect(route).toEqual({ id: 'device' })
  } finally {
    session.destroy()
    await sockets.close()
  }
}, 20_000)
