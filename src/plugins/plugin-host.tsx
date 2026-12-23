import type { IntlShape } from 'react-intl'
import type { Asking } from './host'
import type { Switch } from './contract'
import type { TorrentClient } from '../torrent/client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useIntl } from 'react-intl'
import { useLocation, useNavigate } from 'react-router-dom'

import { confirmStyle } from '../components/confirm-dialog'
import { Modal } from '../components/modal'
import { toastStyle } from '../components/toast'
import { runningTorrentClient } from '../torrent/client'
import {
  cancelAsking, connectAnswered, connectInstalled, finishAsking, pluginsHere, registerNavigator, usePlugins, usePluginsHere,
} from './host'
import { usePlayerSlot } from './player-slot'
import { PlayerButtons } from './plugin-buttons'
import { PluginPage } from './plugin-page'
import { subscribeAnswers } from './switches'

export const switchLabel = (intl: IntlShape, name: Switch): string => {
  switch (name) {
    case 'read': return intl.formatMessage({ id: 'See your torrents', defaultMessage: 'See your torrents' })
    case 'add': return intl.formatMessage({ id: 'Add torrents without asking', defaultMessage: 'Add torrents without asking' })
    case 'change': return intl.formatMessage({ id: 'Pause, resume and organize torrents', defaultMessage: 'Pause, resume and organize torrents' })
    case 'remove': return intl.formatMessage({ id: 'Remove torrents', defaultMessage: 'Remove torrents' })
    case 'files': return intl.formatMessage({ id: 'Open your downloaded files', defaultMessage: 'Open your downloaded files' })
    case 'folder': return intl.formatMessage({ id: 'Move files to and from your folder', defaultMessage: 'Move files to and from your folder' })
    case 'peers': return intl.formatMessage({ id: 'See peers and trackers, set speed limits', defaultMessage: 'See peers and trackers, set speed limits' })
    case 'network': return intl.formatMessage({ id: 'See connection status', defaultMessage: 'See connection status' })
    case 'serve': return intl.formatMessage({ id: 'See your downloads and send you parts of them', defaultMessage: 'See your downloads and send you parts of them' })
  }
}

const Sheet = ({ asking, inline }: { asking: Asking, inline?: boolean }) => {
  const intl = useIntl()
  const [on, setOn] = useState<Switch[]>([])
  const done = useRef<HTMLButtonElement>(null)
  const ready = asking.asks !== null || asking.failed
  const flip = (name: Switch, value: boolean) => setOn((was) => (value ? [...was, name] : was.filter((n) => n !== name)))
  return (
    <Modal labelledBy="plugin-sheet-title" onClose={() => { void cancelAsking() }} initialFocus={done} inline={inline}>
      <div css={confirmStyle}>
        <div className="card">
          <h2 id="plugin-sheet-title" dir="auto">{asking.name}</h2>
          {asking.failed
            ? <p role="alert">{intl.formatMessage({ id: 'Not responding', defaultMessage: 'Not responding' })}</p>
            : !ready && <p role="status">{intl.formatMessage({ id: 'Connecting', defaultMessage: 'Connecting' })}</p>}
          {asking.asks?.map((name) => (
            <label key={name}>
              <input type="checkbox" checked={on.includes(name)} onChange={(event) => flip(name, event.currentTarget.checked)}/>
              {switchLabel(intl, name)}
            </label>
          ))}
          <div className="actions">
            <button type="button" onClick={() => { void cancelAsking() }}>
              {intl.formatMessage({ id: 'Cancel', defaultMessage: 'Cancel' })}
            </button>
            <button type="button" ref={done} disabled={!ready} onClick={() => { void finishAsking(on) }}>
              {intl.formatMessage({ id: 'Done#button', defaultMessage: 'Done', description: 'button' })}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

export const InstallSheet = () => {
  const intl = useIntl()
  const { asking, openPage, unanswered } = usePlugins()
  const player = usePlayerSlot()
  return (
    <>
      {player?.overlay && player.infoHash && createPortal(
        <PlayerButtons infoHash={player.infoHash} file={player.file} getTime={player.time} container={player.box}/>,
        player.overlay,
      )}
      {openPage && (player?.box
        ? createPortal(<PluginPage key={openPage.key} page={openPage} inline/>, player.box)
        : <PluginPage key={openPage.key} page={openPage}/>)}
      {asking && (player?.box && document.fullscreenElement?.contains(player.box)
        ? createPortal(<Sheet key={asking.uri} asking={asking} inline/>, player.box)
        : <Sheet key={asking.uri} asking={asking}/>)}
      {unanswered && createPortal(
        <div role="status" className="toast" css={toastStyle}>
          {intl.formatMessage({ id: '{name} is not responding', defaultMessage: '{name} is not responding' }, { name: unanswered })}
        </div>,
        document.body,
      )}
    </>
  )
}

const EngineTab = ({ client }: { client: TorrentClient }) => {
  useEffect(() => {
    let owns = false
    const offOwner = client.onOwnership((now) => {
      owns = now
      if (now) void connectInstalled()
    })
    const offAnswers = subscribeAnswers(() => { if (owns) void connectAnswered() })
    return () => { offOwner(); offAnswers() }
  }, [client])
  return null
}

/** Around every page, so that connections outlive a move between the library and Settings. */
export const PluginHost = () => {
  // renders again on each page, which may be the first to make the client
  useLocation()
  const navigate = useNavigate()
  useEffect(() => { void pluginsHere() }, [])
  useEffect(() => registerNavigator((to) => { void navigate(to) }), [navigate])
  const here = usePluginsHere()
  const client = runningTorrentClient()
  if (!here) return null
  return (
    <>
      {client && <EngineTab client={client}/>}
      <InstallSheet/>
    </>
  )
}
