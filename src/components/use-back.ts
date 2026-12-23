import { useEffect, useRef } from 'react'

/**
 * Android's Back closes what is open, where the browser asks the page first (Chromium's CloseWatcher). Without it Back leaves
 * Ripple, and its downloads end. Only where a finger points: on a desktop the same watcher answers an Escape, also one that a
 * text field took for itself.
 */
export const useBack = (onClose: () => void) => {
  const latest = useRef(onClose)
  latest.current = onClose
  useEffect(() => {
    const Watcher = window.CloseWatcher
    if (!Watcher || !matchMedia('(pointer: coarse)').matches) return
    let watcher: CloseWatcher
    // each answers one press, and a dialog may stay open after it, as one that is making a torrent does
    const watch = () => {
      watcher = new Watcher()
      watcher.onclose = () => { watch(); latest.current() }
    }
    watch()
    return () => watcher.destroy()
  }, [])
}
