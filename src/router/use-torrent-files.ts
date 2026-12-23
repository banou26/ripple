import type { SaveLocation } from '../torrent/library'
import type { Torrent } from '../torrent/types'
import type { useTorrents } from '../torrent/use-torrents'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import { isSaveCancelled, saveTorrentAsZipToDisk, saveTorrentFileToDisk } from '../torrent/save-file'
import { currentLocation, intendedLocation, moveReadiness, pendingLabel } from '../torrent/save-location'
import { copyKey, holdsChosen } from '../torrent/sync'
import { chosenFiles, leavesFilesOut } from '../torrent/types'
import { findFiles, useFolder } from '../torrent/use-folder'
import { movedNews, onFolderNews, useSavedToFolder } from './folder-work'
import { savingKey } from './torrent-cards'

type FilesContext = Pick<ReturnType<typeof useTorrents>, 'client' | 'torrents'> & {
  defaultLocation: SaveLocation
  showToast: (message: string) => void
}

/** Where each torrent's files are, in the browser's storage or in the person's folder, and saving a copy of them. */
export const useTorrentFiles = ({ client, torrents, defaultLocation, showToast }: FilesContext) => {
  const intl = useIntl()
  const [saving, setSaving] = useState<Record<string, number>>({})

  // called synchronously from the click, so showSaveFilePicker keeps the user gesture
  const onSave = useCallback((t: Torrent, fileIndex: number) => {
    const file = t.files?.[fileIndex]
    if (!file) return
    const key = savingKey(t.id, fileIndex)
    setSaving((s) => ({ ...s, [key]: 0 }))
    saveTorrentFileToDisk(client, Number(t.id), fileIndex, file.name, file.size, (f) => setSaving((s) => ({ ...s, [key]: f })))
      .catch((error) => { if (!isSaveCancelled(error)) showToast(intl.formatMessage({ id: 'Saving {name} failed', defaultMessage: 'Saving {name} failed' }, { name: file.name })) })
      .finally(() => setSaving((s) => { const { [key]: _, ...rest } = s; return rest }))
  }, [client, intl, showToast])

  const onSaveZip = useCallback((t: Torrent) => {
    const files = chosenFiles(t)
    if (!files.length) return
    const key = savingKey(t.id, -1)
    setSaving((s) => ({ ...s, [key]: 0 }))
    saveTorrentAsZipToDisk(client, Number(t.id), t.name, files, (f) => setSaving((s) => ({ ...s, [key]: f })))
      .catch((error) => { if (!isSaveCancelled(error)) showToast(intl.formatMessage({ id: 'Saving {name} failed', defaultMessage: 'Saving {name} failed' }, { name: t.name })) })
      .finally(() => setSaving((s) => { const { [key]: _, ...rest } = s; return rest }))
  }, [client, intl, showToast])

  const { supported: folderSupported, folder, permitted, asks, pick: pickFolder, allow: allowFolder } = useFolder()

  // called synchronously from the click, so the picker keeps the user gesture
  const onFindFiles = async (t: Torrent) => {
    if (!t.infoHash) return
    const found = await findFiles({ client, infoHash: t.infoHash, files: t.lost ?? [], startIn: folder })
    if (found === false) showToast(intl.formatMessage({ id: 'No matching files', defaultMessage: 'No matching files' }))
  }

  const locationOf = (t: Torrent) => ({
    intended: intendedLocation(t, defaultLocation),
    current: currentLocation(t.stats?.savePath),
  })

  // moves asked for in this tab and made by the tab running the engine, by info hash, with where each goes
  const askedRef = useRef(new Map<string, SaveLocation>())
  useEffect(() => {
    for (const t of torrents) {
      const at = currentLocation(t.stats?.savePath)
      // a row with no engine report, as every row is while an engine starts, reads browser storage
      if (!t.infoHash || !t.stats || askedRef.current.get(t.infoHash) !== at) continue
      askedRef.current.delete(t.infoHash)
      showToast(movedNews(intl, t.name, at, folder?.name ?? ''))
    }
  }, [torrents, folder, showToast, intl])

  // recorded always: a folder chosen for a torrent still downloading is acted on when it finishes
  const onSetLocation = (t: Torrent, location: SaveLocation) => {
    if (!t.infoHash) return
    client.setLocation(t.infoHash, location)
    askedRef.current.delete(t.infoHash)
    const { current } = locationOf(t)
    const readiness = moveReadiness({
      current,
      intended: location,
      complete: t.progress >= 1 && holdsChosen(t),
      folderReady: !!folder && permitted,
      leavesFilesOut: leavesFilesOut(t),
    })
    if (!readiness.move) {
      const waiting = pendingLabel(readiness, folder?.name, intl)
      if (waiting) showToast(waiting)
      return
    }
    // the tab running the engine says so once the move lands, and this one once its row reports the new place
    if (!client.owns()) askedRef.current.set(t.infoHash, location)
  }

  const savedToFolder = useSavedToFolder()
  useEffect(() => onFolderNews(showToast), [showToast])

  // moved there, which the engine's save path says without a live grant, or copied there whole: removing never deletes there
  const inFolder = (t: Torrent) => locationOf(t).current === 'folder' || (!!folder && permitted && savedToFolder.has(copyKey(t)))

  return {
    saving, onSave, onSaveZip, folderSupported, folder, permitted, asks, pickFolder, allowFolder, onFindFiles, locationOf, onSetLocation, inFolder,
  }
}
