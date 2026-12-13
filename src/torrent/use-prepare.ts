import { useEffect, useState } from 'react'

import { getTorrentClient } from './client'
import { magnetInfoHash, sameInfoHash } from './magnet'
import { pickVideoFile } from './watch'

export type Prepared = { magnet: string, fileIndex?: number }

/**
 * The file an embedder expects to play next, prepared: its torrent added as ephemeral (without `hold: true`,
 * which would drop seeds on metadata landing) and claimed as soon as its handle is listed, on the file
 * named or else its video file once metadata arrives. The claim lasts until the next one, or until the
 * page goes, so an `open` of the same file finds it still held and its peers still connected.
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
