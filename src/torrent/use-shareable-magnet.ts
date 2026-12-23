import type { Torrent } from './types'

import { useEffect, useState } from 'react'

import { rowKey } from './group-rows'
import { magnetToCopy } from './torrent-export'

/**
 * Null while it is read, `magnet: null` for a private torrent. Read before the click that copies it: WebKit 26 refuses a
 * `clipboard.writeText` that awaited IndexedDB first (NotAllowedError), where Chromium 153 and Firefox 146 accept it.
 */
export const useShareableMagnet = (t: Torrent | undefined): { magnet: string | undefined | null } | null => {
  const [read, setRead] = useState<{ key: string, from: string | undefined, isPrivate: boolean, magnet: string | undefined | null } | null>(null)
  const key = t && rowKey(t)
  const infoHash = t?.infoHash
  const from = t?.magnet
  const isPrivate = t?.private === true
  useEffect(() => {
    if (key === undefined) return
    let live = true
    void magnetToCopy({ infoHash, magnet: from, private: isPrivate }).then(({ magnet }) => { if (live) setRead({ key, from, isPrivate, magnet }) })
    return () => { live = false }
  }, [key, infoHash, from, isPrivate])
  return t && read?.key === rowKey(t) && read.from === t.magnet && read.isPrivate === isPrivate ? read : null
}

export type ShareableMagnets = { magnets: string[], left: number }

// By `[infoHash, magnet, addedAt, private]`. Kept once a file kept here answered, which does not change while the torrent
// is listed: one removed and added again has another `addedAt`.
const copies = new Map<string, Promise<string | undefined | null>>()

const copyOf = (row: string): Promise<string | undefined | null> => {
  let copy = copies.get(row)
  if (!copy) {
    const [infoHash, magnet, , priv] = JSON.parse(row) as [string | null, string | null, number | null, boolean?]
    copy = magnetToCopy({ infoHash: infoHash ?? undefined, magnet: magnet ?? undefined, private: priv === true }).then((found) => {
      if (!found.kept) copies.delete(row)
      return found.magnet
    })
    copies.set(row, copy)
  }
  return copy
}

/** In the order of `rows`, `left` counting the private ones it leaves out. Read early, as `useShareableMagnet` is. */
export const useShareableMagnets = (rows: readonly Torrent[]): ShareableMagnets | null => {
  const key = rows.map((t) => JSON.stringify([t.infoHash ?? null, t.magnet ?? null, t.addedAt ?? null, t.private === true])).join('\n')
  const [read, setRead] = useState<ShareableMagnets & { key: string } | null>(null)
  useEffect(() => {
    let live = true
    void Promise.all(key ? key.split('\n').map(copyOf) : []).then((found) => {
      if (live) setRead({ key, magnets: found.filter((magnet): magnet is string => !!magnet), left: found.filter((magnet) => magnet === null).length })
    })
    return () => { live = false }
  }, [key])
  return read?.key === key ? read : null
}
