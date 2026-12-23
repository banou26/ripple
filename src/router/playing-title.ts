import { useEffect } from 'react'

import { isFramed } from '../utils/framed'

/**
 * A frame sets neither title: its own shows nowhere, and Chrome's media controls for the embedder's tab read the Media
 * Session of the frame holding the player, where this would replace the embedder's.
 */
export const usePlayingTitle = (name: string | undefined) => {
  useEffect(() => {
    if (!name || isFramed()) return
    const ordinary = document.title
    document.title = `${name} · ${ordinary}`
    const session = 'mediaSession' in navigator ? navigator.mediaSession : null
    if (session) session.metadata = new MediaMetadata({ title: name })
    return () => {
      document.title = ordinary
      if (session) session.metadata = null
    }
  }, [name])
}
