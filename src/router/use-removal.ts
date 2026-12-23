import type { useConfirm } from '../components/confirm-dialog'
import type { Torrent, TorrentFile } from '../torrent/types'
import type { useTorrents } from '../torrent/use-torrents'

import { useRef } from 'react'
import { useIntl } from 'react-intl'

import { removeFromListOrder } from '../torrent/list-order'
import { reclaimable } from '../torrent/list-view'
import { forgetThumbnail } from '../torrent/thumbnail-store'
import { removalWords } from '../torrent/torrent-options'
import { getHumanReadableByteString } from '../utils/bytes'
import { pickable } from './bulk-selection'
import { isolated } from './torrent-format'

type RemovalContext = Pick<ReturnType<typeof useTorrents>, 'client' | 'torrents'> & {
  /** Its files are in the person's folder, where nothing is ever deleted. */
  inFolder: (t: Torrent) => boolean
  confirm: ReturnType<typeof useConfirm>['confirm']
  showToast: (message: string) => void
}

/** What deletes something, or lets Ripple delete it later, with the question before it. `removeRow` is the deed alone. */
export const useRemoval = ({ client, torrents, inFolder, confirm, showToast }: RemovalContext) => {
  const intl = useIntl()
  const torrentsRef = useRef(torrents)
  torrentsRef.current = torrents

  // Found again by info hash after a confirmation: an engine replaced meanwhile gave every row a new handle, and the old one
  // may name another torrent
  const rowNow = (t: Torrent) => torrentsRef.current.find((row) => pickable(row) && row.infoHash === t.infoHash)

  const removeRow = (t: Torrent, deleteFiles = true, pruneOrder = true) => {
    // nothing else would collect the picture: the worker deletes only its own keys on removal
    if (t.infoHash) {
      void forgetThumbnail(t.infoHash)
      if (pruneOrder) void removeFromListOrder({ hashes: [t.infoHash] })
    }
    if (t.state === 'missing') { if (t.infoHash) client.removeMissing(t.infoHash) }
    else client.remove(Number(t.id), deleteFiles)
  }

  const onRemove = async (t: Torrent) => {
    // nothing here to delete, so it goes without a question
    if (t.state === 'missing') { removeRow(t); return }
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Remove {name}?', defaultMessage: 'Remove {name}?' }, { name: t.name }),
      ...removalWords([t], inFolder),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (now) removeRow(now)
  }

  // asked every time, never remembered: a click meant for Save beside it must not delete a file unasked
  const onDeleteFile = async (t: Torrent, f: TorrentFile, bytes: number) => {
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete {name}?', defaultMessage: 'Delete {name}?' }, { name: isolated(f.name.split('/').pop() ?? f.name) }),
      body: (!t.wantedFiles || t.wantedFiles.includes(f.index)) && inFolder(t)
        ? intl.formatMessage({ id: 'The files stay in your folder.', defaultMessage: 'The files stay in your folder.' })
        : intl.formatMessage({ id: 'This deletes the {size} already downloaded.', defaultMessage: 'This deletes the {size} already downloaded.' }, { size: getHumanReadableByteString(bytes, true) }),
      confirmLabel: intl.formatMessage({ id: 'Delete', defaultMessage: 'Delete' }),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (!now) return false
    client.deleteFile(Number(now.id), f.index)
    return true
  }

  const onDeleteLocalFiles = async (t: Torrent) => {
    if (!Number.isFinite(Number(t.id))) return
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete local files for {name}?', defaultMessage: 'Delete local files for {name}?' }, { name: t.name }),
      body: inFolder(t)
        ? intl.formatMessage({ id: 'The files stay in your folder.', defaultMessage: 'The files stay in your folder.' })
        : intl.formatMessage({ id: 'This deletes the {size} already downloaded. You can download it again later.', defaultMessage: 'This deletes the {size} already downloaded. You can download it again later.' }, { size: getHumanReadableByteString(t.downloaded ?? 0, true) }),
      confirmLabel: intl.formatMessage({ id: 'Delete local files', defaultMessage: 'Delete local files' }),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (now) client.deleteLocalFiles(Number(now.id))
  }

  // still asked, since the library entry, the resume data and the thumbnail go for good
  const onRemoveKeepingFiles = async (t: Torrent) => {
    if (t.state === 'missing') { removeRow(t); return }
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Remove {name} from the library?', defaultMessage: 'Remove {name} from the library?' }, { name: t.name }),
      body: intl.formatMessage({ id: 'The downloaded files stay, but its progress is forgotten.', defaultMessage: 'The downloaded files stay, but its progress is forgotten.' }),
      confirmLabel: intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' }),
    })
    const now = ok && rowNow(t)
    if (now) removeRow(now, false)
  }

  // Asks only before un-keeping a torrent the budget pass may then take: its files can go later, without another click or a
  // warning. For any other it changes a mark, and says nothing.
  const onSetKept = async (t: Torrent, kept: boolean) => {
    if (!t.infoHash) return
    const deletable = reclaimable(t)
    if (!kept && deletable) {
      const ok = await confirm({
        title: intl.formatMessage({ id: 'Let Ripple delete {name}?', defaultMessage: 'Let Ripple delete {name}?' }, { name: t.name }),
        body: intl.formatMessage({ id: 'Ripple may delete its files when storage runs low.', defaultMessage: 'Ripple may delete its files when storage runs low.' }),
        confirmLabel: intl.formatMessage({ id: 'Let Ripple delete it', defaultMessage: 'Let Ripple delete it' }),
      })
      if (!ok) return
    }
    client.setTemporary(t.infoHash, !kept)
    if (kept || deletable) showToast(kept
      ? intl.formatMessage({ id: '{name} is yours to keep', defaultMessage: '{name} is yours to keep' }, { name: t.name })
      : intl.formatMessage({ id: '{name} can be deleted to free space', defaultMessage: '{name} can be deleted to free space' }, { name: t.name }))
  }

  return { removeRow, onRemove, onDeleteFile, onDeleteLocalFiles, onRemoveKeepingFiles, onSetKept }
}
