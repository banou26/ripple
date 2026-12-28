import type { TorrentSnapshot } from '../torrent/client'
import type { TorrentState } from '../torrent/types'

import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'

import { onStandby, supportsBackgroundRun } from '../torrent/background'
import { runningTorrentClient } from '../torrent/client'
import { magnetInfoHash } from '../torrent/magnet'
import { pauseLanded } from '../torrent/recovery'
import { snapshotState } from '../torrent/use-torrents'
import { askBeforeLeaving } from '../utils/ask-before-leaving'
import { isFramed } from '../utils/framed'

const TO_DOWNLOAD = new Set<TorrentState>(['downloading', 'retrying', 'queued', 'waiting'])

const leaveMode = (rows: TorrentSnapshot[], temporary: Set<string>) => {
  let activeTemporary = false
  for (const row of rows) {
    const state = snapshotState(row)
    if (!TO_DOWNLOAD.has(state)) continue
    // The first snapshot can beat the list to the page. A change from Keep to Temporary can arrive in the other order.
    if (!row.ephemeral && !temporary.has(magnetInfoHash(row.magnet) ?? '')) return 'confirm'
    // A cache parked after playback also reads Queued, but the engine will never start it on its own.
    if (state !== 'queued' || !pauseLanded(row.status)) activeTemporary = true
  }
  return activeTemporary && navigator.userAgent.includes('Android') && supportsBackgroundRun() ? 'background' : null
}

/**
 * Only the tab that would stop a download answers beforeunload. A kept download may prompt on close. A temporary one
 * only answers Android's background check. Remove the listener when idle so the browser can cache the page.
 */
export const useLeavePrompt = () => {
  const { key } = useLocation()
  const [mode, setMode] = useState<ReturnType<typeof leaveMode>>(null)
  useEffect(() => {
    // a page makes the client as it renders, so it is looked for again after each navigation
    const client = runningTorrentClient()
    if (!client || isFramed()) return
    let rows: TorrentSnapshot[] = []
    let temporary = new Set<string>()
    let owned = false
    let standby = false
    const look = () => setMode(owned && !standby ? leaveMode(rows, temporary) : null)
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

  useEffect(() => (mode ? askBeforeLeaving(mode) : undefined), [mode])
}
