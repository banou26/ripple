import { useEffect, useState } from 'react'

import { quota as relayQuota } from '@fkn/lib/cloud'

import { useEngineTransport } from './use-reachability'
import { vpnOn } from './vpn-setting'

export type QuotaStatus = Awaited<ReturnType<typeof relayQuota>>

/** The FKN quota, which the relay meters. Null with the VPN off, when nothing passes through the relay. */
export const useQuota = (active: boolean): QuotaStatus | null => {
  const [quota, setQuota] = useState<QuotaStatus | null>(null)
  // the stored choice until an engine has said, since the first poll asks before that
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
