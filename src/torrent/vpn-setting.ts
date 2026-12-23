import { WEBRTC_PEERS } from './vpn-config'

const KEY = 'ripple:vpn'

/** Whether the VPN can be switched off here at all: the feature runs and the browser has WebRTC. */
export const vpnOffAvailable = (): boolean => WEBRTC_PEERS && typeof RTCPeerConnection === 'function'

/**
 * On unless a person switched it off in this browser storage. A player embedded in another site has a storage of its own,
 * which `settings-sync.ts` keeps in step only for a signed-in account. An engine reads it as it starts.
 */
export const vpnOn = (): boolean => {
  if (!vpnOffAvailable()) return true
  try { return localStorage.getItem(KEY) !== 'off' } catch { return true }
}

const stored = new Set<() => void>()

/** False when the browser refused, and the choice is then unchanged. */
export const storeVpn = (on: boolean): boolean => {
  try {
    if (on) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, 'off')
  } catch { return false }
  for (const changed of stored) changed()
  return true
}

const REMEMBERED_KEY = 'ripple:vpn-off-remembered'

/** Whether a person asked not to be warned again when the VPN is switched off. */
export const vpnWarningRemembered = (): boolean => {
  try { return localStorage.getItem(REMEMBERED_KEY) === '1' } catch { return false }
}

const QUOTA_OFFER_KEY = 'ripple:quota-offer'

/** The UTC day, in which the relay counts the FKN quota. */
export const quotaDay = (now = Date.now()): number => Math.floor(now / 86_400_000)

/** Whether the offer to switch the VPN off, made once the quota is used up, was answered on the relay's current day. */
export const quotaOfferAnswered = (now = Date.now()): boolean => {
  try { return localStorage.getItem(QUOTA_OFFER_KEY) === String(quotaDay(now)) } catch { return false }
}

export const answerQuotaOffer = (now = Date.now()): void => {
  try { localStorage.setItem(QUOTA_OFFER_KEY, String(quotaDay(now))) } catch { /* a browser that refused is asked again on its next page */ }
}

/** For a change by this page or another of this storage. Returns the function that stops it. */
export const onVpnChange = (changed: () => void): (() => void) => {
  stored.add(changed)
  const off = onVpnStored(changed)
  return () => { stored.delete(changed); off() }
}

/** For a change by another page of this storage only. Returns the function that stops it. */
export const onVpnStored = (changed: () => void): (() => void) => {
  // a null key is the whole storage cleared
  const listener = (event: StorageEvent) => { if (event.key === KEY || event.key === null) changed() }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}
