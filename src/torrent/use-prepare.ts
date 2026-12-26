import { useEffect, useState } from 'react'

import { getTorrentClient } from './client'
import { magnetInfoHash, sameInfoHash } from './magnet'
import { pickVideoFile } from './watch'

export type Prepared = { magnet: string, fileIndex?: number }

/**
 * Adds the torrent of the file an embedder expects to play next and claims that file. Without `hold`, which would drop
 * the seeds once the metadata lands. The claim lasts until the next one or until an `open`, which finds the peers still
 * connected: one kept past it ran a torrent nobody watched any more, and the engine drops the seeds of one that has all it
 * wants (2026-12-26).
 */
export const usePrepare = () => {
  const [next, setNext] = useState<Prepared>()

  useEffect(() => {
    if (!next) return
    const { magnet, fileIndex } = next
    const client = getTorrentClient()
    const viewer = client.newViewerId()
    client.addMagnet(magnet, { ephemeral: true })
    const infoHash = magnetInfoHash(magnet)
    let claimed = false
    const offReset = client.onEngineReset(() => { claimed = false })
    const off = client.onState((snaps) => {
      if (claimed) return
      const snap = snaps.find((s) => s.magnet === magnet)
        ?? (infoHash ? snaps.find((s) => sameInfoHash(magnetInfoHash(s.magnet), infoHash)) : undefined)
      if (!snap) return
      claimed = true
      const resolved = fileIndex ?? (snap.files
        ? pickVideoFile(snap.files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
        : undefined)
      client.prepare(viewer, snap.handle, resolved)
    })
    return () => {
      off()
      offReset()
      client.unwatch(viewer)
    }
  }, [next])

  return setNext
}
