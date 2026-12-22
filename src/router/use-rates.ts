import type { Torrent } from '../torrent/types'

import { useRef } from 'react'

/** Samples the page's speed graph keeps, one for each engine update. */
export const HISTORY = 120

/** Samples a row keeps: half the page's, as at 120 across its 80 pixels the line stops being a shape and becomes a texture. */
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

/**
 * The download speeds of the last engine updates (`history`) and the highest since the page opened (`peak`), with each
 * torrent's own by its id. Those are built from the current list, so a removed torrent takes its samples with it.
 *
 * Sampled while rendering a new list, since state set in an effect would draw the page twice for each update.
 */
export const useRates = (torrents: readonly Torrent[], down: number): Rates => {
  const held = useRef<Rates>({ of: null, history: [], peak: 0, rows: {} })
  if (held.current.of !== torrents) held.current = sampled(held.current, torrents, down)
  return held.current
}
