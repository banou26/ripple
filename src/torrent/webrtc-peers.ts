import type { TrackerInfo } from 'libtorrent-wasm'
import type { SwarmSession, WebtorrentPeers } from 'libtorrent-wasm/webtorrent'

import type { Socket } from '@fkn/lib/dgram'
import type { RelaySockets } from './relay-sockets'

import { isIPv4 } from '@fkn/lib/net'
import { WebSocket as RelayWebSocket } from '@fkn/lib/websocket'
import { createWebRTC } from 'libtorrent-wasm/webrtc'
import { pageLinks, rtcLinks, webtorrentPeers } from 'libtorrent-wasm/webtorrent'
// its own file, fetched: inlined, it would put 4 MB more in the chunks the service worker keeps
import wasmUrl from 'libtorrent-wasm/webrtc.wasm?url&no-inline'

import { RIG_TRACKER, TRACKERS } from './vpn-config'

/**
 * `refresh` goes after the pump of each state pass, so the swarm acts on what it left. `trackers` is the WebSocket
 * trackers, which the engine's own tracker rows never list. `close` is for a worker about to end: it tells every tracker
 * `stopped`, and nothing is made again.
 */
export type WebrtcPeers = { refresh: () => void, trackers: (handle: number) => TrackerInfo[], close: () => void }

const trackerRows = (peers: WebtorrentPeers | null, handle: number): TrackerInfo[] =>
  (peers?.snapshot().torrents.find((torrent) => torrent.handle === handle)?.trackers ?? []).map((tracker) => ({
    url: tracker.url,
    message: tracker.failure ?? '',
    tier: 0,
    // -1 for a tracker that has not answered yet, which is not zero failures
    fails: tracker.failure ? 1 : tracker.answeredAt === null ? -1 : 0,
    updating: false,
    verified: tracker.answeredAt !== null,
    nextAnnounceIn: -1,
    seeders: tracker.seeders ?? -1,
    leechers: tracker.leechers ?? -1,
    downloaded: -1,
  }))

/**
 * WebRTC peers for a session with no relay. The page that owns the worker makes the connections, since a worker has no
 * RTCPeerConnection, and passes the STUN host. The trackers are opened from here.
 */
export const directPeers = (session: SwarmSession, post: (message: unknown, transfer: Transferable[]) => void): WebrtcPeers => {
  const { port1, port2 } = new MessageChannel()
  post({ type: 'peer-links', port: port2 }, [port2])
  const peers = webtorrentPeers(session, { links: pageLinks(port1), WebSocket, trackers: TRACKERS })
  return { refresh: () => peers.refresh(), trackers: (handle) => trackerRows(peers, handle), close: () => peers.close() }
}

const RETRY_MIN_MS = 500
// a relay that is away refuses the bind, and is asked again as often as the engine asks for its own sockets
const BIND_RETRY_MAX_MS = 2_000
// anything else that failed (the address, the stack's own file) is not back within moments
const RETRY_MAX_MS = 30_000
const ADDRESS_TIMEOUT_MS = 10_000

/**
 * WebRTC peers through the relay: the engine's own stack over one more UDP socket, with no STUN host, since the relay's
 * address is the one candidate. The stack ends with its socket, so each time the relay goes away it is made again, with
 * the address read again: after a failover it is another relay's.
 */
export const relayPeers = (session: SwarmSession, { net, dgram }: Pick<RelaySockets, 'net' | 'dgram'>): WebrtcPeers => {
  let peers: WebtorrentPeers | null = null
  let wasm: WebAssembly.Module | undefined
  let closed = false

  const bound = () => new Promise<Socket>((resolve, reject) => {
    const socket: Socket = dgram.createSocket('udp4')
    socket.once('listening', () => resolve(socket))
    // kept for the socket's life: an error nobody listens for is thrown
    socket.on('error', reject)
    socket.bind(0)
  })

  const addressSeenFrom = (tracker: string) => new Promise<string>((resolve, reject) => {
    const { hostname, port, protocol } = new URL(tracker)
    const socket = net.connect({ host: hostname, port: Number(port) || (protocol === 'wss:' ? 443 : 80) })
    const end = (address?: string) => {
      clearTimeout(timer)
      socket.destroy()
      if (address && isIPv4(address)) resolve(address)
      else reject(new Error('the relay did not say its address'))
    }
    const timer = setTimeout(end, ADDRESS_TIMEOUT_MS)
    socket.once('connect', () => end(socket.localAddress))
    socket.on('error', () => end())
    socket.once('close', () => end())
  })

  // The relay's public IPv4 address, read off a TCP connection to a tracker's host, with nothing sent. Nothing FKN answers
  // names it: a bound socket reports the wildcard, and FKN looks up no name of its own for an app.
  const relayAddress = async () => {
    for (const tracker of TRACKERS) {
      const address = await addressSeenFrom(tracker).catch(() => null)
      if (address) return address
    }
    throw new Error('the relay did not say its address')
  }

  const run = async () => {
    let wait = RETRY_MIN_MS
    while (!closed) {
      // the stack's file first: if it cannot start, nothing is bound and no tracker's host hears from the relay
      wasm ??= await fetch(wasmUrl).then((file) => file.arrayBuffer()).then((bytes) => WebAssembly.compile(bytes)).catch(() => undefined)
      const socket = wasm && await bound().catch(() => null)
      if (socket) {
        let open = true
        // an error after the bind ends the stack as a close does, and may come with no close
        const ended = new Promise<void>((resolve) => {
          const end = () => { open = false; resolve() }
          socket.once('close', end)
          socket.once('error', end)
        })
        try {
          const address = await relayAddress()
          if (open && !closed) {
            const webrtc = await createWebRTC({ socket, address, port: socket.address().port, wasm, allowPrivateCandidates: !!RIG_TRACKER })
            peers = webtorrentPeers(session, {
              links: rtcLinks({ RTCPeerConnection: webrtc.RTCPeerConnection }),
              WebSocket: RelayWebSocket,
              trackers: TRACKERS,
              relay: true,
            })
            wait = RETRY_MIN_MS
            await ended
            peers?.close()
            peers = null
            webrtc.close()
          }
        } catch { /* asked for again below */ }
        try { socket.close() } catch { /* it closed by itself */ }
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
      wait = Math.min(wait * 2, wasm && !socket ? BIND_RETRY_MAX_MS : RETRY_MAX_MS)
    }
  }
  void run()
  return {
    refresh: () => peers?.refresh(),
    trackers: (handle) => trackerRows(peers, handle),
    close: () => {
      closed = true
      peers?.close()
      peers = null
    },
  }
}
