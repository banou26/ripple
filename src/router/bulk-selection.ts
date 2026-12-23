import type { Torrent } from '../torrent/types'

import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { stopped } from '../torrent/types'

/**
 * Keyed by info hash, never by row id: a live row's id is a libtorrent handle, which names another torrent once the
 * engine moves to another tab.
 */
export type Picked = ReadonlySet<string>

const NONE: Picked = new Set()

// the engine has not reported a `starting` row yet, so no command can reach it
export const pickable = (t: Torrent): t is Torrent & { infoHash: string } =>
  !!t.infoHash && t.state !== 'starting'

export const pickedRows = (rows: readonly Torrent[], picked: Picked) =>
  rows.filter((t): t is Torrent & { infoHash: string } => pickable(t) && picked.has(t.infoHash))

export const toPause = (rows: readonly Torrent[]) => rows.filter((t) => t.state !== 'missing' && !stopped(t))

export const toResume = (rows: readonly Torrent[]) => rows.filter(stopped)

// a created source is the person's own files, so there is nothing to download
export const toStart = (rows: readonly Torrent[]) => rows.filter((t) => t.state === 'missing' && t.saveTo !== 'source')

export const togglePick = (picked: Picked, infoHash: string): Picked => {
  const next = new Set(picked)
  if (!next.delete(infoHash)) next.add(infoHash)
  return next
}

/**
 * Every row from `anchor` to `clicked`, in the order drawn, takes the state the clicked box takes. With no anchor, or one
 * no longer drawn, `clicked` alone does.
 */
export const pickRun = (picked: Picked, drawn: readonly Torrent[], anchor: string | null, clicked: string): Picked => {
  const from = drawn.findIndex((t) => t.infoHash === anchor)
  const to = drawn.findIndex((t) => t.infoHash === clicked)
  if (from < 0 || to < 0) return togglePick(picked, clicked)
  const tick = !picked.has(clicked)
  const next = new Set(picked)
  for (const t of drawn.slice(Math.min(from, to), Math.max(from, to) + 1).filter(pickable)) {
    if (tick) next.add(t.infoHash)
    else next.delete(t.infoHash)
  }
  return next
}

export const pickAll = (shown: readonly Torrent[]): Picked => new Set(shown.filter(pickable).map((t) => t.infoHash))

/**
 * Gives `picked` itself when nothing left it, which is what ends the set-state-while-rendering below. A row that is
 * `starting` again stays, so a selection outlives a handover.
 */
export const keepShown = (picked: Picked, shown: readonly (string | undefined)[]): Picked => {
  const present = new Set(shown)
  return [...picked].every((h) => present.has(h)) ? picked : new Set([...picked].filter((h) => present.has(h)))
}

/** `shown` is in the order it is drawn, which a shift+click's run follows. */
export const useBulkSelection = (shown: readonly Torrent[]) => {
  const [held, setPicked] = useState<Picked>(NONE)
  // adjusted while rendering rather than in an effect, so no frame shows a count that went stale
  const picked = keepShown(held, shown.map((t) => t.infoHash))
  if (picked !== held) setPicked(picked)
  const drawn = useRef(shown)
  const anchor = useRef<string | null>(null)
  useLayoutEffect(() => {
    drawn.current = shown
    if (!shown.some((t) => t.infoHash === anchor.current)) anchor.current = null
  })

  const rows = pickedRows(shown, picked)
  const canPick = shown.some(pickable)
  const all = canPick && rows.length === shown.filter(pickable).length
  const toggle = useCallback((t: Torrent, shift = false) => {
    if (!pickable(t)) return
    const from = shift ? anchor.current : null
    const list = drawn.current
    anchor.current = t.infoHash
    setPicked((prev) => pickRun(prev, list, from, t.infoHash))
  }, [])
  const clear = useCallback(() => setPicked(NONE), [])
  const toggleAll = () => setPicked(all ? NONE : pickAll(shown))

  return { picked, rows, canPick, all, toggle, toggleAll, clear }
}
