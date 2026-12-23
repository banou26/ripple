import type { Torrent, TorrentFile } from '../torrent/types'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { useIntl } from 'react-intl'
import { Link, matchPath, useNavigate, useSearchParams } from 'react-router-dom'
import { FilePlus, Github, Plus, Search, Settings as Gear, SquarePen, X } from 'lucide-react'
import { hexInfoHash, magnetInfoHash, readMagnets, sameInfoHash } from '../torrent/magnet'
import { ghostToTorrent, useTorrents } from '../torrent/use-torrents'
import { onSettingApplied, recordRateLimitsPatch, setSetting } from '../torrent/settings-sync'
import { findFiles, useFolder } from '../torrent/use-folder'
import { useQuota } from '../torrent/use-quota'
import { useAccount } from '../torrent/use-account'
import { LOW_STORAGE_BYTES, useStorageUsage } from '../torrent/use-storage-usage'
import { storageRelief } from '../torrent/storage-relief'
import { usePersistentStorage } from '../torrent/use-persistent-storage'
import { StorageWarning } from '../components/storage-warning'
import { useCloudBackup } from '../torrent/use-cloud-backup'
import { isSaveCancelled, saveTorrentAsZipToDisk, saveTorrentFileToDisk } from '../torrent/save-file'
import { copyKey, holdsChosen } from '../torrent/sync'
import { describeAddRequest, namedMagnet } from './add-request'
import { AddTorrentDialog } from '../components/add-torrent-dialog'
import {
  defaultChoices, dialogEnabled, planFor, selectAll,
} from '../torrent/add-options'
import type { AddChoices } from '../torrent/add-options'
import {
  currentLocation, intendedLocation, mirrorsToFolder, moveReadiness, pendingLabel, readGlobalDefault, SAVE_LOCATION_KEY,
} from '../torrent/save-location'
import type { SaveLocation } from '../torrent/library'
import { SYNCED_FILE_CAP, copiedKey, savePathFor } from '../torrent/library'
import { RateLimitDialog } from '../components/rate-limit-dialog'
import { NO_LIMITS, formatLimit, limitNote } from '../torrent/rate-limits'
import type { RateLimits } from '../torrent/rate-limits'
import { watchHref } from '../torrent/watch'
import { forgetThumbnail } from '../torrent/thumbnail-store'
import { forgetSyncedThumbnails } from '../torrent/thumbnail-sync'
import { useThumbnailGeneration } from '../torrent/use-thumbnails'
import { useFinishNotice } from './finish-notice'
import { movedNews, onFolderNews, useSavedToFolder, useStoredKeys } from './folder-work'
import { getHumanReadableByteString } from '../utils/bytes'
import { isFramed } from '../utils/framed'
import { useConfirm } from '../components/confirm-dialog'
import { toastStyle } from '../components/toast'
import { AddFieldButtons, HeaderButtons, rowMenuGroups, usePlaced } from '../plugins/plugin-buttons'
import { registerSuggester } from '../plugins/host'
import { ShareLinkDialog } from '../components/share-link-dialog'
import { CreateTorrentDialog } from '../components/create-torrent-dialog'
import { useCreateTorrent, useCreatedSources } from '../torrent/use-create-torrent'
import { useTakeFromPlayer } from '../torrent/use-handover'
import { decodeMagnetParam } from './magnet-codec'
import { getRoutePath, getRouterRoutePath, Route } from './path'
import { hint } from '../components/hint'
import { SampleOffer } from '../components/sample-offer'
import { chosenFiles, contentFiles, finished, leavesFilesOut, onlyChosenFile, stopped } from '../torrent/types'
import { TorrentDetailDock } from './torrent-detail'
import { VpnSwitch } from '../components/vpn-switch'
import { vpnOffAvailable } from '../torrent/vpn-setting'
import { AccountWidget } from '../components/account-widget'
import { ContextMenu } from '../components/menu'
import type { MenuPosition } from '../components/menu'
import { TorrentOptionsDialog } from '../components/torrent-options-dialog'
import type { OptionGroup } from '../torrent/torrent-options'
import { dropTarget } from './drop-target'
import { speed } from './torrent-format'
import { TorrentTable } from './torrent-table'
import { useOrderedEntries } from './use-ordered-entries'
import { useRates } from './use-rates'
import {
  buildNewGroupTopOrder, canDropInto, computeDropPlace, decodeDrag, encodeDrag, moveEntryByStep, resolveDrop, ROW_DRAG_MIME,
  unarrangedLists, type DragPayload, type DropIndicator, type RowDragActions,
} from './list-drag'
import { ListToolbar } from '../components/list-toolbar'
import { BulkBar } from '../components/bulk-actions'
import { GroupLinkDialog, GroupNameDialog, type GroupSaveResult } from '../components/group-dialogs'
import { pickable, toPause, toResume, toStart, useBulkSelection } from './bulk-selection'
import { addLinkedGroup, receivable, useExpandedGroups, useGroupLink } from './use-group-view'
import { MAX_LINK_TORRENTS, readGroupLink } from './group-link'
import type { LinkedGroup } from './group-link'
import { createGroup, deleteGroup, putInGroup, renameGroup, takeOutOfGroup, torrentsIn } from '../torrent/groups'
import type { TorrentGroup } from '../torrent/groups'
import { DEFAULT_ICON, type GroupIcon, clearGroupAppearance, saveGroupImage, setGroupIcon, useGroupAppearance } from '../torrent/group-appearance'
import { removeFromListOrder, saveListOrder, useListOrder, type ListOrder, type OrderKey } from '../torrent/list-order'
import { buildLibraryEntries, cardEntryGroups, rowKey, summarizeGroup, visibleEntryTorrents, type GroupEntry } from '../torrent/group-rows'
import { LIST_GROUPS, NO_COLLAPSED, filterCounts, readCollapsed, readFilter, readSort, readView, reclaimable, toggleCollapsed } from '../torrent/list-view'
import type { CollapsedGroups, ListFilter, ListGroup, SortDir, SortKey, ViewMode } from '../torrent/list-view'
import type { ShareSubject } from '../torrent/torrent-file'
import { readMagnet, readTorrentFile } from '../torrent/torrent-file'
import { buildTorrentOptions, removalWords } from '../torrent/torrent-options'
import { knownPrivate, shareableMagnet } from '../torrent/torrent-export'
import { keepSyncedTorrentFile, saveSyncedTorrentFile } from '../torrent/torrent-file-sync'
import { useShareableMagnet, useShareableMagnets } from '../torrent/use-shareable-magnet'
import type { TorrentOptionActions, TorrentOptionContext } from '../torrent/torrent-options'
import type { ShareableMagnets } from '../torrent/use-shareable-magnet'
import { FIELD_FLOOR, CREATE_WORDS_MIN, style } from './home-style'
import { QuotaStat, StorageStat, SyncStat, ConnectionStat, DhtStat, SpeedStat, SpeedGraph, ReadoutLine } from './header-stats'
import { savingKey, rowSavingKey, WIDEST_SPEEDS, room, TorrentRow, GroupRow, CardList } from './torrent-cards'

