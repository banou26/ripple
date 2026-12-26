import { useSyncExternalStore } from 'react'

const KEY = 'ripple:wait-for-wifi'

// absent in Firefox and Safari, and with no `type` in a computer's Chrome
const connection = () => (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection

/** Whether this device says which kind of network it is on, as phones do. */
export const knowsMobileData = (): boolean => connection()?.type !== undefined

/** What the person said of {@link waitForWifi}, and null until they have. */
export const saidWaitForWifi = (): boolean | null => {
  try {
    const said = localStorage.getItem(KEY)
    return said === null ? null : said === '1'
  } catch { return null }
}

/** Whether downloads and sharing are to wait for Wi-Fi while the device is on mobile data. */
export const waitForWifi = (): boolean => saidWaitForWifi() ?? true

const listeners = new Set<() => void>()

export const storeWaitForWifi = (wait: boolean | null): void => {
  try {
    if (wait === null) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, wait ? '1' : '0')
  } catch { return }
  for (const changed of listeners) changed()
}

const onSaid = (changed: () => void) => {
  // a null key is the whole storage cleared
  const onStorage = (event: StorageEvent) => { if (event.key === KEY || event.key === null) changed() }
  listeners.add(changed)
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(changed)
    window.removeEventListener('storage', onStorage)
  }
}

// a Chromebook names its network too, and stays on Wi-Fi
const isUnanswered = () => knowsMobileData() && matchMedia('(pointer: coarse)').matches && saidWaitForWifi() === null

/** Whether this is a phone or a tablet whose person has not said yet if downloads wait for Wi-Fi. */
export const useAsksForWifi = (): boolean => useSyncExternalStore(onSaid, isUnanswered)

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
  const network = connection()
  const offSaid = onSaid(look)
  network?.addEventListener('change', look)
  return () => {
    offSaid()
    network?.removeEventListener('change', look)
  }
}
