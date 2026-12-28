import { events, getBackgroundRun, readExtensionHandshake } from '@fkn/lib/extension'
import { useCallback, useEffect, useRef, useState } from 'react'

import { elect } from './engine-election'
import { hasWebLocks } from './engine-protocol'

/** FKN adds the fragment to the page named in the app's manifest. The address alone grants nothing. */
export const backgroundPage = ({ pathname, hash }: Pick<Location, 'pathname' | 'hash'>) =>
  pathname === '/background' && hash === '#fkn-background'

export const supportsBackgroundRun = () => {
  const host = readExtensionHandshake()
  return hasWebLocks() && host.status === 'ok' && host.operations?.includes('backgroundRun') === true
}

/** The extension owns the choice. Null until an extension serving this operation has answered. */
export const useBackgroundRun = () => {
  const [running, setRunning] = useState<boolean | null>(null)
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const read = ++latest.current
    const on = supportsBackgroundRun() ? await getBackgroundRun() : null
    if (read === latest.current) setRunning(on)
  }, [])

  useEffect(() => {
    // A grant can expire. Firefox can also ask for permission to hide tabs in a separate window.
    const look = () => { void refresh().catch(() => {}) }
    events.addEventListener('statuschange', look)
    window.addEventListener('focus', look)
    document.addEventListener('visibilitychange', look)
    const off = backgroundPage(location) ? undefined : onStandby(look)
    const timer = setInterval(look, 60_000)
    look()
    return () => {
      off?.()
      clearInterval(timer)
      events.removeEventListener('statuschange', look)
      window.removeEventListener('focus', look)
      document.removeEventListener('visibilitychange', look)
    }
  }, [refresh])
  return { running, refresh }
}

const STANDBY = 'ripple:background'

/** Only a page already sharing the engine can take over a download. Its lock dies even on a crash or revocation. */
export const announceStandby = () => {
  const presence = elect(STANDBY)
  let channel: BroadcastChannel | undefined
  void presence.elected.then(() => {
    if (!presence.isLeader()) return
    channel = new BroadcastChannel(STANDBY)
    const ready = () => channel?.postMessage('ready')
    channel.onmessage = ({ data }) => { if (data === 'hello') ready() }
    ready()
  }).catch(() => {})
  return () => { channel?.close(); presence.abandon() }
}

/** The next grant of this lock tells an open tab that it must ask before closing again. */
export const onStandby = (changed: (ready: boolean) => void) => {
  if (!hasWebLocks()) return () => {}
  const channel = new BroadcastChannel(STANDBY)
  const controller = new AbortController()
  let ready = false
  const gone = () => {
    ready = false
    if (!controller.signal.aborted) changed(false)
  }
  channel.onmessage = ({ data }) => {
    if (data !== 'ready' || ready) return
    ready = true
    changed(true)
    void navigator.locks.request(STANDBY, { mode: 'shared', signal: controller.signal }, gone).catch(gone)
  }
  channel.postMessage('hello')
  return () => { channel.close(); controller.abort() }
}
