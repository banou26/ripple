const KEY = 'ripple:wait-for-wifi'

export const DEFAULT_WAIT_FOR_WIFI = false

// absent in Firefox and Safari, and with no `type` in a computer's Chrome
const connection = () => (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection

/** Whether this device says which kind of network it is on, as phones do. */
export const knowsMobileData = (): boolean => connection()?.type !== undefined

/** Whether downloads and sharing are to wait for Wi-Fi while the device is on mobile data. */
export const waitForWifi = (): boolean => {
  try {
    const stored = localStorage.getItem(KEY)
    return stored === null ? DEFAULT_WAIT_FOR_WIFI : stored === '1'
  } catch { return DEFAULT_WAIT_FOR_WIFI }
}

const stored = new Set<() => void>()

export const storeWaitForWifi = (wait: boolean): void => {
  try { localStorage.setItem(KEY, wait ? '1' : '0') } catch { return }
  for (const changed of stored) changed()
}

let onMobileData = false

/** Whether they have to wait right now. */
export const waitingForWifi = (): boolean => {
  const type = connection()?.type
  // a phone says `none` on its way from one network to the other
  if (type !== 'none') onMobileData = type === 'cellular'
  return onMobileData && waitForWifi()
}

/** Hears when {@link waitingForWifi} changes: by the network, or by this page or another one of this storage. */
export const onWaitingForWifi = (changed: (waiting: boolean) => void): (() => void) => {
  let was = waitingForWifi()
  const look = () => {
    const now = waitingForWifi()
    if (now === was) return
    was = now
    changed(now)
  }
  // a null key is the whole storage cleared
  const onStorage = (event: StorageEvent) => { if (event.key === KEY || event.key === null) look() }
  const network = connection()
  stored.add(look)
  network?.addEventListener('change', look)
  window.addEventListener('storage', onStorage)
  return () => {
    stored.delete(look)
    network?.removeEventListener('change', look)
    window.removeEventListener('storage', onStorage)
  }
}
