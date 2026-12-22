import type { Torrent } from './types'

import { encodeMagnetParam } from '../router/magnet-codec'
import { getRoutePath, Route } from '../router/path'
import { VIDEO_RE, canOfferWatch, pickVideoFile } from './pick-video'
import { contentFiles } from './types'

export { canOfferWatch, pickVideoFile }

export const hasPlayableFile = (t: Torrent): boolean =>
  !!t.magnet && !!contentFiles(t.files).some((f) => VIDEO_RE.test(f.name))

export const watchHref = (t: Torrent, fileIndex?: number): string | null => {
  if (!t.magnet || !contentFiles(t.files).length) return null
  // runs once per row inside a render, which is why the codec is synchronous, and returns null
  // rather than throwing on a magnet no encoding can hold
  const encoded = encodeMagnetParam(t.magnet)
  if (encoded === null) return null
  const source = encoded.key === 'm' ? { m: encoded.value } : { magnet: encoded.value }
  // the file leads the packed torrent for the same reason embedPath orders them that way: this URL
  // is what sits in the address bar while somebody watches, so the readable half goes in front
  return getRoutePath(Route.WATCH, { fileIndex: String(fileIndex ?? t.files?.[pickVideoFile(t.files)]?.index), ...source })
}
