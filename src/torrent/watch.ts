import type { Torrent, TorrentFile } from './types'

import { encodeMagnetParam } from '../router/magnet-codec'
import { getRoutePath, Route } from '../router/path'
import { VIDEO_RE, canOfferWatch, pickVideoFile } from './pick-video'
import { chosenFiles } from './types'

export { canOfferWatch, pickVideoFile }

export const hasPlayableFile = (t: Torrent): boolean =>
  !!t.magnet && chosenFiles(t).some((f) => VIDEO_RE.test(f.name))

/** The file Watch opens: one left out of the download would be fetched for it. */
const mainFile = (t: Torrent): TorrentFile | undefined => {
  const files = chosenFiles(t)
  return files[pickVideoFile(files)]
}

export const watchHref = (t: Torrent, fileIndex = mainFile(t)?.index): string | null => {
  if (!t.magnet || fileIndex === undefined) return null
  // runs once per row inside a render, which is why the codec is synchronous, and returns null
  // rather than throwing on a magnet no encoding can hold
  const encoded = encodeMagnetParam(t.magnet)
  if (encoded === null) return null
  const source = encoded.key === 'm' ? { m: encoded.value } : { magnet: encoded.value }
  // the file leads the packed torrent for the same reason embedPath orders them that way: this URL
  // is what sits in the address bar while somebody watches, so the readable half goes in front
  return getRoutePath(Route.WATCH, { fileIndex: String(fileIndex), ...source })
}
