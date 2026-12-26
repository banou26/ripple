import type { TorrentSnapshot } from '../torrent/client'
import type { TorrentState } from '../torrent/types'

import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'

import { onStandby } from '../torrent/background'
import { runningTorrentClient } from '../torrent/client'
import { magnetInfoHash } from '../torrent/magnet'
import { snapshotState } from '../torrent/use-torrents'
import { askBeforeLeaving } from '../utils/ask-before-leaving'
import { isFramed } from '../utils/framed'

const TO_DOWNLOAD = new Set<TorrentState>(['downloading', 'retrying', 'queued', 'waiting'])

/**
 * Has the browser ask before the tab closes while a torrent the person added still has to download, unless the engine runs
 * on in another tab. The listener is there only while that holds: one alone keeps a page out of some browsers'
 * back-forward cache. Never in a frame, whose closing is the page's around it.
 */
export const useLeavePrompt = () => {
  const { key } = useLocation()
  const [ask, setAsk] = useState(false)
  useEffect(() => {
    // a page makes the client as it renders, so it is looked for again after each navigation
    const client = runningTorrentClient()
    if (!client || isFramed()) return
    let rows: TorrentSnapshot[] = []
    let temporary = new Set<string>()
    let owned = false
    let standby = false
    const look = () => setAsk(owned && !standby && rows.some((s) => TO_DOWNLOAD.has(snapshotState(s)) && !temporary.has(magnetInfoHash(s.magnet) ?? '')))
    const offs = [
      onStandby((ready) => { standby = ready; look() }),
      client.onState((snapshots) => { rows = snapshots; look() }),
      client.onList((list) => { temporary = new Set(list.filter((e) => e.ephemeral).map((e) => e.infoHash)); look() }),
      client.onOwnership((runs) => { owned = runs; look() }),
      // after the latched state, which a stopped engine leaves behind: it downloads nothing until another starts
      client.onWorkerError(({ fatal }) => { if (fatal) { rows = []; look() } }),
    ]
    return () => { for (const off of offs) off() }
  }, [key])

  useEffect(() => (ask ? askBeforeLeaving() : undefined), [ask])
}
