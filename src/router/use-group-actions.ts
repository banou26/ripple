import type { useConfirm } from '../components/confirm-dialog'
import type { GroupSaveResult } from '../components/group-dialogs'
import type { GroupIcon, useGroupAppearance } from '../torrent/group-appearance'
import type { TorrentGroup } from '../torrent/groups'
import type { useTorrents } from '../torrent/use-torrents'
import type { LinkedGroup } from './group-link'

import { useCallback, useState } from 'react'
import { useIntl } from 'react-intl'

import { DEFAULT_ICON, clearGroupAppearance, saveGroupImage, setGroupIcon } from '../torrent/group-appearance'
import { createGroup, deleteGroup, putInGroup, renameGroup, takeOutOfGroup, torrentsIn } from '../torrent/groups'
import { removeFromListOrder } from '../torrent/list-order'
import { forgetSyncedThumbnails } from '../torrent/thumbnail-sync'
import { isFramed } from '../utils/framed'
import { readGroupLink } from './group-link'
import { isolated } from './torrent-format'
import { addLinkedGroup, receivable } from './use-group-view'

type GroupContext = {
  groups: readonly TorrentGroup[] | undefined
  groupIconMap: ReturnType<typeof useGroupAppearance>
  expandGroup: (groupId: string) => void
  /** Drops the filter and the search. */
  showAll: () => void
  importList: ReturnType<typeof useTorrents>['client']['importList']
  confirm: ReturnType<typeof useConfirm>['confirm']
  showToast: (message: string) => void
}

/** What a person does with groups. Its two dialogs are the page's to draw: `naming` while a group gets its name, `received` for the link of one. */
export const useGroupActions = ({ groups, groupIconMap, expandGroup, showAll, importList, confirm, showToast }: GroupContext) => {
  const intl = useIntl()
  const [naming, setNaming] = useState<{ title: string, groupId?: string, name?: string, icon?: GroupIcon, save: (result: GroupSaveResult) => void } | null>(null)
  const [received, setReceived] = useState<LinkedGroup | null>(null)

  /** Refused inside a frame, as an /add link is (see that effect). */
  const receive = useCallback((fragment: string) => {
    if (isFramed()) return
    const group = receivable(readGroupLink(fragment))
    if (group) setReceived(group)
    else showToast(intl.formatMessage({ id: 'That link could not be read', defaultMessage: 'That link could not be read' }))
  }, [showToast, intl])

  const putIn = useCallback((g: TorrentGroup, hashes: string[], put: boolean) => {
    void (put ? putInGroup : takeOutOfGroup)(g.id, hashes).then(() => showToast(put
      ? intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(g.name) })
      : intl.formatMessage({ id: 'Taken out of {name}', defaultMessage: 'Taken out of {name}' }, { name: isolated(g.name) })))
  }, [intl, showToast])
  const moveBetweenGroups = useCallback((from: TorrentGroup | undefined, to: TorrentGroup, hash: string) => {
    void (async () => {
      await putInGroup(to.id, [hash])
      if (from && from.id !== to.id) await takeOutOfGroup(from.id, [hash])
      expandGroup(to.id)
      showToast(intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(to.name) }))
    })()
  }, [expandGroup, intl, showToast])
  const newGroup = (hashes: () => string[], afterCreate?: (id: string) => Promise<void> | void) => setNaming({
    title: intl.formatMessage({ id: 'New group', defaultMessage: 'New group' }),
    save: ({ name, icon, imageFile }) => {
      const held = hashes()
      void (async () => {
        const id = await createGroup(name, held, expandGroup)
        if (!id) return
        if (imageFile) await saveGroupImage(id, imageFile)
        else if (icon.kind === 'preset') await setGroupIcon(id, icon)
        await afterCreate?.(id)
        expandGroup(id)
        // a narrowed list leaves an empty group out, and the whole one has it under Done, which may be folded
        if (!held.length) showAll()
        showToast(held.length
          ? intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(name) })
          : intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: isolated(name) }))
      })()
    },
  })
  const openEditGroup = useCallback((g: TorrentGroup) => setNaming({
    title: g.name,
    groupId: g.id,
    name: g.name,
    icon: groupIconMap.get(g.id) ?? DEFAULT_ICON,
    save: ({ name, icon, imageFile }) => {
      void (async () => {
        if (name !== g.name) await renameGroup(g.id, name)
        let staleKey: string | null = null
        if (imageFile) staleKey = (await saveGroupImage(g.id, imageFile)).previousKey
        else staleKey = await setGroupIcon(g.id, icon)
        if (staleKey) void forgetSyncedThumbnails([staleKey]).catch(() => {})
      })()
    },
  }), [groupIconMap])
  const holding = (hashes: string[]) => (groups ?? []).map((g) => {
    const held = torrentsIn(g)
    return { id: g.id, name: g.name, holds: hashes.every((hash) => held.has(hash)) }
  })
  const deleteShown = useCallback(async (g: TorrentGroup) => {
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete {name}?', defaultMessage: 'Delete {name}?' }, { name: isolated(g.name) }),
      body: intl.formatMessage({ id: 'Its torrents stay in your list.', defaultMessage: 'Its torrents stay in your list.' }),
      confirmLabel: intl.formatMessage({ id: 'Delete group', defaultMessage: 'Delete group' }),
      tone: 'danger',
    })
    if (!ok) return
    const staleKey = await clearGroupAppearance(g.id)
    if (staleKey) void forgetSyncedThumbnails([staleKey]).catch(() => {})
    await deleteGroup(g.id)
    await removeFromListOrder({ groupIds: [g.id] })
  }, [confirm, intl])
  const addReceived = (linked: LinkedGroup) => {
    setReceived(null)
    void addLinkedGroup(linked, groups ?? [], importList).then((id) => {
      // its rows are not on this device, which a remembered state such as Downloading would hide
      if (id) { showAll(); expandGroup(id) }
      showToast(intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: isolated(linked.name) }))
    }, () => showToast(intl.formatMessage({ id: 'Could not add the group', defaultMessage: 'Could not add the group' })))
  }

  return {
    naming, setNaming, received, setReceived, receive, putIn, moveBetweenGroups, newGroup, openEditGroup, holding, deleteShown, addReceived,
  }
}