// a brand and a build, the same in every language
const WORDMARK = 'Ripple'
const GITHUB = 'GitHub'
const REPOSITORY = 'https://github.com/banou26/ripple'
const LOGO = new URL('../assets/logo.svg', import.meta.url).href
const BUILD = `v${__APP_VERSION__} · ${__COMMIT_HASH__.slice(0, 7)}`

/**
 * U+2068 and U+2069 around a group's name, so a right-to-left name keeps the sentence in order and a U+202E in a name
 * someone sent turns only the name.
 */
const isolated = (name: string) => `\u2068${name}\u2069`

/**
 * Files are a .torrent, and `text/uri-list` is a link dragged from another page, as a magnet is. A text selection carries
 * neither. This decides only the highlight: a magnet dragged as bare text still drops.
 */
const droppable = (data: DataTransfer | null): boolean => {
  const types = data?.types
  if (!types) return false
  return [...types].some((t) => t === 'Files' || t === 'text/uri-list')
}

type AddOutcome = 'added' | 'declined' | 'already' | 'failed'

type PendingAdd = {
  /** A .torrent has none: one made from it can carry a private key, and the library is synced. */
  magnet?: string
  infoHash: string
  name: string
  external: boolean
  from: string | null
  bytes?: Uint8Array
  files?: { name: string, size: number, index: number }[]
  settle?: (outcome: AddOutcome) => void
}

type QueuedMagnet = Pick<PendingAdd, 'external' | 'from' | 'settle'> & { magnet: string }

const WORDLESS = `(width < ${CREATE_WORDS_MIN}px)`

const onWordlessChange = (changed: () => void) => {
  const query = matchMedia(WORDLESS)
  query.addEventListener('change', changed)
  return () => query.removeEventListener('change', changed)
}

/** Keeps the focus where it is through a press, so the add field neither folds nor unfolds under a button in it. */
const keepFocus = (e: ReactMouseEvent) => e.preventDefault()

