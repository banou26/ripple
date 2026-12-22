// With the VPN on, nothing of the engine may leave without naming FKN's servers: FKN Desktop sends a call that names
// none out over the person's own connection.
import { expect, it, vi } from 'vitest'

import { relaySockets } from '../../src/torrent/relay-sockets'

it('every connection, listener and UDP socket asks for one of FKN\'s servers', () => {
  const socket = () => ({ on: vi.fn(), bind: vi.fn(), listen: vi.fn(), destroy: vi.fn(), close: vi.fn() })
  const net = { connect: vi.fn(socket), createServer: vi.fn(socket) }
  const dgram = { createSocket: vi.fn(socket) }
  const sockets = relaySockets({ net, dgram })
  sockets.net.connect({ host: '198.51.100.20', port: 6881 })
  sockets.net.createServer()
  sockets.dgram.createSocket({ type: 'udp4' })
  sockets.dgram.createSocket('udp4')
  expect(net.connect).toHaveBeenCalledWith({ host: '198.51.100.20', port: 6881, relay: {} })
  expect(net.createServer).toHaveBeenCalledWith({ relay: {} })
  expect(dgram.createSocket.mock.calls).toEqual([[{ type: 'udp4', relay: {} }], [{ type: 'udp4', relay: {} }]])
})
