import type { Torrent } from '../torrent/types'

import { useRef } from 'react'

/** Samples of the page's graph, one for each engine update. */
export const HISTORY = 120

/** Half the page's: at 120 across a row's 80 pixels the line becomes a texture. */
export const ROW_HISTORY = 60

type Rates = {
  of: readonly Torrent[] | null
  history: number[]
  peak: number
  rows: Record<string, { down: number[], up: number[] }>
}

const withSample = (samples: number[] | undefined, sample: number, kept: number) => [...(samples ?? []).slice(-(kept - 1)), sample]

const sampled = (was: Rates, torrents: readonly Torrent[], down: number): Rates => ({
  of: torrents,
  history: withSample(was.history, down, HISTORY),
  peak: Math.max(was.peak, down),
  rows: Object.fromEntries(torrents.map((t) => [t.id, {
    down: withSample(was.rows[t.id]?.down, t.down, ROW_HISTORY),
    up: withSample(was.rows[t.id]?.up, t.up, ROW_HISTORY),
  }])),
})

// Sampled while rendering a new list, since state set in an effect would draw the page twice for each update
export const useRates = (torrents: readonly Torrent[], down: number): Rates => {
  const held = useRef<Rates>({ of: null, history: [], peak: 0, rows: {} })
  if (held.current.of !== torrents) held.current = sampled(held.current, torrents, down)
  return held.current
}