const Home = () => {
  const intl = useIntl()
  const wordless = useSyncExternalStore(onWordlessChange, () => matchMedia(WORDLESS).matches)
  const rowPlugins = usePlaced('row-menu')
  const { torrents, list, inboundNow, dhtNodes, addMagnet, addTorrentFile, start, startMany, storageUnavailable, workerError, reachable, transport, sampleOffered, answerSample, client } = useTorrents()
  const { pause, resume, retry, recheck, remove, removeMissing } = client
  const [input, setInput] = useState('')
  const [toast, setToast] = useState<string | null>(null)
  const [saving, setSaving] = useState<Record<string, number>>({})
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const toastTimer = useRef<number | undefined>(undefined)
  const { confirm, confirmElement, confirmOpen } = useConfirm()
  const navigate = useNavigate()

  const fieldRef = useRef<HTMLInputElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  // A phone's field unfolds while it or one of its buttons has the focus. Read from the document rather than from the form's
  // blur, which also fires when the window loses the focus, as the file picker opening does.
  const [searching, setSearching] = useState(false)
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false)
  useEffect(() => {
    const read = () => setSearching(!!formRef.current?.contains(document.activeElement))
    document.addEventListener('focusin', read)
    document.addEventListener('focusout', read)
    return () => {
      document.removeEventListener('focusin', read)
      document.removeEventListener('focusout', read)
    }
  }, [])
  // Measured on the form, since the account's width decides its room as much as the window's. Folding moves nothing in the
  // row, so the measure holds in every state.
  const [folded, setFolded] = useState(false)
  useLayoutEffect(() => {
    const form = formRef.current
    if (!form) return
    const read = () => setFolded(form.getBoundingClientRect().width < FIELD_FLOOR)
    read()
    const observer = new ResizeObserver(read)
    observer.observe(form)
    return () => observer.disconnect()
  }, [])
  const [embedOpen, setEmbedOpen] = useState(false)
  const [shareSubject, setShareSubject] = useState<ShareSubject | null>(null)

  // Owned by the engine, which reads the limits back at startup and broadcasts them: one kept in a page would be lost once the
  // engine moves to another tab
  const [sessionLimits, setSessionLimits] = useState<RateLimits>(NO_LIMITS)
  useEffect(() => client.onRateLimits(setSessionLimits), [client])

  // up here with `naming` and `received`, since the paste listener below stands down while one of them is open
  const [rateEdit, setRateEdit] = useState<
    { scope: 'session' | { torrent: string }, direction: 'down' | 'up' } | null
  >(null)
  const [naming, setNaming] = useState<{ title: string, groupId?: string, name?: string, icon?: GroupIcon, save: (result: GroupSaveResult) => void } | null>(null)
  const [received, setReceived] = useState<LinkedGroup | null>(null)
  const torrentsRef = useRef(torrents)
  torrentsRef.current = torrents
  const listRef = useRef(list)
  listRef.current = list
  // before the engine's first list nothing can tell whether a link's torrent is already here
  const [listed, setListed] = useState(false)
  useEffect(() => client.onList(() => setListed(true)), [client])
  /** The library's entry of a torrent, not its row, which does not say it is temporary while it starts. */
  const entryOf = useCallback((infoHash: string | null) => listRef.current.find((e) => sameInfoHash(e.infoHash, infoHash)), [])
  /** In the library to stay, on this device or not. */
  const isKept = useCallback((infoHash: string | null) => {
    const entry = entryOf(infoHash)
    return !!entry && !entry.ephemeral
  }, [entryOf])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 2600)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  /** Refused inside a frame, as an /add link is (see that effect). */
  const receive = useCallback((fragment: string) => {
    if (isFramed()) return
    const group = receivable(readGroupLink(fragment))
    if (group) setReceived(group)
    else showToast(intl.formatMessage({ id: 'That link could not be read', defaultMessage: 'That link could not be read' }))
  }, [showToast, intl])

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

  const [addDialog, setAddDialog] = useState(() => dialogEnabled((k) => localStorage.getItem(k)))
  const chooseAddDialog = (on: boolean) => {
    setAddDialog(on)
    void setSetting('addDialog', on)
  }

  const [pendingAdd, setPendingAdd] = useState<PendingAdd | null>(null)
  const pendingRef = useRef(pendingAdd)
  pendingRef.current = pendingAdd
  /** What the person changed in the dialog, null while that is nothing. */
  const [choices, setChoices] = useState<AddChoices | null>(null)

  const beginAdd = useCallback((magnet: string, external: boolean, from: string | null = null, settle?: (outcome: AddOutcome) => void): boolean => {
    const request = describeAddRequest({ magnet })
    if (!request.ok) { showToast(request.problem); return false }
    const entry = entryOf(request.infoHash)
    if (entry && !entry.ephemeral && (settle || entry.started !== false)) {
      if (settle) settle('already')
      else showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return false
    }
    const next: PendingAdd = { magnet: request.magnet, infoHash: entry?.infoHash ?? request.infoHash, name: request.name, external, from, settle }
    pendingRef.current = next
    setPendingAdd(next)
    setChoices(null)
    return true
  }, [entryOf, showToast, intl])

  // the magnets and .torrent files still to ask about, after the one the dialog shows
  const addQueue = useRef<(QueuedMagnet | PendingAdd)[]>([])
  const askNext = useCallback(() => {
    for (let next = addQueue.current.shift(); next; next = addQueue.current.shift()) {
      if ('infoHash' in next) {
        if (next.settle && isKept(next.infoHash)) {
          next.settle('already')
          continue
        }
        pendingRef.current = next
        setPendingAdd(next)
        setChoices(null)
        return
      }
      if (beginAdd(next.magnet, next.external, next.from, next.settle)) return
    }
  }, [beginAdd, isKept])

  const commitMagnet = useCallback((raw: string): boolean => {
    const magnets = readMagnets(raw)
    if (!magnets.length) return false
    // Re-adding would start the download, and a synced "Files missing" torrent starts only from its own Download button
    const fresh = magnets.filter((m) => !isKept(magnetInfoHash(m)))
    if (!fresh.length) {
      showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return true
    }
    if (addDialog) {
      addQueue.current.push(...fresh.map((magnet) => ({ magnet, external: false, from: null })))
      if (!pendingRef.current) askNext()
      return true
    }
    for (const magnet of fresh) addMagnet(magnet)
    showToast(fresh.length === 1
      ? intl.formatMessage({ id: 'Magnet added', defaultMessage: 'Magnet added' })
      : intl.formatMessage({ id: '{count, plural, one {{count} magnet added} other {{count} magnets added}}', defaultMessage: '{count, plural, one {{count} magnet added} other {{count} magnets added}}' }, { count: fresh.length }))
    return true
  }, [addMagnet, showToast, addDialog, askNext, isKept, intl])

  const addTorrentFiles = useCallback(async (files: Iterable<File>) => {
    const all = [...files]
    const torrents = all.filter((file) => /\.torrent$/i.test(file.name))
    // said, since a drop that reports nothing looks like one the page never received
    if (!torrents.length) {
      if (all.length) {
        showToast(all.length === 1
          ? intl.formatMessage({ id: 'That is not a .torrent file', defaultMessage: 'That is not a .torrent file' })
          : intl.formatMessage({ id: 'No .torrent file in what you dropped', defaultMessage: 'No .torrent file in what you dropped' }))
      }
      return
    }
    for (const file of torrents) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const read = await readTorrentFile(bytes)
      const ih = read && magnetInfoHash(read.magnet)
      const entry = entryOf(ih)
      // a private torrent that is not on this device needs this file, and its Download asks for it. One made here has no Download
      const wantsFile = entry?.private && entry.started === false && entry.saveTo !== 'source'
      if (isKept(ih) && !wantsFile) {
        showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
        continue
      }
      if (addDialog && read?.files && ih) {
        addQueue.current.push({ infoHash: ih, name: read.name, external: false, from: null, bytes, files: read.files })
        continue
      }
      addTorrentFile(bytes, { savePath: savePathFor(ih) })
      showToast(intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: file.name }))
    }
    if (!pendingRef.current) askNext()
  }, [addTorrentFile, showToast, addDialog, askNext, entryOf, isKept, intl])

  // The share dialog's two inputs are read in the page and never added: a person after a link did not ask for a download
  const shareMagnet = useCallback((raw: string) => {
    const subject = readMagnet(raw)
    if (!subject) { showToast(intl.formatMessage({ id: 'Not a magnet link', defaultMessage: 'Not a magnet link' })); return }
    setShareSubject(subject)
  }, [showToast, intl])

  const shareFiles = useCallback((files: Iterable<File>) => {
    const torrent = [...files].find((file) => /\.torrent$/i.test(file.name))
    if (!torrent) { showToast(intl.formatMessage({ id: 'That is not a .torrent file', defaultMessage: 'That is not a .torrent file' })); return }
    void (async () => {
      const subject = await readTorrentFile(new Uint8Array(await torrent.arrayBuffer()))
      if (!subject) { showToast(intl.formatMessage({ id: 'That .torrent could not be read', defaultMessage: 'That .torrent could not be read' })); return }
      setShareSubject(subject)
    })()
  }, [showToast, intl])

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

  const openEmbed = useCallback((subject: ShareSubject | null) => {
    setShareSubject(subject)
    setEmbedOpen(true)
  }, [])

  const closeEmbed = useCallback(() => {
    setShareSubject(null)
    setEmbedOpen(false)
  }, [])

  const subjectOf = useCallback(async (t: Torrent): Promise<ShareSubject> => {
    // a row no engine runs has the list its library entry kept, cut at this many: a choice made in it would leave out the rest
    const cut = (t.state === 'missing' || t.state === 'starting') && t.files?.length === SYNCED_FILE_CAP
    const files = cut ? undefined : t.files
    return {
      magnet: (await shareableMagnet(t)) ?? '',
      name: t.name,
      size: t.size,
      // no pads, which a share link would offer to watch. The dialog names files by their ENGINE index, never their position.
      files: files ? contentFiles(files).map((f) => ({ name: f.name, size: f.size, index: f.index })) : null,
      // not the length: the list a library entry kept has no pads
      fileCount: (files?.at(-1)?.index ?? -1) + 1,
      private: t.private === true || await knownPrivate(t.infoHash),
    }
  }, [])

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

  // dragenter/dragleave fire per element, so a depth counter keeps the overlay from flickering while the drag crosses children
  const [dragging, setDragging] = useState(false)
  // a ref, since the magnet field has to clear it too: it stops the drop, so the window's listener never runs
  const dragDepth = useRef(0)
  // no depth counter for the field: an <input> is void, so its dragenter/dragleave cannot nest
  const [fieldDrag, setFieldDrag] = useState(false)
  const endDrag = useCallback(() => { dragDepth.current = 0; setDragging(false); setFieldDrag(false) }, [])
  useEffect(() => {
    const asking = pendingAdd || received
    const onDragEnter = (e: DragEvent) => {
      if (asking || !droppable(e.dataTransfer)) return
      if (++dragDepth.current === 1) setDragging(true)
    }
    const onDragLeave = (e: DragEvent) => {
      if (!droppable(e.dataTransfer)) return
      if (--dragDepth.current <= 0) endDrag()
    }
    const onDragOver = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      endDrag()
      if (!asking) acceptDrop(e.dataTransfer)
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    // `dragleave` does not fire for a drag cancelled with Escape, dropped on another window or ended outside the viewport
    window.addEventListener('dragend', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragend', endDrag)
      window.removeEventListener('blur', endDrag)
      window.removeEventListener('drop', onDrop)
    }
  }, [acceptDrop, endDrag, pendingAdd, received])

  useEffect(() => {
    if (!listed) return
    // a launch's address is read as the router reads a path, so /Add and /add/ are /add, as they are in a tab
    const at = (route: Route, url: URL) => matchPath(getRouterRoutePath(route), url.pathname)
    const addFromLaunchUrl = (rawUrl: string | undefined) => {
      if (!rawUrl) return
      try {
        const url = new URL(rawUrl, window.location.origin)
        const magnet = at(Route.HOME, url) && url.searchParams.get('magnet')
        if (magnet) commitMagnet(magnet)
      } catch {}
    }
    // asks first, as a tab does for the same address; the launch does not say which site sent it
    const askAboutLaunchedLink = (rawUrl: string | undefined): boolean => {
      if (!rawUrl) return false
      try {
        const url = new URL(rawUrl, window.location.origin)
        if (url.hash && (at(Route.ADD, url) ? !url.searchParams.has('magnet') : at(Route.HOME, url) && url.searchParams.has('group'))) {
          receive(url.hash.slice(1))
          return true
        }
        const magnet = at(Route.ADD, url)
          ? namedMagnet(url.searchParams.get('magnet') ?? '', url.searchParams.get('name'))
          : at(Route.HOME, url) && url.searchParams.get('add')
        if (!magnet) return false
        addQueue.current.push({ magnet, external: true, from: null })
        if (!pendingRef.current) askNext()
        return true
      } catch { return false }
    }

    // protocol-handler launches arrive as /?magnet=..., and never in a frame, whose page wrote the address
    if (!isFramed()) addFromLaunchUrl(window.location.href)
    // left in place, a removed torrent would come back on the next reload, and the list sync would send it to every device
    if (window.location.search.includes('magnet=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.hash)
    }

    const queue = window.launchQueue
    if (!queue) return
    try {
      queue.setConsumer(async (params: LaunchParams) => {
        if (!askAboutLaunchedLink(params.targetURL)) addFromLaunchUrl(params.targetURL)
        if (params.files?.length) {
          const files = await Promise.all(params.files.map((handle) => handle.getFile()))
          await addTorrentFiles(files)
        }
      })
    } catch {}
  }, [listed, addTorrentFiles, askNext, commitMagnet, receive])

  const onToggle = useCallback((t: Torrent) => stopped(t) ? resume(Number(t.id)) : pause(Number(t.id)), [resume, pause])

  const onStart = useCallback((t: Torrent) => { if (t.infoHash) start(t.infoHash) }, [start])

  // Found again by info hash after a confirmation: an engine replaced meanwhile gave every row a new handle, and the old one
  // may name another torrent
  const rowNow = (t: Torrent) => torrentsRef.current.find((row) => pickable(row) && row.infoHash === t.infoHash)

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

  const onDownloadAllFiles = (t: Torrent) => {
    const handle = Number(t.id)
    if (!Number.isFinite(handle)) return
    if (t.ephemeral && t.infoHash) client.setTemporary(t.infoHash, false)
    client.setPlan(handle, { wanted: undefined, firstLast: t.firstLast })
    if (stopped(t)) resume(handle)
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

  const removeRow = (t: Torrent, deleteFiles = true, pruneOrder = true) => {
    // nothing else would collect the picture: the worker deletes only its own keys on removal
    if (t.infoHash) {
      void forgetThumbnail(t.infoHash)
      if (pruneOrder) void removeFromListOrder({ hashes: [t.infoHash] })
    }
    if (t.state === 'missing') { if (t.infoHash) removeMissing(t.infoHash) }
    else remove(Number(t.id), deleteFiles)
  }

  const onRecheck = (t: Torrent) => {
    recheck(Number(t.id))
    showToast(intl.formatMessage({ id: 'Checking {name}', defaultMessage: 'Checking {name}' }, { name: t.name }))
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


  const [menu, setMenu] = useState<{ key: string, at: MenuPosition, groupId?: string } | null>(null)
  const [optionsTarget, setOptionsTarget] = useState<{ key: string, groupId?: string } | null>(null)
  const [groupMenu, setGroupMenu] = useState<{ id: string, at: MenuPosition } | null>(null)
  const [groupOptionsId, setGroupOptionsId] = useState<string | null>(null)
  // the dialog does not close while a pass runs: only its own Cancel ends one
  const create = useCreateTorrent(client)
  const [createOpen, setCreateOpen] = useState(false)
  const closeCreate = useCallback(() => setCreateOpen(false), [])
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
    embed: () => { void subjectOf(t).then(openEmbed) },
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
    const at = saving[savingKey(selectedTorrent.id, i)]
    if (at != null) dockSaving[i] = at
  })

  const menuTorrent = rowOf(menu?.key)
  const optionsTorrent = rowOf(optionsTarget?.key)
  // one of the two is open at a time, and both offer Copy magnet, so neither opens before this is read
  const shared = useShareableMagnet(menuTorrent ?? optionsTorrent)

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

  // a torrent headed for the folder still lands in browser storage first, and moves when it finishes
  const [defaultLocation, setDefaultLocation] = useState<SaveLocation>(() => {
    try { return readGlobalDefault((k) => localStorage.getItem(k)) } catch { return 'browser' }
  })
  const [listFilter, setListFilter] = useState<ListFilter>(() => readFilter((k) => localStorage.getItem(k)))
  const [listView, setListView] = useState<ViewMode>(() => readView((k) => localStorage.getItem(k)))
  const [listSort, setListSort] = useState(() => readSort((k) => localStorage.getItem(k)))
  const [collapsedGroups, setCollapsedGroups] = useState<CollapsedGroups>(() => readCollapsed((k) => localStorage.getItem(k)))
  // the headings and the groups alike, whose ids are never a heading's name
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(NO_COLLAPSED)
  const prevSearch = useRef('')

  const chooseFilter = (filter: ListFilter) => {
    setListFilter(filter)
    void setSetting('listFilter', filter)
  }
  const chooseView = (view: ViewMode) => {
    setListView(view)
    void setSetting('listView', view)
  }
  const chooseSort = (key: SortKey, dir: SortDir) => {
    setListSort({ key, dir })
    void setSetting('listSort', { key, dir })
  }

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

  const chooseDefaultLocation = (location: SaveLocation) => {
    setDefaultLocation(location)
    if (location === 'browser' || location === 'folder') void setSetting('saveLocation', location)
  }
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      // a null key is the whole storage cleared
      if (event.key !== SAVE_LOCATION_KEY && event.key !== null) return
      try { setDefaultLocation(readGlobalDefault((k) => localStorage.getItem(k))) } catch {}
    }
    window.addEventListener('storage', changed)
    const offAdd = onSettingApplied('addDialog', setAddDialog)
    const offLoc = onSettingApplied('saveLocation', setDefaultLocation)
    const offFilter = onSettingApplied('listFilter', setListFilter)
    const offView = onSettingApplied('listView', setListView)
    const offSort = onSettingApplied('listSort', setListSort)
    const offCollapsed = onSettingApplied('listCollapsed', (groups) => setCollapsedGroups(new Set(groups)))
    return () => {
      window.removeEventListener('storage', changed)
      offAdd(); offLoc(); offFilter(); offView(); offSort(); offCollapsed()
    }
  }, [])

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

  const savedToFolder = useSavedToFolder()
  useEffect(() => onFolderNews(showToast), [showToast])

  // The person's own adds ask only where the setting says so, a link from another site always. Nothing is added before the
  // answer, so turning it down undoes nothing.
  const pendingFiles = pendingAdd?.files ?? []
  const chosen = choices ?? defaultChoices({ files: pendingFiles, location: defaultLocation })

  const closeAdd = useCallback((outcome: AddOutcome) => {
    // this answer is for its copies still waiting too: an Add has not reached the list yet, so one would be asked again
    const current = pendingRef.current
    const answered = current?.infoHash
    current?.settle?.(outcome)
    const remaining: (QueuedMagnet | PendingAdd)[] = []
    for (const next of addQueue.current) {
      const ih = 'infoHash' in next ? next.infoHash : magnetInfoHash(next.magnet)
      if (sameInfoHash(ih, answered)) next.settle?.(outcome)
      else remaining.push(next)
    }
    addQueue.current = remaining
    pendingRef.current = null
    setPendingAdd(null)
    setChoices(null)
    // the link is spent once it has been answered, so a reload does not ask again
    if (params.get('add')) setParams(new URLSearchParams(), { replace: true })
    askNext()
  }, [params, setParams, askNext])
  // by a ref, or a link that arrives while the dialog asks has the engine asked again
  const closeAddRef = useRef(closeAdd)
  closeAddRef.current = closeAdd

  useEffect(() => {
    const { magnet, infoHash, bytes: known } = pendingAdd ?? {}
    if (!pendingAdd || !magnet || !infoHash || known) return
    const asking = new AbortController()
    void (async () => {
      // as Download does: the account may have the .torrent of a row not on this device, which a private or rare one needs
      if (entryOf(infoHash)?.started === false) await keepSyncedTorrentFile(infoHash)
      const bytes = await client.readMagnet(magnet, asking.signal)
      const files = bytes && (await readTorrentFile(bytes))?.files
      if (asking.signal.aborted) return
      if (!bytes || !files) { closeAddRef.current('failed'); return }
      setPendingAdd({ ...pendingAdd, bytes, files })
      // changed while the list was loading, which says nothing of the files
      setChoices((given) => given && selectAll(given, files))
    })()
    return () => asking.abort()
  }, [pendingAdd, client, entryOf])

  const cancelAdd = useCallback(() => {
    if (pendingAdd && pendingRef.current === pendingAdd) closeAdd('declined')
  }, [pendingAdd, closeAdd])

  const confirmAdd = () => {
    if (!pendingAdd?.bytes || pendingRef.current !== pendingAdd) return
    // the engine has nothing of it yet, or has it for a player alone, so the answers go with the add
    addTorrentFile(pendingAdd.bytes, {
      magnet: pendingAdd.magnet, savePath: savePathFor(pendingAdd.infoHash), ...planFor(chosen, pendingFiles),
      // left at the default it is no choice, and follows a default chosen later
      saveTo: chosen.location === defaultLocation ? undefined : chosen.location,
      sequential: chosen.sequential, paused: !chosen.start, top: chosen.topOfQueue,
    })
    showToast(chosen.start
      ? intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: pendingAdd.name })
      : intl.formatMessage({ id: '{name} added, paused', defaultMessage: '{name} added, paused' }, { name: pendingAdd.name }))
    closeAdd('added')
  }

  const askNextRef = useRef(askNext)
  askNextRef.current = askNext
  useEffect(() => {
    const unregister = registerSuggester((proposal) => new Promise((resolve) => {
      if (isKept(proposal.infoHash)) {
        resolve({ infoHash: proposal.infoHash, outcome: 'already' })
        return
      }
      const settle = (outcome: AddOutcome) => resolve({ infoHash: proposal.infoHash, outcome })
      addQueue.current.push(proposal.bytes
        ? { infoHash: proposal.infoHash, name: proposal.name, external: true, from: proposal.from, bytes: proposal.bytes, files: proposal.files, settle }
        : { magnet: proposal.magnet, external: true, from: proposal.from, settle })
      if (!pendingRef.current) askNextRef.current()
    }))
    return () => {
      unregister()
      pendingRef.current?.settle?.('declined')
      for (const next of addQueue.current.splice(0)) next.settle?.('declined')
    }
  }, [isKept])

  // Refused inside a frame: a page can put an invisible one under the visitor's cursor, and nothing drawn inside it helps,
  // since the page around it chooses what is visible
  useEffect(() => {
    const magnet = params.get('add')
    if (!magnet) return
    if (isFramed()) { setParams(new URLSearchParams(), { replace: true }); return }
    if (!listed) return
    let from: string | null = null
    try { from = document.referrer ? new URL(document.referrer).origin : null } catch { from = null }
    if (from === window.location.origin) from = null
    addQueue.current.push({ magnet, external: true, from })
    if (!pendingRef.current) askNext()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.get('add'), listed])

  // read before anything updates the address, which drops the fragment, and spent once read, so a reload asks nothing again
  useEffect(() => {
    if (!params.has('group')) return
    const fragment = window.location.hash.slice(1)
    setParams(new URLSearchParams(), { replace: true })
    receive(fragment)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // moved there, which the engine's save path says without a live grant, or copied there whole: removing never deletes there
  const inFolder = (t: Torrent) => locationOf(t).current === 'folder' || (!!folder && permitted && savedToFolder.has(copyKey(t)))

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
  const { groups, expanded: storedExpanded, toggle: toggleExpandGroup, expand: expandGroup } = useExpandedGroups()
  const groupIconMap = useGroupAppearance()
  const listOrder = useListOrder()
  const filterCount = filterCounts(torrents)
  // the add field, when what it holds adds nothing, narrows the list instead
  const adds = readMagnets(input).length > 0
  const search = adds ? '' : input.trim()
  /** A magnet waiting in the field narrows nothing, and stays there. */
  const showAll = () => {
    chooseFilter('all')
    if (search) setInput('')
  }
  const { entries, groupOf: groupOfEntry, interaction } = useOrderedEntries(
    torrents, groups ?? [], listFilter, search, listSort.key, listSort.dir, listOrder,
  )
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
  const toggleGroup = useCallback((group: ListGroup) => {
    const next = toggleCollapsed(collapsedGroups, group)
    setCollapsedGroups(next)
    void setSetting('listCollapsed', LIST_GROUPS.filter((g) => next.has(g)))
  }, [collapsedGroups])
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
    void addLinkedGroup(linked, groups ?? [], client.importList).then((id) => {
      // its rows are not on this device, which a remembered state such as Downloading would hide
      if (id) { showAll(); expandGroup(id) }
      showToast(intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: isolated(linked.name) }))
    }, () => showToast(intl.formatMessage({ id: 'Could not add the group', defaultMessage: 'Could not add the group' })))
  }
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

  const activeDragRef = useRef<{ payload: DragPayload, key: string } | null>(null)
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator>(null)
  const dragCtxRef = useRef({ entries, listOrder, groups, custom, startOfMove, stepMoveFor, arrange, expandGroup, putIn, moveBetweenGroups, newGroup })
  dragCtxRef.current = { entries, listOrder, groups, custom, startOfMove, stepMoveFor, arrange, expandGroup, putIn, moveBetweenGroups, newGroup }

  const dragActions = useMemo<RowDragActions>(() => ({
    onStart: (payload, key, e) => {
      activeDragRef.current = { payload, key }
      setDraggingKey(key)
      setDropIndicator(null)
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(ROW_DRAG_MIME, encodeDrag(payload))
      }
    },
    onEnd: () => {
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)
    },
    onOver: (targetKey, allowInto, e) => {
      const active = activeDragRef.current
      const hasMime = !!e.dataTransfer?.types && [...e.dataTransfer.types].includes(ROW_DRAG_MIME)
      if (!active && !hasMime) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      if (active && active.key === targetKey) {
        setDropIndicator((prev) => (prev ? null : prev))
        return
      }
      const canInto = canDropInto(active?.payload ?? null, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      setDropIndicator((prev) => (prev?.targetKey === targetKey && prev.place === place ? prev : { targetKey, place }))
    },
    onLeave: (targetKey) => {
      setDropIndicator((prev) => (prev?.targetKey === targetKey ? null : prev))
    },
    onDrop: (targetKey, allowInto, e) => {
      const payload = decodeDrag(e.dataTransfer?.getData(ROW_DRAG_MIME)) ?? activeDragRef.current?.payload
      if (!payload) return
      e.preventDefault()
      e.stopPropagation()
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)

      const cur = dragCtxRef.current
      const canInto = canDropInto(payload, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      const start = cur.startOfMove()
      const action = resolveDrop({
        payload,
        targetKey,
        place,
        entries: cur.entries,
        groups: cur.groups ?? [],
        listOrder: start.order,
      })
      if (!action) return

      if (action.kind === 'new-group') {
        cur.newGroup(() => [action.targetHash, action.draggedHash], async (id) => {
          if (action.removeFromGroupId) await takeOutOfGroup(action.removeFromGroupId, [action.draggedHash])
          const top = buildNewGroupTopOrder(cur.entries, cur.listOrder.top, action.targetHash, action.draggedHash, id)
          // under another sort the group reads as that sort has it, and nobody arranged it
          const groups = cur.custom ? { [id]: { members: [action.targetHash, action.draggedHash] } } : {}
          await saveListOrder({ ...(top && { top }), groups })
        })
        return
      }
      if (action.kind === 'add-to-group') {
        const targetGroup = cur.groups?.find((g) => g.id === action.groupId)
        if (targetGroup) {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.groupId)
        }
        return
      }
      if (action.kind === 'move-between-groups') {
        const targetGroup = cur.groups?.find((g) => g.id === action.toGroupId)
        if (!targetGroup) return
        const fromGroup = action.fromGroupId ? cur.groups?.find((g) => g.id === action.fromGroupId) : undefined
        if (action.fromGroupId) cur.moveBetweenGroups(fromGroup, targetGroup, action.infoHash)
        else {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.toGroupId)
        }
        if (action.membersOrder) cur.arrange({ groupId: action.toGroupId, members: action.membersOrder }, start)
        return
      }
      if (action.kind === 'reorder-members') {
        cur.arrange(action, start)
        return
      }
      const removedFrom = action.removeFromGroup
      if (removedFrom) {
        const fromGroup = cur.groups?.find((g) => g.id === removedFrom.groupId)
        if (fromGroup) cur.putIn(fromGroup, [removedFrom.infoHash], false)
      }
      cur.arrange(action, start)
    },
    onKeyDown: (payload, e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      const target = e.target
      if (target instanceof Element && target.closest('textarea, select, input:not([type="checkbox"]):not([type="radio"]), [contenteditable], [role="dialog"], [role="menu"]')) return
      const cur = dragCtxRef.current
      const start = cur.startOfMove()
      const step = cur.stepMoveFor(payload, e.key === 'ArrowUp' ? 'up' : 'down', start)
      if (!step) return
      e.preventDefault()
      e.stopPropagation()
      cur.arrange(step, start)
    },
    isDraggingActive: () => activeDragRef.current !== null,
  }), [])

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
  const syncState = useCloudBackup()
  const account = useAccount()
  const retrying = torrents.filter((t) => t.state === 'retrying').length
  // A grant moves the limit: from 12 GB to 3.97 TB on an 8.03 TB device in Firefox (2026-09-01). `refreshKey` has the reading
  // follow at once, where the poll takes up to 30 seconds.
  const persistence = usePersistentStorage()
  const storage = useStorageUsage(`${torrents.length}:${persistence.refreshKey}`)
  const lowStorage = !!storage && storage.limitBytes - storage.usedBytes < LOW_STORAGE_BYTES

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
  const waitingFor = (!asksFolder || (stored && !lowStorage)) && torrents.some((t) => {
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

  const createLabel = intl.formatMessage({ id: 'Create a torrent', defaultMessage: 'Create a torrent' })
  const settingsLabel = intl.formatMessage({ id: 'Settings', defaultMessage: 'Settings' })
  const downLimit = formatLimit(sessionLimits.down, intl)
  const upLimit = formatLimit(sessionLimits.up, intl)
  const downWords = intl.formatMessage({ id: '{limit} down', defaultMessage: '{limit} down' }, { limit: downLimit })
  const upWords = intl.formatMessage({ id: '{limit} up', defaultMessage: '{limit} up' }, { limit: upLimit })

  const target = dropTarget({
    dragging,
    overField: fieldDrag,
    shareOpen: embedOpen && !shareSubject,
  })

  return (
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
      <header data-searching={searching || fieldMenuOpen || undefined} data-folded={folded || undefined}>
        <Link className="logo" to="/" aria-label={WORDMARK}>
          <img src={LOGO} alt="" width={553} height={561}/>
          <span className="wordmark">{WORDMARK}</span>
        </Link>
        <form
          ref={formRef}
          onSubmit={(e) => {
            e.preventDefault()
            if (commitMagnet(input)) setInput('')
          }}
        >
          {/* the drop handlers are on the wrapper, so the whole control is the target. The drop stops here, so `endDrag` clears
              the window's depth count, whose own listener never runs */}
          <div
            className="field"
            data-drop={target === 'field' || undefined}
            data-held={!!input || undefined}
            onDragEnter={() => { if (!storageUnavailable) setFieldDrag(true) }}
            onDragOver={(e) => e.preventDefault()}
            onDragLeave={() => setFieldDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              endDrag()
              if (!storageUnavailable) acceptDrop(e.dataTransfer)
            }}
          >
            {/* drawn over the start of the text, which is all a phone shows of it while it is folded */}
            <Search className="glyph" aria-hidden="true"/>
            <input
              ref={fieldRef}
              value={input}
              // each entry in its own direction, and the placeholder in the page's, which auto with nothing typed is not
              dir={input ? 'auto' : undefined}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setInput('') }}
              placeholder={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
              aria-label={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
              spellCheck={false}
              disabled={storageUnavailable}
            />

            {input && (
              <button
                className="icon clear"
                type="button"
                onMouseDown={keepFocus}
                {...hint(intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' }))}
                aria-label={intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' })}
                onClick={() => { setInput(''); fieldRef.current?.focus() }}
              >
                <X/>
              </button>
            )}

            <span className="sep" aria-hidden="true"/>
            <AddFieldButtons text={input} onMouseDown={keepFocus} onMenuOpenChange={setFieldMenuOpen}/>

            <label
              className="icon file-button"
              onMouseDown={keepFocus}
              {...hint(intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' }))}
              aria-label={intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' })}
              aria-disabled={storageUnavailable || undefined}
            >
              <FilePlus/>
              <input
                type="file"
                accept=".torrent,application/x-bittorrent"
                multiple
                disabled={storageUnavailable}
                onChange={(e) => {
                  const picked = e.currentTarget.files
                  if (picked?.length) void addTorrentFiles(picked)
                  // cleared so choosing the SAME file again still fires a change event
                  e.currentTarget.value = ''
                }}
              />
            </label>

            {/* disabled on an empty field rather than accepting the click and doing nothing with it */}
            <button
              className="icon go"
              type="submit"
              onMouseDown={keepFocus}
              {...hint(intl.formatMessage({ id: 'Add this magnet link', defaultMessage: 'Add this magnet link' }))}
              aria-label={intl.formatMessage({ id: 'Add', defaultMessage: 'Add' })}
              disabled={storageUnavailable || !adds}
            >
              <Plus/>
            </button>
          </div>
        </form>
        <HeaderButtons/>
        {create.supported && (
          <button
            className="tool create"
            type="button"
            aria-label={createLabel}
            aria-expanded={createOpen}
            {...hint(wordless ? createLabel : null)}
            onClick={() => (createOpen ? closeCreate() : setCreateOpen(true))}
          >
            <SquarePen/>
            <span>{createLabel}</span>
          </button>
        )}
        <Link className="tool settings" to={getRoutePath(Route.SETTINGS)} aria-label={settingsLabel} {...hint(settingsLabel)}><Gear/></Link>
        <AccountWidget onToast={showToast} account={account}/>
      </header>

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

      {storage && lowStorage && !storageUnavailable && (
        <StorageWarning
          storage={storage}
          relief={relief}
          onAct={() => void takeRelief()}
          persist={persistence}
          onAskPersist={() => void persistence.request()}
        />
      )}

      {/* before the first torrent too, for the VPN's switch: one more header item would put the header on two rows at the
          commonest laptop widths */}
      {(torrents.length > 0 || vpnOffAvailable()) && (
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
                  {/* with the VPN off nothing passes through the relay, so nobody can dial in through it, and the DHT is off */}
                  {transport !== 'direct' && <ConnectionStat reachable={reachable} inboundNow={inboundNow} account={account}/>}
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

      <main {...interaction}>
        {sampleOffered && torrents.length === 0 && <SampleOffer onAnswer={answerSample}/>}
        {torrents.length === 0
          ? (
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
          // offered for the person's OWN adds only: no setting may silence the consent step for links from anywhere
          onNeverAsk={pendingAdd.external ? undefined : () => {
            chooseAddDialog(false)
            // the setting is for their own adds, so a waiting link is still asked about
            for (const next of addQueue.current.splice(0)) {
              if (next.external) addQueue.current.push(next)
              else if (!('infoHash' in next)) addMagnet(next.magnet)
              else if (next.bytes) addTorrentFile(next.bytes, { savePath: savePathFor(next.infoHash) })
            }
          }}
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

      <footer>
        <a href="https://fkn.app" target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Powered by FKN', defaultMessage: 'Powered by FKN' })}</a>
        <Link to="/legal">{intl.formatMessage({ id: 'Legal', defaultMessage: 'Legal' })}</Link>
        <Link to="/privacy">{intl.formatMessage({ id: 'Privacy', defaultMessage: 'Privacy' })}</Link>
        <span className="source">
          <a className="github" href={REPOSITORY} target="_blank" rel="noreferrer" aria-label={GITHUB} {...hint(GITHUB)}>
            <Github size={16} aria-hidden="true"/>
          </a>
          <a
            className="build"
            href={`${REPOSITORY}/commit/${__COMMIT_HASH__}`}
            target="_blank"
            rel="noreferrer"
            {...hint(intl.formatMessage({ id: 'commit {hash}', defaultMessage: 'commit {hash}' }, { hash: __COMMIT_HASH__ }))}
          >
            {BUILD}
          </a>
        </span>
        <div className="controls">
          <div className="folder">
            <span>{intl.formatMessage({ id: 'Speed', defaultMessage: 'Speed' })}</span>
            <button
              className={sessionLimits.down > 0 ? 'on' : undefined}
              aria-label={downWords}
              data-arrow={intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: downLimit })}
              onClick={() => setRateEdit({ scope: 'session', direction: 'down' })}
            >
              <span>{downWords}</span>
            </button>
            <button
              className={sessionLimits.up > 0 ? 'on' : undefined}
              aria-label={upWords}
              data-arrow={intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: upLimit })}
              onClick={() => setRateEdit({ scope: 'session', direction: 'up' })}
            >
              <span>{upWords}</span>
            </button>
          </div>
        </div>
      </footer>

      {toast && createPortal(<div role="status" className="toast" css={toastStyle}>{toast}</div>, document.body)}
    </div>
  )
}

export default Home
