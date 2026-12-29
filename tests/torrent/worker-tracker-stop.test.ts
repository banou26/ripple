import type { Session } from 'libtorrent-wasm'

import { expect, it, vi } from 'vitest'

import { DOWNLOADING, fakeSession, installWorkerGlobals } from '../utils/worker-rig'

it('stays off the tracker between a stop and the next engine report, then rejoins on Start', async () => {
  const rig = installWorkerGlobals({ name: 'direct', estimate: async () => ({}) })
  const { setSession, track, untrack } = await import('../../src/torrent/worker-state')
  const { clearStopReason, setStopReason } = await import('../../src/torrent/worker-control')
  const peers = await import('../../src/torrent/worker-peers')
  const hash = 'a'.repeat(40)
  const status = Object.freeze({ ...DOWNLOADING, state: 5, hasMetadata: true, totalWanted: 1, totalWantedDone: 1 })
  let hangUps = 0
  setSession(fakeSession({
    torrents: () => [1],
    infohash: () => hash,
    isPrivate: () => true,
    webSocketTrackers: () => ['wss://tracker.example/'],
    status: () => status,
    hangUps: () => hangUps,
  }) as unknown as Session)
  track(1, `magnet:?xt=urn:btih:${hash}`, hash, '/dl')

  const events: string[] = []
  vi.stubGlobal('WebSocket', class {
    readyState = 1
    constructor () { events.push('connect') }
    send (message: string) { events.push(JSON.parse(message).event) }
    close () { events.push('close') }
  })
  vi.useFakeTimers()
  try {
    peers.findWebrtcPeers()
    expect(events).toEqual(['connect', 'started'])
    for (const reason of ['seed-policy', 'user', 'mobile-data', 'cache-idle'] as const) {
      events.length = 0
      setStopReason(1, reason)
      // pauseTorrent advances the counter immediately. The last status still says the torrent is running.
      hangUps++
      peers.webrtc?.refresh()
      await vi.advanceTimersByTimeAsync(1_000)
      peers.webrtc?.refresh()
      expect(events, reason).toEqual(['stopped', 'close'])
      clearStopReason(1)
      peers.webrtc?.refresh()
      expect(events).toEqual(['stopped', 'close', 'connect', 'started'])
    }
  } finally {
    peers.webrtc?.close()
    for (const { port } of rig.of('peer-links')) (port as MessagePort).close()
    untrack(1)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
