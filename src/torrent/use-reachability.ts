import { useEffect, useState } from 'react'

import type { Reachability } from './client'
import type { EngineTransport } from './vpn-config'
import { getTorrentClient } from './client'

/** For pages with no library, which `useTorrents` brings along. A late mount gets the value too. */
export const useReachability = (): Reachability | null => {
  const client = getTorrentClient()
  const [reachable, setReachable] = useState<Reachability | null>(null)
  useEffect(() => client.onReachable(setReachable), [client])
  return reachable
}

/** Null until an engine has said. */
export const useEngineTransport = (): EngineTransport | null => {
  const client = getTorrentClient()
  const [transport, setTransport] = useState<EngineTransport | null>(null)
  useEffect(() => client.onTransport(setTransport), [client])
  return transport
}
