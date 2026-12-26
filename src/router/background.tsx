import { requestBackgroundRun, stopBackgroundRun } from '@fkn/lib/extension'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useIntl } from 'react-intl'

import { switchTrack } from '../components/switch-track'
import { announceStandby, useBackgroundRun } from '../torrent/background'
import { destroyTorrentClient, getTorrentClient, saveForHandover } from '../torrent/client'
import { FolderTasks } from './folder-work'

export const BackgroundSetting = () => {
  const intl = useIntl()
  const { running, refresh } = useBackgroundRun()
  const busy = useRef(false)
  const [asking, setAsking] = useState(false)
  const [failed, setFailed] = useState(false)
  if (running === null) return null

  const label = intl.formatMessage({ id: 'Keep downloading and sharing when I close the tab', defaultMessage: 'Keep downloading and sharing when I close the tab' })
  const toggle = async () => {
    if (busy.current) return
    busy.current = true
    setAsking(true)
    setFailed(false)
    try {
      if (running) {
        await saveForHandover()
        await stopBackgroundRun()
      } else {
        const answer = await requestBackgroundRun({ reason: label })
        if (answer !== 'granted' && answer !== 'denied') setFailed(true)
      }
      await refresh()
    } catch {
      setFailed(true)
    } finally {
      busy.current = false
      setAsking(false)
    }
  }

  return (
    <div className="folder">
      <span>{intl.formatMessage({ id: 'Background#running without a tab', defaultMessage: 'Background', description: 'running without a tab' })}</span>
      <button css={switchTrack} type="button" role="switch" aria-checked={running} disabled={asking} onClick={() => { void toggle() }}>
        <span className="track"/>
        {label}
      </button>
      {failed && <p role="alert">{intl.formatMessage({ id: 'Could not change this setting. Try again.', defaultMessage: 'Could not change this setting. Try again.' })}</p>}
    </div>
  )
}

const Engine = () => {
  const client = getTorrentClient()
  const owns = useSyncExternalStore(client.onOwnership, client.owns)
  useEffect(() => {
    let live = true
    let saving = false
    let stop: (() => void) | undefined
    const off = client.onState(() => {
      if (saving) return
      saving = true
      void saveForHandover().then(() => { if (live) stop = announceStandby() })
    })
    return () => { live = false; off(); stop?.(); destroyTorrentClient() }
  }, [client])
  return owns ? <FolderTasks/> : null
}

/** A hidden page shares the ordinary election, stored choices and granted folders. No picker or plugin UI runs here. */
export const Background = () => {
  const { running } = useBackgroundRun()
  return running ? <Engine/> : null
}
