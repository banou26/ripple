import type { PeerInfo } from 'libtorrent-wasm'

import { PEER_FLAG, PEER_SOURCE } from 'libtorrent-wasm'

// Counted from the peer lists, since the engine has no live count per direction: `Reachability.inbound` and
// `inboundByTransport` count every connection ever accepted.

/** The peer list tags a peer `incoming` by the same two tests, so the strip and the list agree. */
export const isInbound = (peer: PeerInfo): boolean =>
  !(peer.flags & PEER_FLAG.localConnection) || !!(peer.source & PEER_SOURCE.incoming)

/** In the case the keys of `Reachability.inboundByTransport` use. */
export const peerTransport = (peer: PeerInfo): PeerInfo['transport'] => peer.transport

export type InboundNow = {
  total: number
  /** By `peerTransport`. A transport with no connections is absent, not 0. */
  byTransport: Record<string, number>
}

export const NO_INBOUND: InboundNow = { total: 0, byTransport: {} }

/** Connections, not distinct peers: one address on three torrents counts three times. */
export const countInbound = (lists: Iterable<readonly PeerInfo[]>): InboundNow => {
  const byTransport: Record<string, number> = {}
  let total = 0
  for (const list of lists) {
    for (const peer of list) {
      if (!isInbound(peer)) continue
      // not a web or http seed, which are only ever dialled
      if (peer.connectionType !== 0) continue
      total += 1
      const transport = peerTransport(peer)
      byTransport[transport] = (byTransport[transport] ?? 0) + 1
    }
  }
  return { total, byTransport }
}

/** `3 tcp · 1 utp`, or empty with none. */
export const inboundLabel = ({ byTransport }: InboundNow): string =>
  Object.entries(byTransport)
    // a fixed order, so the cell does not reorder itself as counts change
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([transport, n]) => `${n} ${transport}`)
    .join(' · ')
