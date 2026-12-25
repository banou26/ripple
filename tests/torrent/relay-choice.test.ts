// With the VPN on, nothing of the engine may leave without naming FKN's servers: FKN Desktop sends a call that names
// none out over the person's own connection.
import { expect, it, vi } from 'vitest'

import { ownSockets, relaySockets } from '../../src/torrent/relay-sockets'

const host = () => {
  const socket = () => ({ on: vi.fn(), bind: vi.fn(), listen: vi.fn(), destroy: vi.fn(), close: vi.fn() })
  return { net: { connect: vi.fn(socket), createServer: vi.fn(socket) }, dgram: { createSocket: vi.fn(socket) }, lookup: vi.fn(async () => undefined) }
}

it('every connection, listener, UDP socket and name asks for one of FKN\'s servers', async () => {
  const fkn = host()
  const { net, dgram, lookup } = fkn
  const sockets = relaySockets(fkn)
  sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  sockets.net.createServer()
  sockets.dgram.createSocket({ type: 'udp4' })
  sockets.dgram.createSocket('udp4')
  await sockets.lookup('tracker.example', { family: 4 })
  expect(net.connect).toHaveBeenCalledWith({ host: '198.51.100.20', port: 6881, relay: {} })
  expect(net.createServer).toHaveBeenCalledWith({ relay: {} })
  expect(dgram.createSocket.mock.calls).toEqual([[{ type: 'udp4', relay: {} }], [{ type: 'udp4', relay: {} }]])
  expect(lookup).toHaveBeenCalledWith('tracker.example', { family: 4, relay: {} })
})

it('with the VPN off, every one asks for the person\'s own connection and never for a server, and nothing listens', async () => {
  const fkn = host()
  const sockets = ownSockets(fkn)
  const device = { relay: { id: 'device' } }
  sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  sockets.net.createServer()
  sockets.dgram.createSocket({ type: 'udp4' })
  sockets.dgram.createSocket('udp4')
  await sockets.lookup('tracker.example', { family: 4 })
  expect(fkn.net.connect).toHaveBeenCalledWith({ host: '198.51.100.20', port: 6881, ...device })
  expect(fkn.dgram.createSocket.mock.calls).toEqual([[{ type: 'udp4', ...device }], [{ type: 'udp4', ...device }]])
  expect(fkn.lookup).toHaveBeenCalledWith('tracker.example', { family: 4, ...device })
  expect(fkn.net.createServer).not.toHaveBeenCalled()
})
