import type { MenuPosition } from '../components/menu'
import type { GroupEntry } from '../torrent/group-rows'
import type { TorrentGroup } from '../torrent/groups'
import type { ListOrder, OrderKey } from '../torrent/list-order'
import type { RateLimits } from '../torrent/rate-limits'
import type { OptionGroup, TorrentOptionActions, TorrentOptionContext } from '../torrent/torrent-options'
import type { Torrent } from '../torrent/types'
import type { ShareableMagnets } from '../torrent/use-shareable-magnet'
import type { DragPayload } from './list-drag'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useIntl } from 'react-intl'
import { useNavigate, useSearchParams } from 'react-router-dom'

import { AddTorrentDialog } from '../components/add-torrent-dialog'
import { BulkBar } from '../components/bulk-actions'
import { useConfirm } from '../components/confirm-dialog'
import { CreateTorrentDialog } from '../components/create-torrent-dialog'
import { GroupLinkDialog, GroupNameDialog } from '../components/group-dialogs'
import { ListToolbar } from '../components/list-toolbar'
import { ContextMenu } from '../components/menu'
import { RateLimitDialog } from '../components/rate-limit-dialog'
import { SampleOffer } from '../components/sample-offer'
import { SetupCheckDialog } from '../components/setup-check-dialog'
import { SetupCheckOffer } from '../components/setup-check-offer'
import { ShareLinkDialog } from '../components/share-link-dialog'
import { StorageWarning } from '../components/storage-warning'
import { toastStyle } from '../components/toast'
import { TorrentOptionsDialog } from '../components/torrent-options-dialog'
import { VpnSwitch } from '../components/vpn-switch'
import { rowMenuGroups, usePlaced } from '../plugins/plugin-buttons'
import { DEFAULT_ICON, useGroupAppearance } from '../torrent/group-appearance'
import { buildLibraryEntries, cardEntryGroups, rowKey, summarizeGroup, visibleEntryTorrents } from '../torrent/group-rows'
import { torrentsIn } from '../torrent/groups'
import { copiedKey } from '../torrent/library'
import { removeFromListOrder, saveListOrder, useListOrder } from '../torrent/list-order'
import { filterCounts, NO_COLLAPSED, toggleCollapsed } from '../torrent/list-view'
import { hexInfoHash, readMagnets, sameInfoHash } from '../torrent/magnet'
import { limitNote, NO_LIMITS } from '../torrent/rate-limits'
import { onNetworkSettingsChange, readNetworkSettings, type NetworkSettings } from '../torrent/network-settings'
import { mirrorsToFolder } from '../torrent/save-location'
import { onSettingApplied, recordRateLimitsPatch, setSetting } from '../torrent/settings-sync'
import { markSetupCheckSeen, readSetupCheckSeen, shouldOfferSetupCheck } from '../torrent/setup-check'
import { storageRelief } from '../torrent/storage-relief'
import { saveSyncedTorrentFile } from '../torrent/torrent-file-sync'
import { buildTorrentOptions, removalWords } from '../torrent/torrent-options'
import { finished, onlyChosenFile, stopped } from '../torrent/types'
import { useAccount } from '../torrent/use-account'
import { useCloudBackup } from '../torrent/use-cloud-backup'
import { useCreatedSources, useCreateTorrent } from '../torrent/use-create-torrent'
import { useTakeFromPlayer } from '../torrent/use-handover'
import { usePersistentStorage } from '../torrent/use-persistent-storage'
import { useQuota } from '../torrent/use-quota'
import { useShareableMagnet, useShareableMagnets } from '../torrent/use-shareable-magnet'
import { LOW_STORAGE_BYTES, useStorageUsage } from '../torrent/use-storage-usage'
import { useThumbnailGeneration } from '../torrent/use-thumbnails'
import { ghostToTorrent, useTorrents } from '../torrent/use-torrents'
import { vpnOffAvailable } from '../torrent/vpn-setting'
import { watchHref } from '../torrent/watch'
import { useAsksForWifi } from '../torrent/wifi'
import { pickable, toPause, toResume, toStart, useBulkSelection } from './bulk-selection'
import { dropTarget } from './drop-target'
import { useFinishNotice } from './finish-notice'
import { useStoredKeys } from './folder-work'
import { MAX_LINK_TORRENTS } from './group-link'
import { ConnectionStat, DhtStat, QuotaStat, ReadoutLine, SpeedGraph, SpeedStat, StorageStat, SyncStat } from './header-stats'
import { HomeFooter } from './home-footer'
import { HomeHeader } from './home-header'
import { style } from './home-style'
import { moveEntryByStep, unarrangedLists } from './list-drag'
import { decodeMagnetParam } from './magnet-codec'
import { CardList, GroupRow, room, rowSavingKey, savingKey, TorrentRow, WIDEST_SPEEDS } from './torrent-cards'
import { TorrentDetailDock } from './torrent-detail'
import { speed } from './torrent-format'
import { TorrentTable } from './torrent-table'
import { useAddTorrent } from './use-add-torrent'
import { useGroupActions } from './use-group-actions'
import { useExpandedGroups, useGroupLink } from './use-group-view'
import { useLaunch } from './use-launch'
import { useOrderedEntries } from './use-ordered-entries'
import { usePageDrop } from './use-page-drop'
import { usePageSettings } from './use-page-settings'
import { useRates } from './use-rates'
import { useRemoval } from './use-removal'
import { useRowDrag } from './use-row-drag'
import { shareSubjectOf, useShareDialog } from './use-share-dialog'
import { useTorrentFiles } from './use-torrent-files'
import { DriveContext, DriveNotice, useDriveActions } from './drive'
import { isFramed } from '../utils/framed'

/** The search and the place in the list, kept for the visit: who comes back from a film or the settings finds the list as it was. */
const left = { input: '', top: 0 }

