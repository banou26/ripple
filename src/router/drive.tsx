import type { TorrentClient } from '../torrent/client'
import type { Torrent } from '../torrent/types'
import type { IntlShape } from 'react-intl'

import { css } from '@emotion/react'
import { CloudCheck, CloudUpload, X } from 'lucide-react'
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from 'react'
import { useIntl } from 'react-intl'

import { hint } from '../components/hint'
import { switchTrack } from '../components/switch-track'
import { driveBackup } from '../torrent/drive-backup'
import { driveSelection, remainingFiles, savedTarget } from '../torrent/drive-files'
import { chosenFiles } from '../torrent/types'
import { EMPHASIS, TEXT_MUTED } from '../theme'
import { writePercent } from '../utils/bytes'

const useDriveView = () => useSyncExternalStore(driveBackup.subscribe, driveBackup.current)
type View = ReturnType<typeof useDriveView>
const DRIVE_NAME = 'Drive'

export const useDriveWork = (client: TorrentClient, torrents: Torrent[]) => {
  const view = useDriveView()
  useEffect(() => { driveBackup.automatic(client, torrents) }, [client, torrents, view.book])
}

const problemText = (issue: View['problem'], intl: IntlShape) => {
  switch (issue) {
    case 'full': return intl.formatMessage({ id: 'Drive is full. Free up space.', defaultMessage: 'Drive is full. Free up space.' })
    case 'signed-out': return intl.formatMessage({ id: 'Sign in to Drive.', defaultMessage: 'Sign in to Drive.' })
    case 'locked': return intl.formatMessage({ id: 'Unlock Drive.', defaultMessage: 'Unlock Drive.' })
    case 'too-large': return intl.formatMessage({ id: 'This file is too large for Drive.', defaultMessage: 'This file is too large for Drive.' })
    case 'not-allowed': return intl.formatMessage({ id: 'Allow Ripple to save to Drive.', defaultMessage: 'Allow Ripple to save to Drive.' })
    case 'unavailable': return intl.formatMessage({ id: 'Could not save to Drive. Try again.', defaultMessage: 'Could not save to Drive. Try again.' })
  }
}

export const DriveSetting = () => {
  const intl = useIntl()
  const view = useDriveView()
  return (
    <div className="folder">
      <span>{DRIVE_NAME}</span>
      <button css={switchTrack} type="button" role="switch" aria-checked={!!view.book?.automatic} disabled={view.asking} onClick={() => void driveBackup.toggle()}>
        <span className="track"/>
        {intl.formatMessage({ id: 'Save finished downloads to Drive', defaultMessage: 'Save finished downloads to Drive' })}
      </button>
      {view.problem && <p role="alert">{problemText(view.problem, intl)}</p>}
    </div>
  )
}

const saveLabel = (intl: IntlShape) => intl.formatMessage({ id: 'Save to Drive', defaultMessage: 'Save to Drive' })
const openLabel = (intl: IntlShape) => intl.formatMessage({ id: 'Open in Drive', defaultMessage: 'Open in Drive' })
const stopLabel = (intl: IntlShape) => intl.formatMessage({ id: 'Stop saving to Drive', defaultMessage: 'Stop saving to Drive' })

const actionsFor = (client: TorrentClient, view: View, intl: IntlShape) => {
  const action = (t: Torrent, index?: number) => {
    const hash = t.infoHash
    if (hash && view.jobs[hash]) return { label: stopLabel(intl), run: () => driveBackup.stop(hash), icon: X }
    const selection = driveSelection(t, index)
    if (!selection) return
    const href = savedTarget(selection, view.book?.copies[selection.hash])
    if (href) return { label: openLabel(intl), run: () => window.open(href, '_blank', 'noopener,noreferrer'), icon: CloudCheck }
    return { label: saveLabel(intl), run: () => void driveBackup.save(client, [selection]), icon: CloudUpload }
  }
  const picked = (rows: Torrent[]) => {
    const selections = rows.flatMap((t) => {
      const selection = driveSelection(t)
      if (!selection || view.jobs[selection.hash]) return []
      return remainingFiles(selection, view.book?.copies[selection.hash]).files.length ? [selection] : []
    })
    if (selections.length) return { label: saveLabel(intl), run: () => void driveBackup.save(client, selections) }
  }
  return { view, action, picked }
}

export const useDriveActions = (client: TorrentClient) => {
  const intl = useIntl()
  const view = useDriveView()
  return useMemo(() => actionsFor(client, view, intl), [client, view, intl])
}

export const DriveContext = createContext<ReturnType<typeof useDriveActions> | null>(null)

export const DriveNotice = () => {
  const intl = useIntl()
  const view = useContext(DriveContext)?.view
  if (!view) return null
  if (view.problem) return (
    <div className="storage-warning surface" role="alert">
      <strong>{problemText(view.problem, intl)}</strong>
      <button type="button" onClick={driveBackup.clear}>{intl.formatMessage({ id: 'Close', defaultMessage: 'Close' })}</button>
    </div>
  )
  if (!Object.values(view.jobs).some((job) => !job.elsewhere && job.fraction !== undefined)) return null
  return (
    <div className="storage-warning surface offline" role="status">
      <strong>{intl.formatMessage({ id: 'Saving to Drive. Keep this tab open.', defaultMessage: 'Saving to Drive. Keep this tab open.' })}</strong>
    </div>
  )
}

export const DriveFileButton = ({ t, index }: { t: Torrent, index: number }) => {
  const action = useContext(DriveContext)?.action(t, index)
  if (!action) return null
  return (
    <button type="button" onClick={action.run} aria-label={action.label} {...hint(action.label)}>
      <action.icon size={15} aria-hidden="true"/>
    </button>
  )
}

const mark = css`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  flex: none;
  min-height: 24px;
  background: transparent;
  border: none;
  color: ${TEXT_MUTED};
  font: inherit;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  text-decoration: none;
  &:hover { color: ${EMPHASIS}; }
`

export const DriveMark = ({ t, compact }: { t: Torrent, compact?: boolean }) => {
  const intl = useIntl()
  const view = useContext(DriveContext)?.view
  const hash = t.infoHash
  if (!view || !hash) return null
  const job = view.jobs[hash]
  if (job) return (
    <button css={mark} type="button" aria-label={stopLabel(intl)} {...hint(stopLabel(intl))} onClick={() => driveBackup.stop(hash)}>
      <CloudUpload size={14} aria-hidden="true"/>
      {job.fraction !== undefined && writePercent(Math.min(0.99, job.fraction))}
      <X size={14} aria-hidden="true"/>
    </button>
  )
  const copies = view.book?.copies[hash]
  if (!copies) return null
  const href = savedTarget({ hash, files: chosenFiles(t) }, copies)
  if (!href) return null
  const label = intl.formatMessage({ id: 'In Drive', defaultMessage: 'In Drive' })
  return (
    <a css={mark} href={href} target="_blank" rel="noopener noreferrer" aria-label={openLabel(intl)} {...hint(openLabel(intl))}>
      <CloudCheck size={14} aria-hidden="true"/>
      {!compact && label}
    </a>
  )
}
