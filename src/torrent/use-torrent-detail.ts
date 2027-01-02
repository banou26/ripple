import type { PeerInfo, TrackerInfo, WebSeedInfo } from './worker'

import { useEffect, useState } from 'react'

import { getTorrentClient } from './client'

export interface TorrentDetailView {
  peers: PeerInfo[]
  trackers: TrackerInfo[]
  webSeeds: WebSeedInfo[]
  canEditWebSeeds: boolean
  /** Bytes it takes in browser storage, absent until measured and for a torrent in a folder. */
  storageBytes?: number
  /** How many connected peers have each piece, absent while the engine keeps no count. */
  availability?: Uint16Array
  /** False until the engine has answered for this handle. */
  loaded: boolean
}

const EMPTY: TorrentDetailView = { peers: [], trackers: [], webSeeds: [], canEditWebSeeds: false, loaded: false }

/** Peers and trackers of one torrent, or of none with null. The engine reports these for one torrent at a time. */
export const useTorrentDetail = (handle: number | null): TorrentDetailView => {
  const client = getTorrentClient()
  const [view, setView] = useState<TorrentDetailView & { handle?: number }>(EMPTY)

  useEffect(() => {
    if (handle == null) {
      setView(EMPTY)
      client.inspect(null)
      return
    }
    setView(EMPTY)
    client.inspect(handle)
    const off = client.onDetail((detail) => {
      if (detail?.handle !== handle) {
        // another tab's panel has the engine's one subject, or a new engine has none yet: the tab in view takes it
        if (document.visibilityState === 'visible') client.inspect(handle)
        return
      }
      setView({
        handle,
        peers: detail.peers,
        trackers: detail.trackers,
        webSeeds: detail.webSeeds ?? [],
        canEditWebSeeds: detail.canEditWebSeeds === true,
        storageBytes: detail.storageBytes,
        availability: detail.availability,
        loaded: true,
      })
    })
    return () => {
      off()
      client.inspect(null)
    }
  }, [client, handle])

  // the reset above lands a render late, and that render must not show the last torrent's answer
  return view.handle === handle ? view : EMPTY
}