const Home = () => {
  const intl = useIntl()
  const rowPlugins = usePlaced('row-menu')
  const { torrents, list, listRead, inboundNow, dhtNodes, addMagnet, addTorrentFile, start, startMany, storageUnavailable, workerError, reachable, transport, sampleOffered, answerSample, client } = useTorrents()
  const { pause, resume, retry, recheck } = client
  const [input, setInput] = useState(left.input)
  useEffect(() => { left.input = input }, [input])
  const [toast, setToast] = useState<string | null>(null)
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const [firstVisit, setFirstVisit] = useState(false)
  const [setupCheckSeen, setSetupCheckSeen] = useState(readSetupCheckSeen)
  const [setupCheckOpen, setSetupCheckOpen] = useState(false)
  useEffect(() => { if (sampleOffered) setFirstVisit(true) }, [sampleOffered])
  const toastTimer = useRef<number | undefined>(undefined)
  const { confirm, confirmElement, confirmOpen } = useConfirm()
  const navigate = useNavigate()

  // Owned by the engine, which reads the limits back at startup and broadcasts them: one kept in a page would be lost once the
  // engine moves to another tab
  const [sessionLimits, setSessionLimits] = useState<RateLimits>(NO_LIMITS)
  useEffect(() => client.onRateLimits(setSessionLimits), [client])

  const [rateEdit, setRateEdit] = useState<
    { scope: 'session' | { torrent: string }, direction: 'down' | 'up' } | null
  >(null)
  const torrentsRef = useRef(torrents)
  torrentsRef.current = torrents

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 2600)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const [networkSettings, setNetworkSettings] = useState<NetworkSettings>(() => readNetworkSettings())
  useEffect(() => {
    const offChange = onNetworkSettingsChange(setNetworkSettings)
    const offApplied = onSettingApplied('networkSettings', setNetworkSettings)
    return () => { offChange(); offApplied() }
  }, [])

  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])

  useEffect(() => client.onAddFailed(showToast), [client, showToast])

  // once here, not per row: every job opens a libav worker, and one owner runs them one at a time
  useThumbnailGeneration(client)
  useFinishNotice(torrents)

  const { defaultLocation, chooseDefaultLocation, listFilter, chooseFilter, listView, chooseView, listSort, chooseSort, collapsedGroups, toggleGroup } = usePageSettings()
  const {
    listed, commitMagnet, addTorrentFiles, askAboutLink, pendingAdd, pendingFiles, chosen, setChoices, confirmAdd, cancelAdd, neverAsk,
  } = useAddTorrent({ client, list, addMagnet, addTorrentFile, defaultLocation, showToast })
  const { embedOpen, shareSubject, setShareSubject, shareMagnet, shareFiles, openEmbed, closeEmbed } = useShareDialog(showToast)

  // the add field, when what it holds adds nothing, narrows the list instead
  const adds = readMagnets(input).length > 0
  const search = adds ? '' : input.trim()
  /** A magnet waiting in the field narrows nothing, and stays there. */
  const showAll = () => {
    chooseFilter('all')
    if (search) setInput('')
  }

  const { groups, expanded: storedExpanded, toggle: toggleExpandGroup, expand: expandGroup } = useExpandedGroups()
  const groupIconMap = useGroupAppearance()
  const {
    naming, setNaming, received, setReceived, receive, putIn, moveBetweenGroups, newGroup, openEditGroup, holding, deleteShown, addReceived,
  } = useGroupActions({ groups, groupIconMap, expandGroup, showAll, importList: client.importList, confirm, showToast })
  const {
    saving, onSave, onSaveZip, folderSupported, folder, permitted, asks, pickFolder, allowFolder, onFindFiles, locationOf, onSetLocation, inFolder,
  } = useTorrentFiles({ client, torrents, defaultLocation, showToast })
  const drive = useDriveActions(client)
  const { removeRow, onRemove, onDeleteFile, onDeleteLocalFiles, onRemoveKeepingFiles, onSetKept } = useRemoval({ client, torrents, inFolder, confirm, showToast })

  // Shared by the window and the magnet field, which stops the drop, so only one of the two handlers runs. While the share
  // dialog waits for a torrent the drop is its alone, and adds nothing to the library.
  const acceptDrop = useCallback((data: DataTransfer | null) => {
    const forShareDialog = embedOpen && !shareSubject
    if (data?.files?.length) {
      if (forShareDialog) { shareFiles(data.files); return }
      void addTorrentFiles(data.files)
      return
    }
    const text = data?.getData('text') ?? ''
    if (!text.trim()) return
    if (forShareDialog) { shareMagnet(text); return }
    if (!commitMagnet(text)) showToast(intl.formatMessage({ id: 'Not a magnet link', defaultMessage: 'Not a magnet link' }))
  }, [addTorrentFiles, commitMagnet, embedOpen, shareSubject, shareFiles, shareMagnet, showToast, intl])

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // a modal makes the page inert to pointers and not to window listeners, so a paste would add a torrent behind it
      if (confirmOpen || rateEdit || pendingAdd || naming || received) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      const text = e.clipboardData?.getData('text') ?? ''
      if (readMagnets(text).length) { e.preventDefault(); commitMagnet(text) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [commitMagnet, confirmOpen, rateEdit, pendingAdd, naming, received])

  const { dragging, fieldDrag, setFieldDrag, endDrag } = usePageDrop(acceptDrop, !!pendingAdd || !!received)
  useLaunch({ listed, commitMagnet, addTorrentFiles, askAboutLink, receive })

  const onToggle = useCallback((t: Torrent) => stopped(t) ? resume(Number(t.id)) : pause(Number(t.id)), [resume, pause])

  const onStart = useCallback((t: Torrent) => { if (t.infoHash) start(t.infoHash) }, [start])

  const onDownloadAllFiles = (t: Torrent) => {
    const handle = Number(t.id)
    if (!Number.isFinite(handle)) return
    if (t.ephemeral && t.infoHash) client.setTemporary(t.infoHash, false)
    client.setPlan(handle, { wanted: undefined, firstLast: t.firstLast })
    if (stopped(t)) resume(handle)
  }

  const onRecheck = (t: Torrent) => {
    recheck(Number(t.id))
    showToast(intl.formatMessage({ id: 'Checking {name}', defaultMessage: 'Checking {name}' }, { name: t.name }))
  }

  const [menu, setMenu] = useState<{ key: string, at: MenuPosition, groupId?: string } | null>(null)
  const [optionsTarget, setOptionsTarget] = useState<{ key: string, groupId?: string } | null>(null)
  const [groupMenu, setGroupMenu] = useState<{ id: string, at: MenuPosition } | null>(null)
  const [groupOptionsId, setGroupOptionsId] = useState<string | null>(null)
  // the dialog does not close while a pass runs: only its own Cancel ends one
  const create = useCreateTorrent(client)
  const [createOpen, setCreateOpen] = useState(false)
  const closeCreate = () => {
    setCreateOpen(false)
    // a pick that has yet to become a torrent is kept, and what is over is not told again
    if (create.state.stage === 'done' || !create.state.plan) create.reset()
  }
  const { waiting: waitingSources, allow: allowSource } = useCreatedSources(client, list, torrents)

  // a second click on its row keeps it selected: the dock's own button and Escape close it
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const onSelect = useCallback((t: Torrent) => setSelectedKey(rowKey(t)), [])

  const onOptions = useCallback((t: Torrent, at: MenuPosition | null, parentGroupId?: string) => {
    setGroupMenu(null)
    setGroupOptionsId(null)
    if (at) { setOptionsTarget(null); setMenu({ key: rowKey(t), at, groupId: parentGroupId }) }
    else { setMenu(null); setOptionsTarget({ key: rowKey(t), groupId: parentGroupId }) }
  }, [])

  const onGroupOptions = useCallback((g: TorrentGroup, at: MenuPosition | null) => {
    setMenu(null)
    setOptionsTarget(null)
    if (at) { setGroupOptionsId(null); setGroupMenu({ id: g.id, at }) }
    else { setGroupMenu(null); setGroupOptionsId(g.id) }
  }, [])

  const copy = (text: string, copied: string, failed: string) => {
    navigator.clipboard.writeText(text).then(() => showToast(copied)).catch(() => showToast(failed))
  }
  const magnetsCopied = (count: number, left: number) => (left
    ? intl.formatMessage({ id: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}, {left, plural, one {{left} private torrent left out} other {{left} private torrents left out}}', defaultMessage: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}, {left, plural, one {{left} private torrent left out} other {{left} private torrents left out}}' }, { count, left })
    : intl.formatMessage({ id: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}', defaultMessage: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}' }, { count }))

  const optionActions = (t: Torrent, magnet: string | undefined | null, parentGroupId?: string): TorrentOptionActions => {
    const moveTarget: DragPayload | null = t.infoHash
      ? (parentGroupId ? { kind: 'member', groupId: parentGroupId, infoHash: t.infoHash } : { kind: 'top', key: `t:${t.infoHash}` })
      : null
    const canCustomMove = listSort.key === 'custom' && moveTarget
    const upStep = canCustomMove ? stepMoveFor(moveTarget, 'up') : null
    const downStep = canCustomMove ? stepMoveFor(moveTarget, 'down') : null
    return {
    setFlags: (flags, mask) => client.setFlags(Number(t.id), flags, mask),
    reannounce: () => {
      client.reannounce(Number(t.id))
      showToast(intl.formatMessage({ id: 'Reannouncing {name}', defaultMessage: 'Reannouncing {name}' }, { name: t.name }))
    },
    moveInQueue: (where) => client.moveInQueue(Number(t.id), where),
    copyMagnet: () => {
      if (magnet === null) { showToast(magnetsCopied(0, 1)); return }
      if (!magnet) return
      copy(
        magnet,
        intl.formatMessage({ id: 'Copied {name}\'s magnet', defaultMessage: 'Copied {name}\'s magnet' }, { name: t.name }),
        intl.formatMessage({ id: 'Could not copy the magnet', defaultMessage: 'Could not copy the magnet' }),
      )
    },
    copyName: () => copy(
      t.name,
      intl.formatMessage({ id: 'Copied {name}', defaultMessage: 'Copied {name}' }, { name: t.name }),
      intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }),
    ),
    copyInfoHash: () => {
      if (!t.infoHash) return
      copy(
        hexInfoHash(t.infoHash),
        intl.formatMessage({ id: 'Copied {name}\'s info hash', defaultMessage: 'Copied {name}\'s info hash' }, { name: t.name }),
        intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }),
      )
    },
    saveTorrentFile: () => {
      if (!t.magnet || !t.infoHash) return
      // `flushResume` makes a resume blob, to rebuild the .torrent from, for a torrent the engine has not persisted yet
      void saveSyncedTorrentFile({ infoHash: t.infoHash, magnet: t.magnet, name: t.name, flush: () => client.flushResume() })
        .then((result) => showToast(
          result === 'saved' ? intl.formatMessage({ id: 'Saved {name}.torrent', defaultMessage: 'Saved {name}.torrent' }, { name: t.name })
            : result === 'no-metadata' ? intl.formatMessage({ id: '{name} has no metadata yet', defaultMessage: '{name} has no metadata yet' }, { name: t.name })
              : intl.formatMessage({ id: 'The .torrent for {name} could not be built', defaultMessage: 'The .torrent for {name} could not be built' }, { name: t.name }),
        ))
    },
    recheck: () => onRecheck(t),
    pause: () => pause(Number(t.id)),
    resume: () => resume(Number(t.id)),
    forceStart: () => client.forceStart(Number(t.id)),
    remove: () => { void onRemoveKeepingFiles(t) },
    removeWithFiles: () => { void onRemove(t) },
    downloadAllFiles: () => onDownloadAllFiles(t),
    deleteLocalFiles: () => { void onDeleteLocalFiles(t) },
    setLocation: (location) => onSetLocation(t, location),
    setKept: (kept) => { void onSetKept(t, kept) },
    setFirstLast: (on) => client.setPlan(Number(t.id), { wanted: t.wantedFiles, firstLast: on }),
    pickFolder,
    limitRate: (direction) => setRateEdit({ scope: { torrent: rowKey(t) }, direction }),
    watch: () => { const href = watchHref(t); if (href) void navigate(href) },
    save: () => { const only = onlyChosenFile(t); if (only) onSave(t, only.index); else onSaveZip(t) },
    drive: drive.action(t),
    embed: () => { void shareSubjectOf(t).then(openEmbed) },
    retryNow: () => retry(Number(t.id)),
    start: () => { if (t.infoHash) start(t.infoHash) },
    ...(folderSupported ? { findFiles: () => { void onFindFiles(t) } } : {}),
    setInGroup: (id, on) => { const g = groups?.find((one) => one.id === id); if (g && t.infoHash) putIn(g, [t.infoHash], on) },
    newGroup: () => newGroup(() => (t.infoHash ? [t.infoHash] : [])),
    ...(upStep ? { moveUp: () => arrange(upStep) } : {}),
    ...(downStep ? { moveDown: () => arrange(downStep) } : {}),
    }
  }

  // looked up on every render rather than captured when a surface opens, which would freeze its toggles at that moment
  const rowOf = (key: string | null | undefined) => torrents.find((t) => rowKey(t) === key)
  const selectedTorrent = rowOf(selectedKey)
  const dockSaving: Record<number, number> = {}
  selectedTorrent?.files?.forEach((_, i) => {
    const at = saving[savingKey(selectedTorrent, i)]
    if (at != null) dockSaving[i] = at
  })

  const menuTorrent = rowOf(menu?.key)
  const optionsTorrent = rowOf(optionsTarget?.key)
  // one of the two is open at a time, and both offer Copy magnet, so neither opens before this is read
  const shared = useShareableMagnet(menuTorrent ?? optionsTorrent)

  // the headings and the groups alike, whose ids are never a heading's name
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(NO_COLLAPSED)
  const prevSearch = useRef('')

  const [params, setParams] = useSearchParams()

  // `?torrent=<info hash>` opens it once, as soon as it is listed: from then on the panel is the person's to close
  const applied = useRef<string | null>(null)
  const wanted = params.get('torrent')
  useEffect(() => {
    if (!wanted || applied.current === wanted) return
    const row = torrents.find((t) => sameInfoHash(t.infoHash, wanted))
    if (!row) return
    applied.current = wanted
    setSelectedKey(rowKey(row))
  }, [wanted, torrents])

  // the same torrent from the player that opened this tab, or the add dialog for the link's magnet
  useTakeFromPlayer(wanted, () => {
    const magnet = decodeMagnetParam(params)
    if (magnet) setParams((now) => { now.set('add', magnet); return now }, { replace: true })
  })

  const rateEditTorrent = rateEdit && typeof rateEdit.scope === 'object' ? rowOf(rateEdit.scope.torrent) : undefined

  const applyRateEdit = (bytesPerSecond: number) => {
    if (!rateEdit) return
    const side = rateEdit.direction === 'down' ? 'down' : 'up'
    if (rateEdit.scope === 'session') {
      client.setSessionLimits({ [side]: bytesPerSecond })
      void recordRateLimitsPatch({ [side]: bytesPerSecond }, sessionLimits)
    } else if (rateEditTorrent) client.setLimits(Number(rateEditTorrent.id), { [side]: bytesPerSecond })
    setRateEdit(null)
  }

  // read before anything updates the address, which drops the fragment, and spent once read, so a reload asks nothing again
  useEffect(() => {
    if (!params.has('group')) return
    const fragment = window.location.hash.slice(1)
    setParams(new URLSearchParams(), { replace: true })
    receive(fragment)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // the grant has to be live: a restored folder comes back without one, and what was copied there under it may be gone since
  const optionContext = (t: Torrent): TorrentOptionContext => {
    const { intended, current } = locationOf(t)
    return {
      savedToUserStorage: inFolder(t),
      intended,
      current,
      folderName: folder?.name,
      folderReady: !!folder && permitted,
      sessionLimits,
      networkSettings,
      transport,
      groups: t.infoHash ? holding([t.infoHash]) : undefined,
    }
  }

  const totalDown = torrents.reduce((n, t) => n + t.down, 0)
  const totalUp = torrents.reduce((n, t) => n + t.up, 0)
  const { history, peak, rows: rowRates } = useRates(torrents, totalDown)
  const speedRoom = room(speed, WIDEST_SPEEDS)

  // The order is held still for a moment at a time, so rows do not swap under a cursor. The stats strip keeps counting
  // `torrents`: a filter must not make it read 0 B/s while something downloads.
  const listOrder = useListOrder()
  const filterCount = filterCounts(torrents)
  const { entries, groupOf: groupOfEntry, interaction } = useOrderedEntries(
    torrents, groups ?? [], listFilter, search, listSort.key, listSort.dir, listOrder,
  )
  const listRef = useRef<HTMLElement>(null)
  const hasRows = torrents.length > 0
  // once they are drawn, which is after the first draw of the page
  useLayoutEffect(() => { if (hasRows && listRef.current) listRef.current.scrollTop = left.top }, [hasRows])
  const effectiveExpanded = useMemo(
    () => (search ? new Set(entries.flatMap((e) => (e.kind === 'group' && !searchCollapsed.has(e.group.id) ? [e.group.id] : []))) : storedExpanded),
    [search, entries, searchCollapsed, storedExpanded],
  )
  const entryGroups = cardEntryGroups(entries, listFilter, groupOfEntry)
  // a search opens every category and group without touching the saved folds, and a new query drops the folds made in the last
  if (prevSearch.current !== search) {
    prevSearch.current = search
    if (searchCollapsed.size > 0) setSearchCollapsed(NO_COLLAPSED)
  }
  const collapsed = search ? searchCollapsed : collapsedGroups
  const foldInSearch = useCallback((key: string) => setSearchCollapsed((was) => toggleCollapsed(was, key)), [])
  const onToggleExpand = search ? foldInSearch : toggleExpandGroup
  const visibleRows = useMemo(() => visibleEntryTorrents(entryGroups, collapsed, effectiveExpanded), [entryGroups, collapsed, effectiveExpanded])
  const tableBulkRows = useMemo(
    () => visibleEntryTorrents([{ group: null, rows: entries }], NO_COLLAPSED, effectiveExpanded),
    [entries, effectiveExpanded],
  )
  const bulk = useBulkSelection(listView === 'table' ? tableBulkRows : visibleRows)
  /** Read again after a confirmation: a handover while it was open gives every row a new handle. */
  const pickedNow = () => torrentsRef.current.filter((t) => pickable(t) && bulk.picked.has(t.infoHash))
  const pausePicked = () => { for (const t of toPause(pickedNow())) pause(Number(t.id)) }
  const resumePicked = () => { for (const t of toResume(pickedNow())) resume(Number(t.id)) }
  const startRows = useCallback((rows: readonly Torrent[]) => startMany(rows.flatMap((t) => (t.infoHash ? [t.infoHash] : []))), [startMany])
  const startPicked = () => startRows(toStart(pickedNow()))
  const pickedMagnets = useShareableMagnets(bulk.rows)
  const copyPicked = ({ magnets, left }: ShareableMagnets) => {
    const copied = magnetsCopied(magnets.length, left)
    if (magnets.length) copy(magnets.join('\n'), copied, intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }))
    else showToast(copied)
  }
  const removePicked = async () => {
    const ok = await confirm({
      title: intl.formatMessage({ id: '{count, plural, one {Remove {count} torrent?} other {Remove {count} torrents?}}', defaultMessage: '{count, plural, one {Remove {count} torrent?} other {Remove {count} torrents?}}' }, { count: bulk.rows.length }),
      ...removalWords(bulk.rows.filter((t) => t.state !== 'missing'), inFolder),
      tone: 'danger',
    })
    if (!ok) return
    // a row still reconnecting after a handover is sent nothing and stays ticked, so the removal does not look done
    const pickedHashesToPrune: string[] = []
    for (const t of pickedNow()) {
      if (t.infoHash) pickedHashesToPrune.push(t.infoHash)
      removeRow(t, true, false)
      bulk.toggle(t)
    }
    if (pickedHashesToPrune.length) void removeFromListOrder({ hashes: pickedHashesToPrune })
  }

  const anyPicked = bulk.rows.length > 0

  const activeGroupEntry = useMemo((): GroupEntry | undefined => {
    const gid = groupMenu?.id ?? groupOptionsId
    if (!gid) return undefined
    const g = groups?.find((one) => one.id === gid)
    if (!g) return undefined
    const held = torrentsIn(g)
    const raw = torrents.filter((t) => !!t.infoHash && held.has(t.infoHash))
    return { kind: 'group', key: `g:${g.id}`, group: g, summary: summarizeGroup(g, raw, listSort.key, listSort.dir) }
  }, [groupMenu?.id, groupOptionsId, groups, torrents, listSort.key, listSort.dir])
  const emptyMembers = useMemo<Torrent[]>(() => [], [])
  const activeGroupLink = useGroupLink(activeGroupEntry?.group.name ?? '', activeGroupEntry?.summary.members ?? emptyMembers)
  const copyGroupLink = ({ link, privateLeftOut: left }: { link: string | null, privateLeftOut: number }) => {
    if (!link) {
      showToast(intl.formatMessage({ id: 'Links hold up to {max} torrents', defaultMessage: 'Links hold up to {max} torrents' }, { max: MAX_LINK_TORRENTS }))
      return
    }
    copy(
      link,
      left
        ? intl.formatMessage({ id: '{count, plural, one {Link copied, {count} private torrent left out} other {Link copied, {count} private torrents left out}}', defaultMessage: '{count, plural, one {Link copied, {count} private torrent left out} other {Link copied, {count} private torrents left out}}' }, { count: left })
        : intl.formatMessage({ id: 'Link copied', defaultMessage: 'Link copied' }),
      intl.formatMessage({ id: 'Could not copy the link', defaultMessage: 'Could not copy the link' }),
    )
  }
  const custom = listSort.key === 'custom'
  /** The lists arranged by hand, and the others as they are `drawn`, with the rows a search or a filter hides. */
  const startOfMove = () => {
    const drawn = unarrangedLists(buildLibraryEntries({
      torrents, groups: groups ?? [], filter: 'all', searchText: '', sortKey: listSort.key, sortDir: listSort.dir, order: listOrder,
    }), listOrder)
    return { drawn, order: { ...listOrder, ...drawn, groups: { ...listOrder.groups, ...drawn.groups } } }
  }
  const stepMoveFor = (payload: DragPayload, direction: 'up' | 'down', start = startOfMove()) => {
    const topKeys = payload.kind === 'top' && listView === 'cards'
      ? entryGroups.find((c) => c.rows.some((r) => r.key === payload.key))?.rows.map((r) => r.key)
      : undefined
    return moveEntryByStep({ target: payload, direction, entries, listOrder: start.order, topKeys })
  }
  const arrange = (moved: { top: OrderKey[] } | { groupId: string, members: string[] }, { drawn } = startOfMove()) => {
    // Custom draws a list nobody arranged newest first, so one that another sort drew is saved along, or it would jump
    const others: Partial<ListOrder> = custom ? {} : drawn
    void saveListOrder('top' in moved ? { ...others, top: moved.top } : { ...others, groups: { ...others.groups, [moved.groupId]: moved } })
      // not before it is saved, or Custom draws the old order first
      .then(() => chooseSort('custom', 'asc'))
  }

  const buildGroupOptions = (entry: GroupEntry): OptionGroup[] => {
    const upStep = custom ? stepMoveFor({ kind: 'top', key: entry.key }, 'up') : null
    const downStep = custom ? stepMoveFor({ kind: 'top', key: entry.key }, 'down') : null
    return [
      {
        id: 'group',
        label: entry.group.name,
        typed: true,
        items: [
          ...(entry.summary.fetchable.length > 0 ? [{
            kind: 'action' as const,
            id: 'download-all',
            label: intl.formatMessage({ id: 'Download all', defaultMessage: 'Download all' }),
            run: () => startRows(entry.summary.fetchable),
          }] : []),
          ...(activeGroupLink?.count ? [{
            kind: 'action' as const,
            id: 'copy-link',
            label: intl.formatMessage({ id: 'Copy link', defaultMessage: 'Copy link' }),
            run: () => copyGroupLink(activeGroupLink),
          }] : []),
          {
            kind: 'action' as const,
            id: 'edit',
            label: intl.formatMessage({ id: 'Edit...', defaultMessage: 'Edit...' }),
            run: () => openEditGroup(entry.group),
          },
          {
            kind: 'action' as const,
            id: 'delete',
            label: intl.formatMessage({ id: 'Delete group', defaultMessage: 'Delete group' }),
            danger: true,
            run: () => { void deleteShown(entry.group) },
          },
        ],
      },
      ...(upStep || downStep ? [{
        id: 'list-order',
        label: intl.formatMessage({ id: 'List order', defaultMessage: 'List order' }),
        items: [
          ...(upStep ? [{ kind: 'action' as const, id: 'list-move-up', label: intl.formatMessage({ id: 'Move up', defaultMessage: 'Move up' }), run: () => arrange(upStep) }] : []),
          ...(downStep ? [{ kind: 'action' as const, id: 'list-move-down', label: intl.formatMessage({ id: 'Move down', defaultMessage: 'Move down' }), run: () => arrange(downStep) }] : []),
        ],
      }] : []),
    ]
  }

  const { dragActions, draggingKey, dropIndicator } = useRowDrag({ entries, listOrder, groups, custom, startOfMove, stepMoveFor, arrange, expandGroup, putIn, moveBetweenGroups, newGroup })

  const pickedHashes = () => pickedNow().flatMap((t) => (t.infoHash ? [t.infoHash] : []))

  const toolbar = {
    filter: listFilter, onFilter: chooseFilter,
    onNewGroup: () => newGroup(() => []),
    sortKey: listSort.key, sortDir: listSort.dir, onSort: chooseSort,
    view: listView, onView: chooseView,
    counts: filterCount,
    picked: bulk.all ? 'all' as const : anyPicked ? 'some' as const : 'none' as const,
    canPick: bulk.canPick,
    onPickAll: bulk.toggleAll,
  }
  const clearPicked = bulk.clear
  useEffect(() => {
    if (!anyPicked) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const target = e.target
      // a field, a dialog and a menu each use Escape for themselves; a box in the list does not
      if (target instanceof Element && target.closest('textarea, input:not([type="checkbox"]), [role="dialog"], [role="menu"]')) return
      // claimed, so the detail panel's own Escape leaves it open: one press does one thing
      e.preventDefault()
      clearPicked()
    }
    // capture, so this runs before the detail panel's listener on the same window
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [anyPicked, clearPicked])
  const shownUniqueCount = useMemo(() => {
    const seen = new Set<string>()
    for (const e of entries) {
      if (e.kind === 'torrent') seen.add(rowKey(e.torrent))
      else for (const m of e.summary.members) seen.add(rowKey(m))
    }
    return seen.size
  }, [entries])
  const hiddenByFilter = Math.max(0, torrents.length - shownUniqueCount)

  const hasLive = torrents.some((t) => t.state !== 'missing')
  const quota = useQuota(hasLive)
  // not for a film that is only watched, which plays on mobile data whatever they say
  const asksForWifi = useAsksForWifi() && torrents.some((t) => t.state !== 'missing' && !t.ephemeral)
  const syncState = useCloudBackup()
  const account = useAccount()
  const refused = torrents.some((t) => t.retry?.refused)
  const retrying = torrents.filter((t) => t.state === 'retrying' && !t.retry?.refused).length
  // A grant moves the limit: from 12 GB to 3.97 TB on an 8.03 TB device in Firefox (2026-09-01). `refreshKey` has the reading
  // follow at once, where the poll takes up to 30 seconds.
  const persistence = usePersistentStorage()
  const storage = useStorageUsage(`${torrents.length}:${persistence.refreshKey}`)
  const lowStorage = !!storage && storage.limitBytes - storage.usedBytes < LOW_STORAGE_BYTES
  const outOfRoom = lowStorage || refused

  const relief = storageRelief({
    supported: folderSupported,
    folderName: folder?.name,
    permitted,
    defaultLocation,
  })

  const asksFolder = !!folder && !permitted
  const stored = useStoredKeys(asksFolder)
  // One at a time. The folder new ones go to comes first, also for a torrent that finished and goes there or was never copied,
  // but not while the storage warning is up, which has the same button.
  const waitingFor = (!asksFolder || (stored && !outOfRoom)) && torrents.some((t) => {
    const { current, intended } = locationOf(t)
    return current === 'folder'
      || (stored && finished(t) && (intended === 'folder' || (mirrorsToFolder(t, current) && !stored.has(copiedKey(t.infoHash ?? '')))))
  }) ? asks[0] : undefined

  // Choosing a folder from the storage warning also makes it the default: a copy there beside the browser's would write more
  // into the storage that just ran out. Only when a folder was really picked, which `pick` reports.
  const takeRelief = async () => {
    if (relief.kind === 'choose') {
      if (await pickFolder()) chooseDefaultLocation('folder')
      return
    }
    if (relief.kind === 'allow') { await allowFolder(); return }
    // the default is the whole action: the moves run off every state tick, so finished torrents go on the next one
    if (relief.kind === 'move') chooseDefaultLocation('folder')
  }

  const hasDirectLaunch = params.has('magnet') || params.has('add') || params.has('group') || params.has('torrent') || !!pendingAdd || !!received
  const showSetupCheck = shouldOfferSetupCheck({
    listRead,
    torrentCount: torrents.length,
    firstVisit,
    seen: setupCheckSeen,
    framed: isFramed(),
    storageUnavailable,
    workerError,
    hasDirectLaunch,
  })
  const dismissSetupCheck = () => {
    markSetupCheckSeen()
    setSetupCheckSeen(true)
  }
  const openSetupCheck = () => {
    markSetupCheckSeen()
    setSetupCheckSeen(true)
    setSetupCheckOpen(true)
  }

  const target = dropTarget({
    dragging,
    overField: fieldDrag,
    shareOpen: embedOpen && !shareSubject,
  })

  const library = (
    <div css={style} data-drag={target === 'page' || undefined}>
      {/* here rather than beside the row that asks: it portals to the body, and one instance serves every caller */}
      {confirmElement}
      {/* neither opens inside a row: each sits above all of them, and only one is open at a time */}
      {menu && menuTorrent && shared && (
        <ContextMenu
          groups={[...buildTorrentOptions(menuTorrent, optionActions(menuTorrent, shared.magnet, menu.groupId), optionContext(menuTorrent)), ...rowMenuGroups(rowPlugins, menuTorrent.infoHash)]}
          at={menu.at}
          label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: menuTorrent.name })}
          onClose={() => setMenu(null)}
        />
      )}
      {optionsTorrent && shared && (
        <TorrentOptionsDialog
          title={optionsTorrent.name}
          groups={[...buildTorrentOptions(optionsTorrent, optionActions(optionsTorrent, shared.magnet, optionsTarget?.groupId), optionContext(optionsTorrent)), ...rowMenuGroups(rowPlugins, optionsTorrent.infoHash)]}
          onClose={() => setOptionsTarget(null)}
        />
      )}
      {groupMenu && activeGroupEntry && (activeGroupEntry.summary.members.length === 0 || activeGroupLink) && (
        <ContextMenu
          groups={buildGroupOptions(activeGroupEntry)}
          at={groupMenu.at}
          label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: activeGroupEntry.group.name })}
          onClose={() => setGroupMenu(null)}
        />
      )}
      {groupOptionsId && activeGroupEntry && (activeGroupEntry.summary.members.length === 0 || activeGroupLink) && (
        <TorrentOptionsDialog
          title={activeGroupEntry.group.name}
          groups={buildGroupOptions(activeGroupEntry)}
          onClose={() => setGroupOptionsId(null)}
        />
      )}
      <div className="drop"><span>{intl.formatMessage({ id: 'Drop a .torrent or a magnet link to add it', defaultMessage: 'Drop a .torrent or a magnet link to add it' })}</span></div>

      <HomeHeader
        input={input}
        setInput={setInput}
        adds={adds}
        storageUnavailable={storageUnavailable}
        commitMagnet={commitMagnet}
        addTorrentFiles={addTorrentFiles}
        dropping={target === 'field'}
        setFieldDrag={setFieldDrag}
        endDrag={endDrag}
        acceptDrop={acceptDrop}
        creates={create.supported}
        createOpen={createOpen}
        setCreateOpen={setCreateOpen}
        account={account}
        showToast={showToast}
      />

      {embedOpen && (
        <ShareLinkDialog
          torrent={shareSubject}
          dragging={target === 'share'}
          onMagnet={shareMagnet}
          onFiles={shareFiles}
          onClear={() => setShareSubject(null)}
          onClose={closeEmbed}
          onToast={showToast}
        />
      )}

      {createOpen && (
        <CreateTorrentDialog
          create={create}
          onClose={closeCreate}
          onShare={(subject) => { closeCreate(); openEmbed(subject) }}
          onToast={showToast}
        />
      )}

      {waitingSources.length > 0 && (
        <div className="storage-warning surface" role="status">
          <strong>
            {intl.formatMessage({ id: '{count, plural, one {A torrent you created needs access to its files again} other {{count} torrents you created need access to their files again}}', defaultMessage: '{count, plural, one {A torrent you created needs access to its files again} other {{count} torrents you created need access to their files again}}' }, { count: waitingSources.length })}
          </strong>
          {/* one press per source: `requestPermission` consumes the transient activation, so a loop over several folders prompts
              once and silently fails for the rest */}
          {waitingSources.map(({ entry, name }) => (
            <div className="source" role="group" aria-label={name} key={entry.infoHash}>
              <button
                type="button"
                onClick={() => {
                  void allowSource(entry.infoHash).then((ok) => {
                    if (ok) showToast(intl.formatMessage({ id: 'Sharing {name} again', defaultMessage: 'Sharing {name} again' }, { name: entry.name ?? name }))
                    else showToast(intl.formatMessage({ id: 'Ripple still cannot read {name}', defaultMessage: 'Ripple still cannot read {name}' }, { name }))
                  })
                }}
              >
                {intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name })}
              </button>
              {/* no row carries it, so this is the only way out once its files are gone */}
              <button type="button" onClick={() => { void onRemove(ghostToTorrent(entry)) }}>
                {intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' })}
              </button>
            </div>
          ))}
        </div>
      )}

      {waitingFor && (
        <div className="storage-warning surface" role="status">
          <strong>{intl.formatMessage({ id: 'Waiting for access to {folder}', defaultMessage: 'Waiting for access to {folder}' }, { folder: waitingFor.name })}</strong>
          <button type="button" onClick={() => { void allowFolder(waitingFor) }}>{intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name: waitingFor.name })}</button>
        </div>
      )}

      {storageUnavailable && (
        <div className="storage-warning surface" role="alert">
          <strong>{intl.formatMessage({ id: 'Ripple can\'t run in this window', defaultMessage: 'Ripple can\'t run in this window' })}</strong>
          <span>{intl.formatMessage({ id: 'Open Ripple in a normal window, with site storage allowed.', defaultMessage: 'Open Ripple in a normal window, with site storage allowed.' })}</span>
        </div>
      )}

      {workerError && (
        <div className="storage-warning surface" role="alert">
          <strong>{intl.formatMessage({ id: 'The download engine stopped', defaultMessage: 'The download engine stopped' })}</strong>
          <button onClick={() => window.location.reload()}>{intl.formatMessage({ id: 'Reload', defaultMessage: 'Reload' })}</button>
        </div>
      )}

      {offline && !storageUnavailable && !workerError && (
        <div className="storage-warning surface offline" role="status">
          <strong>{intl.formatMessage({ id: 'You\'re offline', defaultMessage: 'You\'re offline' })}</strong>
        </div>
      )}

      {!offline && retrying > 0 && !workerError && (
        <div className="storage-warning surface offline" role="status">
          <strong>{intl.formatMessage({ id: '{count, plural, one {A download hit a problem, retrying} other {{count} downloads hit a problem, retrying}}', defaultMessage: '{count, plural, one {A download hit a problem, retrying} other {{count} downloads hit a problem, retrying}}' }, { count: retrying })}</strong>
        </div>
      )}

      {outOfRoom && !storageUnavailable && (
        <StorageWarning
          storage={lowStorage ? storage : null}
          relief={relief}
          onAct={() => void takeRelief()}
          persist={persistence}
          onAskPersist={() => void persistence.request()}
        />
      )}

      <DriveNotice/>
      {asksForWifi && (
        <div className="storage-warning surface question" role="status">
          <strong>{intl.formatMessage({ id: 'Download only over Wi-Fi?', defaultMessage: 'Download only over Wi-Fi?' })}</strong>
          <div className="answers">
            <button type="button" onClick={() => void setSetting('waitForWifi', true)}>{intl.formatMessage({ id: 'Wait for Wi-Fi', defaultMessage: 'Wait for Wi-Fi' })}</button>
            <button type="button" onClick={() => void setSetting('waitForWifi', false)}>{intl.formatMessage({ id: 'Use mobile data', defaultMessage: 'Use mobile data' })}</button>
          </div>
        </div>
      )}

      {/* before the first torrent too, for the VPN's switch: one more header item would put the header on two rows at the
          commonest laptop widths */}
      {(torrents.length > 0 || (listRead && vpnOffAvailable())) && (
        <section className="stats surface">
          <div className="readouts">
            {torrents.length > 0 && (
              <ReadoutLine>
                <SpeedStat dir="down" big bps={totalDown} room={speedRoom} label={intl.formatMessage({ id: 'Download#a speed', defaultMessage: 'Download', description: 'a speed' })}/>
                <SpeedStat dir="up" bps={totalUp} room={speedRoom} label={intl.formatMessage({ id: 'Upload#a speed', defaultMessage: 'Upload', description: 'a speed' })}/>
                {/* its direction has to be said: `history` samples download alone, so a library that only seeds shows a flat 0 */}
                <div className="stat rate">
                  <label>{intl.formatMessage({ id: 'Peak down', defaultMessage: 'Peak down' })}</label>
                  <strong data-room={speedRoom}>{speed(peak)}</strong>
                </div>
              </ReadoutLine>
            )}
            {/* the VPN's switch first, so it is never past the end of a line that scrolls */}
            <ReadoutLine>
              <VpnSwitch reachable={reachable} transport={transport} quota={quota}/>
              {torrents.length > 0 && (
                <>
                  {/* nobody can dial in with the VPN off, and the DHT takes sockets that only FKN Desktop then gives */}
                  {(transport ?? 'relay') === 'relay' && <ConnectionStat reachable={reachable} inboundNow={inboundNow} account={account}/>}
                  {transport !== 'direct' && dhtNodes !== null && <DhtStat nodes={dhtNodes}/>}
                  {storage && <StorageStat storage={storage} low={lowStorage}/>}
                  {quota && <QuotaStat quota={quota}/>}
                  <SyncStat state={syncState}/>
                </>
              )}
            </ReadoutLine>
          </div>
          {torrents.length > 0 && <SpeedGraph history={history}/>}
        </section>
      )}

      {torrents.length > 0 && <ListToolbar {...toolbar}/>}

      <main ref={listRef} onScroll={(e) => { left.top = e.currentTarget.scrollTop }} {...interaction}>
        {sampleOffered && torrents.length === 0 && <SampleOffer onAnswer={answerSample}/>}
        {showSetupCheck && <SetupCheckOffer onRun={openSetupCheck} onDismiss={dismissSetupCheck}/>}
        {torrents.length === 0
          ? listRead && (
            <div className="empty">
              <h1>{intl.formatMessage({ id: 'Download. Stream.', defaultMessage: 'Download. Stream.' })}<br/><em>{intl.formatMessage({ id: 'In your browser.', defaultMessage: 'In your browser.' })}</em></h1>
              <div className="hints">
                <span>{intl.formatMessage({ id: 'Paste a magnet link above', defaultMessage: 'Paste a magnet link above' })}</span>
                <span>{intl.formatMessage({ id: 'Or drop a magnet or a .torrent anywhere', defaultMessage: 'Or drop a magnet or a .torrent anywhere' })}</span>
              </div>
            </div>
          )
          : entries.length === 0
            ? (
              // Not while a row is starting before the engine's first report: a remembered filter would read empty for a second
              // after every reload. A row still starting after that report may never start, and must not blank the list.
              (reachable || !torrents.some((t) => t.state === 'starting')) && <div className="empty">
                {intl.formatMessage({ id: 'Nothing matches this filter.', defaultMessage: 'Nothing matches this filter.' })}
                <div className="hints">
                  <button type="button" className="link" onClick={showAll}>
                    {intl.formatMessage({ id: 'Show everything', defaultMessage: 'Show everything' })}
                  </button>
                </div>
              </div>
            )
          : listView === 'table'
            ? (
              <TorrentTable
                entries={entries}
                expandedGroups={effectiveExpanded}
                groupIcons={groupIconMap}
                onToggleExpand={onToggleExpand}
                onGroupOptions={onGroupOptions}
                transport={transport}
                sortKey={listSort.key} sortDir={listSort.dir} onSort={chooseSort}
                selectedKey={selectedKey}
                onSelect={onSelect}
                onOptions={onOptions}
                picked={bulk.picked}
                onPick={bulk.toggle}
                draggingKey={draggingKey}
                dropIndicator={dropIndicator}
                dragActions={dragActions}
              />
            )
            : (
              <CardList
                groups={entryGroups}
                collapsed={collapsed}
                onToggleGroup={search ? foldInSearch : toggleGroup}
                row={(entry) => {
                  const renderRow = (t: Torrent, key: string, dragKey: string, parentGroupId?: string) => (
                    <TorrentRow
                      key={key}
                      t={t}
                      // its own alone: the whole map would have each chunk of one save redraw every row
                      saving={saving[rowSavingKey(t)]}
                      onToggle={onToggle}
                      onSave={onSave}
                      onSaveZip={onSaveZip}
                      onStart={onStart}
                      onOptions={onOptions}
                      selected={rowKey(t) === selectedKey}
                      onSelect={onSelect}
                      checked={!!t.infoHash && bulk.picked.has(t.infoHash)}
                      onPick={bulk.toggle}
                      savedToUserStorage={inFolder(t)}
                      rates={rowRates[t.id]}
                      transport={transport}
                      dragKey={dragKey}
                      parentGroupId={parentGroupId}
                      dropPlace={dropIndicator?.targetKey === dragKey ? dropIndicator.place : undefined}
                      isDragging={draggingKey === dragKey}
                      dragActions={dragActions}
                    />
                  )
                  if (entry.kind === 'torrent') return renderRow(entry.torrent, entry.torrent.id, entry.key)
                  const { group: g, summary } = entry
                  const expanded = effectiveExpanded.has(g.id)
                  return (
                    <GroupRow
                      key={entry.key}
                      group={g}
                      summary={summary}
                      icon={groupIconMap.get(g.id) ?? DEFAULT_ICON}
                      expanded={expanded}
                      onToggleExpand={onToggleExpand}
                      onStartMany={startRows}
                      onOptions={onGroupOptions}
                      dropPlace={dropIndicator?.targetKey === entry.key ? dropIndicator.place : undefined}
                      isDragging={draggingKey === entry.key}
                      dragActions={dragActions}
                    >
                      {expanded && summary.members.map((m) => renderRow(m, `group:${g.id}:${m.id}`, `child:${g.id}:${rowKey(m)}`, g.id))}
                    </GroupRow>
                  )
                }}
              />
            )}
        {/* said, since a remembered filter outlives its session and would leave a library missing torrents without a word */}
        {/* not while the list is empty: the empty state above offers the same way back */}
        {hiddenByFilter > 0 && entries.length > 0 && (
          <div className="hidden-note" role="status">
            {intl.formatMessage({ id: '{count, plural, one {{count} torrent hidden} other {{count} torrents hidden}}', defaultMessage: '{count, plural, one {{count} torrent hidden} other {{count} torrents hidden}}' }, { count: hiddenByFilter })}
            <button type="button" className="link" onClick={showAll}>{intl.formatMessage({ id: 'Show#verb', defaultMessage: 'Show', description: 'verb' })}</button>
          </div>
        )}
      </main>

      {anyPicked && (
        <BulkBar
          count={bulk.rows.length}
          infoHashes={pickedHashes()}
          canPause={toPause(bulk.rows).length > 0}
          canResume={toResume(bulk.rows).length > 0}
          finished={bulk.rows.every(finished)}
          canDownload={toStart(bulk.rows).length > 0}
          onDownload={startPicked}
          drive={drive.picked(bulk.rows)}
          onCopyMagnets={pickedMagnets ? () => copyPicked(pickedMagnets) : undefined}
          groups={holding(bulk.rows.map((t) => t.infoHash))}
          onGroup={(id, put) => { const g = groups?.find((one) => one.id === id); if (g) putIn(g, pickedHashes(), put) }}
          onNewGroup={() => newGroup(pickedHashes)}
          onPause={pausePicked}
          onResume={resumePicked}
          onRemove={() => { void removePicked() }}
          onClear={bulk.clear}
        />
      )}

      {selectedTorrent && (
        <TorrentDetailDock
          t={selectedTorrent}
          handle={Number.isFinite(Number(selectedTorrent.id)) ? Number(selectedTorrent.id) : null}
          saving={dockSaving}
          onSave={(i) => onSave(selectedTorrent, i)}
          onDelete={(f, bytes) => onDeleteFile(selectedTorrent, f, bytes)}
          onClose={() => setSelectedKey(null)}
        />
      )}

      {pendingAdd && (
        <AddTorrentDialog
          key={pendingAdd.infoHash}
          name={pendingAdd.name}
          from={pendingAdd.from}
          external={pendingAdd.external}
          files={pendingFiles}
          choices={chosen}
          onChoices={setChoices}
          folderName={folder?.name}
          folderReady={!!folder && permitted}
          storage={storage}
          persist={persistence}
          onAskPersist={() => void persistence.request()}
          onConfirm={confirmAdd}
          onCancel={cancelAdd}
          onNeverAsk={pendingAdd.always ? undefined : neverAsk}
        />
      )}

      {naming && (
        <GroupNameDialog
          title={naming.title}
          groupId={naming.groupId}
          name={naming.name}
          icon={naming.icon}
          onCancel={() => setNaming(null)}
          onSave={(result) => { setNaming(null); naming.save(result) }}
        />
      )}

      {received && (
        <GroupLinkDialog
          name={received.name}
          count={received.torrents.length}
          onCancel={() => setReceived(null)}
          onAdd={() => addReceived(received)}
        />
      )}

      {rateEdit && (rateEdit.scope === 'session' || rateEditTorrent) && (
        <RateLimitDialog
          direction={rateEdit.direction}
          title={rateEdit.direction === 'down'
            ? (rateEdit.scope === 'session' ? intl.formatMessage({ id: 'Total download rate limit', defaultMessage: 'Total download rate limit' }) : intl.formatMessage({ id: 'Download rate limit', defaultMessage: 'Download rate limit' }))
            : (rateEdit.scope === 'session' ? intl.formatMessage({ id: 'Total upload rate limit', defaultMessage: 'Total upload rate limit' }) : intl.formatMessage({ id: 'Upload rate limit', defaultMessage: 'Upload rate limit' }))}
          subject={rateEdit.scope === 'session'
            ? intl.formatMessage({ id: 'All torrents', defaultMessage: 'All torrents' })
            : rateEditTorrent?.name}
          value={rateEdit.scope === 'session'
            ? (rateEdit.direction === 'down' ? sessionLimits.down : sessionLimits.up)
            : (rateEdit.direction === 'down' ? rateEditTorrent?.downloadLimit : rateEditTorrent?.uploadLimit)}
          // only for a torrent, whose own limit cannot lift the session's
          note={rateEdit.scope === 'session'
            ? null
            : limitNote(
              rateEdit.direction === 'down' ? rateEditTorrent?.downloadLimit : rateEditTorrent?.uploadLimit,
              rateEdit.direction === 'down' ? sessionLimits.down : sessionLimits.up,
              intl,
            )}
          onCancel={() => setRateEdit(null)}
          onApply={applyRateEdit}
        />
      )}

      {setupCheckOpen && (
        <SetupCheckDialog
          storageUnavailable={storageUnavailable}
          onClose={() => setSetupCheckOpen(false)}
        />
      )}

      <HomeFooter sessionLimits={sessionLimits} onLimit={(direction) => setRateEdit({ scope: 'session', direction })}/>

      {toast && createPortal(<div role="status" className="toast" css={toastStyle}>{toast}</div>, document.body)}
    </div>
  )
  return <DriveContext.Provider value={drive}>{library}</DriveContext.Provider>
}

export default Home
