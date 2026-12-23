import { useSyncExternalStore } from 'react'

/** Registered by `/watch`, so that embed.tsx needs no import of the plugin host, which portals into these. */
export type PlayerSlot = {
  overlay: HTMLElement | null
  box: HTMLElement | null
  infoHash: string | null
  file: number
  time: () => number
}

let slot: PlayerSlot | null = null
const listeners = new Set<() => void>()

export const setPlayerSlot = (next: PlayerSlot | null) => {
  slot = next
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const usePlayerSlot = (): PlayerSlot | null => useSyncExternalStore(subscribe, () => slot)
