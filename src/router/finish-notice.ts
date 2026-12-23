import type { Torrent } from '../torrent/types'

import { useEffect, useRef, useState } from 'react'

import { OK, PAGE_BG } from '../theme'
import { finished } from '../torrent/types'
import { isFramed } from '../utils/framed'

/**
 * A torrent counts once it has been seen downloading and then reads finished, so a library that starts up finished
 * counts nothing. The returned `seen` goes into the next look.
 */
export const finishes = (seen: ReadonlySet<string>, rows: readonly Torrent[]): { count: number, seen: Set<string>, done: string[] } => {
  const next = new Set<string>()
  const done: string[] = []
  for (const t of rows) {
    if (!t.infoHash || t.ephemeral === true) continue
    if (finished(t)) {
      if (seen.has(t.infoHash)) done.push(t.infoHash)
    } else if (seen.has(t.infoHash) || t.state === 'downloading' || t.state === 'retrying') {
      next.add(t.infoHash)
    }
  }
  return { count: done.length, seen: next, done }
}

const ICON_SIZE = 64

const withDot = (icon: HTMLImageElement): string | null => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = ICON_SIZE
  const pen = canvas.getContext('2d')
  if (!pen) return null
  pen.drawImage(icon, 0, 0, ICON_SIZE, ICON_SIZE)
  pen.beginPath()
  pen.arc(ICON_SIZE - 16, 16, 13, 0, 2 * Math.PI)
  pen.fillStyle = OK
  pen.fill()
  pen.lineWidth = 4
  pen.strokeStyle = PAGE_BG
  pen.stroke()
  return canvas.toDataURL('image/png')
}

export const useFinishNotice = (torrents: readonly Torrent[]) => {
  const seen = useRef<ReadonlySet<string>>(new Set())
  const [count, setCount] = useState(0)

  useEffect(() => {
    const look = finishes(seen.current, torrents)
    seen.current = look.seen
    // in a frame, the tab's title and icon are those of the page around it
    if (look.count && document.visibilityState === 'hidden' && !isFramed()) setCount((n) => n + look.count)
  }, [torrents])

  useEffect(() => {
    if (!count) return
    const seenAgain = () => { if (document.visibilityState === 'visible') setCount(0) }
    document.addEventListener('visibilitychange', seenAgain)
    return () => document.removeEventListener('visibilitychange', seenAgain)
  }, [count])

  useEffect(() => {
    if (!count) return
    const ordinary = document.title
    document.title = `(${count}) ${ordinary}`
    return () => { document.title = ordinary }
  }, [count])

  useEffect(() => {
    if (!count || !('setAppBadge' in navigator)) return
    navigator.setAppBadge(count).catch(() => {})
    return () => { navigator.clearAppBadge().catch(() => {}) }
  }, [count])

  const dotted = count > 0
  useEffect(() => {
    if (!dotted) return
    const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
    const ordinary = link?.getAttribute('href')
    if (!link || !ordinary) return
    let live = true
    const icon = new Image()
    icon.onload = () => {
      const dot = live && withDot(icon)
      if (dot) link.href = dot
    }
    icon.src = link.href
    return () => {
      live = false
      link.setAttribute('href', ordinary)
    }
  }, [dotted])
}
