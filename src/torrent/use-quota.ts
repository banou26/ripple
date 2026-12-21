import { useEffect, useState } from 'react'

import { quota as relayQuota } from '@fkn/lib/cloud'

import { useEngineTransport } from './use-reachability'
import { vpnOn } from './vpn-setting'

export type QuotaStatus = Awaited<ReturnType<typeof relayQuota>>

/**
 * What is left of the FKN quota, which is what the relay meters. Null with the VPN off: nothing passes through
 * the relay then, so no transfer is counted and there is no figure to show beside one.
 */
// the broker caches the result for 5s so a 15s interval is effectively free
export const useQuota = (active: boolean): QuotaStatus | null => {
  const [quota, setQuota] = useState<QuotaStatus | null>(null)
  // the stored choice until an engine has said: its latched 'direct' lands only after this first render's poll has asked
  const metered = (useEngineTransport() ?? (vpnOn() ? 'relay' : 'direct')) !== 'direct'
  useEffect(() => {
    if (!active || !metered) return
    let cancelled = false
    const poll = () =>
      relayQuota()
        .then((q) => { if (!cancelled) setQuota(q) })
        .catch(() => {})
    poll()
    const id = window.setInterval(poll, 15_000)
    return () => { cancelled = true; window.clearInterval(id) }
  }, [active, metered])
  return metered ? quota : null
}
