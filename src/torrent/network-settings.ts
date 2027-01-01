export const NETWORK_SETTINGS_KEY = 'ripple:network-settings'

export type NetworkSettings = {
  disableDht: boolean
  disablePex: boolean
}

export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = {
  disableDht: false,
  disablePex: false,
}

export const normalizeNetworkSettings = (raw: unknown): NetworkSettings => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_NETWORK_SETTINGS
  const source = raw as Partial<Record<string, unknown>>
  const disableDht = source.disableDht === true
  const disablePex = source.disablePex === true
  if (!disableDht && !disablePex) return DEFAULT_NETWORK_SETTINGS
  return { disableDht, disablePex }
}

export const sameNetworkSettings = (a: NetworkSettings, b: NetworkSettings): boolean =>
  a.disableDht === b.disableDht && a.disablePex === b.disablePex

const defaultGetItem = (key: string): string | null => localStorage.getItem(key)
const defaultSetItem = (key: string, value: string): void => { localStorage.setItem(key, value) }

const listeners = new Set<(settings: NetworkSettings) => void>()

export const readNetworkSettings = (getItem: (key: string) => string | null = defaultGetItem): NetworkSettings => {
  try {
    const raw = getItem(NETWORK_SETTINGS_KEY)
    if (!raw) return DEFAULT_NETWORK_SETTINGS
    return normalizeNetworkSettings(JSON.parse(raw))
  } catch {
    return DEFAULT_NETWORK_SETTINGS
  }
}

export const writeNetworkSettings = (
  settings: NetworkSettings,
  setItem: (key: string, value: string) => void = defaultSetItem,
): NetworkSettings => {
  const normalized = normalizeNetworkSettings(settings)
  try {
    setItem(NETWORK_SETTINGS_KEY, JSON.stringify(normalized))
  } catch {}
  if (setItem === defaultSetItem) {
    for (const listener of listeners) listener(normalized)
  }
  return normalized
}

/** Another tab's changes only. */
export const onNetworkSettingsStored = (changed: (settings: NetworkSettings) => void): (() => void) => {
  const listener = (event: StorageEvent) => {
    if (event.key !== NETWORK_SETTINGS_KEY && event.key !== null) return
    changed(readNetworkSettings())
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}

/** This page's changes and another tab's. */
export const onNetworkSettingsChange = (changed: (settings: NetworkSettings) => void): (() => void) => {
  listeners.add(changed)
  const offStored = onNetworkSettingsStored(changed)
  return () => {
    listeners.delete(changed)
    offStored()
  }
}
