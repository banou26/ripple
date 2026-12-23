import type { Reachability } from './client'
import type { EngineTransport } from './vpn-config'

import { defineMessages } from 'react-intl'

import { intl } from '../i18n'

/**
 * - `on`: the relay reserved a port and a listener is up on it. The port alone proves nothing: it stays for the whole
 *   session, tunnel or not.
 * - `unreachable`: neither, or a listener healing for a minute. The engine goes on retrying.
 * - `off`: the person's choice. The peers are the browser's own WebRTC connections.
 * - `waiting`: the engine has yet to follow the choice, which waits while a page saves a file.
 */
export type VpnState = 'on' | 'healing' | 'unreachable' | 'off' | 'waiting'

export type VpnStatus = {
  state: VpnState
  /** One word: colour must not be the only thing that tells the states apart. */
  label: string
  /** Null where the label says it all. */
  detail: string | null
}

const LABEL = defineMessages<VpnState>({
  on: { id: 'On', defaultMessage: 'On' },
  healing: { id: 'Reconnecting', defaultMessage: 'Reconnecting' },
  unreachable: { id: 'Unreachable', defaultMessage: 'Unreachable' },
  off: { id: 'Off', defaultMessage: 'Off' },
  waiting: { id: 'Waiting', defaultMessage: 'Waiting' },
})

/** The word of every state, so that a readout keeps room for the widest. */
export const vpnLabels = (): string[] => Object.values(LABEL).map((label) => intl.formatMessage(label))

/**
 * Null while the engine has said nothing for 10 s, or at all, which is not the same as off. `wanted` is the stored
 * choice, for a caller that draws a switch: an engine on the other transport reads as waiting.
 */
export const vpnStatus = (reachable: Reachability | null, transport?: EngineTransport | null, wanted?: boolean): VpnStatus | null => {
  const answer = (state: VpnState, detail: string | null = null): VpnStatus => ({ state, label: intl.formatMessage(LABEL[state]), detail })
  if (wanted !== undefined && transport && (transport === 'relay') !== wanted) return answer('waiting')
  if (transport === 'direct') return answer('off')
  if (!reachable) return null
  const state = engineVpnState(reachable)
  if (state === 'healing') return reachable.healingLong ? answer('unreachable') : answer('healing')
  if (state === 'on') return answer('on')
  return answer('unreachable', intl.formatMessage({ id: 'No peers can connect. Try reloading the page.', defaultMessage: 'No peers can connect. Try reloading the page.' }))
}

/** Without the page's own clock (`healingLong`). */
export const engineVpnState = (reachable: Reachability): 'on' | 'healing' | 'unreachable' => {
  // an older engine sends no `listeners`, and nothing known to be bound is not On
  const listeners = reachable.listeners ?? []
  if (reachable.port !== null && listeners.some((l) => l.up)) return 'on'
  return listeners.some((l) => l.healing) ? 'healing' : 'unreachable'
}
