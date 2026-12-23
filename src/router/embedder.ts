import type { TrackLanguages } from './track-languages'

import { useEffect, useRef } from 'react'

/**
 * What the page framing /watch may ask of it, beside the player's own channel (`@banou/media-player/remote`).
 *
 * `open` plays another file in this same document, so the frame, the engine and the viewer's keys stay. It is answered
 * with `{ ripple: 'opened' }`, which tells an embedder this ripple from one that would ignore it. `prepare` claims a
 * file's head and tail ahead of an `open` of it, replacing the last one asked. Without `fileIndex` it is the torrent's
 * video file. `anime` is a title hint, left out when unknown.
 */
export type EmbedderAsk = { ripple: 'open' | 'prepare', magnet: string, fileIndex?: number, anime?: boolean }

export const embedderAsk = (data: unknown): EmbedderAsk | undefined => {
  if (!data || typeof data !== 'object') return undefined
  const { ripple, magnet, fileIndex, anime } = data as Record<string, unknown>
  if ((ripple !== 'open' && ripple !== 'prepare') || typeof magnet !== 'string' || !magnet.startsWith('magnet:')) return undefined
  if (fileIndex !== undefined && !(typeof fileIndex === 'number' && Number.isInteger(fileIndex) && fileIndex >= 0)) return undefined
  if (anime !== undefined && typeof anime !== 'boolean') return undefined
  return {
    ripple,
    magnet,
    ...fileIndex === undefined ? {} : { fileIndex },
    ...anime === undefined ? {} : { anime },
  }
}

/**
 * Tells the page framing /watch what the viewer picked in the player, as `{ ripple: 'picked', ...picked }` (subtitles
 * off: null), for it to start its next media in. To any origin, since the player is served to whoever frames this page.
 */
export const tellPicked = (picked: TrackLanguages) => {
  if (window.parent !== window) window.parent.postMessage({ ripple: 'picked', ...picked }, '*')
}

export const useEmbedder = (on: (ask: EmbedderAsk) => void) => {
  const latest = useRef(on)
  useEffect(() => { latest.current = on })
  useEffect(() => {
    if (window.parent === window) return
    const hear = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      const ask = embedderAsk(event.data)
      if (!ask) return
      latest.current(ask)
      if (ask.ripple === 'open') window.parent.postMessage({ ripple: 'opened' }, event.origin === 'null' ? '*' : event.origin)
    }
    window.addEventListener('message', hear)
    return () => window.removeEventListener('message', hear)
  }, [])
}
