import type { EngineTransport } from './vpn-config'

import { intl } from '../i18n'

/**
 * The first round of a search is over by then: the engine reads its own description within 3 s, closes an offer nobody
 * answered after 50 s and gives an answered one 30 s to open. Behind the relay, everything answers sooner.
 */
export const NO_PEERS_AFTER_MS = 90_000

/** False again once a peer connects. */
export const noPeersFound = (snapshot: { noPeersSince?: number } | null | undefined, now = Date.now()): boolean =>
  snapshot?.noPeersSince !== undefined && now - snapshot.noPeersSince >= NO_PEERS_AFTER_MS

/** Names the VPN where it is off, since ordinary peers are in reach only with it on. */
export const noPeersLine = (transport: EngineTransport | null | undefined): string => transport === 'direct'
  ? intl.formatMessage({ id: 'No peers found with the VPN off. Still searching.', defaultMessage: 'No peers found with the VPN off. Still searching.' })
  : intl.formatMessage({ id: 'No peers found. Still searching.', defaultMessage: 'No peers found. Still searching.' })
