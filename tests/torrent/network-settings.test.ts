import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_NETWORK_SETTINGS,
  NETWORK_SETTINGS_KEY,
  normalizeNetworkSettings,
  onNetworkSettingsChange,
  readNetworkSettings,
  sameNetworkSettings,
  writeNetworkSettings,
} from '../../src/torrent/network-settings'

describe('network settings', () => {
  afterEach(() => {
    try { localStorage.removeItem(NETWORK_SETTINGS_KEY) } catch {}
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('normalizes missing, partial, or invalid values cleanly', () => {
    expect(normalizeNetworkSettings(undefined)).toEqual(DEFAULT_NETWORK_SETTINGS)
    expect(normalizeNetworkSettings(null)).toEqual({ disableDht: false, disablePex: false })
    expect(normalizeNetworkSettings([])).toEqual(DEFAULT_NETWORK_SETTINGS)
    expect(normalizeNetworkSettings({ disableDht: true })).toEqual({ disableDht: true, disablePex: false })
    expect(normalizeNetworkSettings({ disablePex: true })).toEqual({ disableDht: false, disablePex: true })
    expect(normalizeNetworkSettings({ disableDht: 'yes', disablePex: 1 })).toEqual(DEFAULT_NETWORK_SETTINGS)
  })

  it('compares settings by both flags', () => {
    expect(sameNetworkSettings({ disableDht: false, disablePex: false }, { disableDht: false, disablePex: false })).toBe(true)
    expect(sameNetworkSettings({ disableDht: true, disablePex: false }, { disableDht: false, disablePex: false })).toBe(false)
    expect(sameNetworkSettings({ disableDht: false, disablePex: true }, { disableDht: false, disablePex: false })).toBe(false)
  })

  it('reads and writes through storage hooks', () => {
    const store = new Map<string, string>()
    expect(readNetworkSettings((k) => store.get(k) ?? null)).toEqual(DEFAULT_NETWORK_SETTINGS)
    const saved = writeNetworkSettings(
      { disableDht: true, disablePex: false },
      (k, v) => { store.set(k, v) },
    )
    expect(saved).toEqual({ disableDht: true, disablePex: false })
    expect(readNetworkSettings((k) => store.get(k) ?? null)).toEqual({ disableDht: true, disablePex: false })
    store.set(NETWORK_SETTINGS_KEY, '{not-json')
    expect(readNetworkSettings((k) => store.get(k) ?? null)).toEqual(DEFAULT_NETWORK_SETTINGS)
  })

  it('notifies subscribers on in-tab writes and storage events', () => {
    const store = new Map<string, string>()
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    })
    const seen: { disableDht: boolean, disablePex: boolean }[] = []
    const off = onNetworkSettingsChange((next) => seen.push(next))
    try {
      writeNetworkSettings({ disableDht: true, disablePex: true })
      const event = new Event('storage') as Event & { key?: string | null }
      event.key = NETWORK_SETTINGS_KEY
      win.dispatchEvent(event)
      expect(seen).toEqual([
        { disableDht: true, disablePex: true },
        { disableDht: true, disablePex: true },
      ])
    } finally {
      off()
    }
  })
})
