import type { AddChoices } from '../torrent/add-options'
import type { SaveLocation } from '../torrent/library'
import type { useTorrents } from '../torrent/use-torrents'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useIntl } from 'react-intl'
import { useSearchParams } from 'react-router-dom'

import { registerSuggester } from '../plugins/host'
import { defaultChoices, dialogEnabled, planFor, selectAll } from '../torrent/add-options'
import { savePathFor } from '../torrent/library'
import { magnetInfoHash, readMagnets, sameInfoHash } from '../torrent/magnet'
import { onSettingApplied, setSetting } from '../torrent/settings-sync'
import { readTorrentFile } from '../torrent/torrent-file'
import { keepSyncedTorrentFile } from '../torrent/torrent-file-sync'
import { isFramed } from '../utils/framed'
import { describeAddRequest, referringSite } from './add-request'

type AddOutcome = 'added' | 'declined' | 'already' | 'failed'

type PendingAdd = {
  /** A .torrent has none: one made from it can carry a private key, and the library is synced. */
  magnet?: string
  infoHash: string
  name: string
  /** Not typed, pasted, dropped or picked here. */
  external: boolean
  /** Asked about whatever the setting says. */
  always?: boolean
  from: string | null
  bytes?: Uint8Array
  files?: { name: string, size: number, index: number }[]
  settle?: (outcome: AddOutcome) => void
}

type QueuedMagnet = Pick<PendingAdd, 'external' | 'always' | 'from' | 'settle'> & { magnet: string }

type AddContext = Pick<ReturnType<typeof useTorrents>, 'client' | 'list' | 'addMagnet' | 'addTorrentFile'> & {
  defaultLocation: SaveLocation
  showToast: (message: string) => void
}

/**
 * Adding torrents, and the dialog that asks about them one after the other. A link through `/add` and a plugin's proposal
 * always ask, everything else unless the setting is off. Nothing is added before the answer, so turning it down undoes
 * nothing.
 */
export const useAddTorrent = ({ client, list, addMagnet, addTorrentFile, defaultLocation, showToast }: AddContext) => {
  const intl = useIntl()
  const [params, setParams] = useSearchParams()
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

  const [addDialog, setAddDialog] = useState(() => dialogEnabled((k) => localStorage.getItem(k)))
  useEffect(() => onSettingApplied('addDialog', setAddDialog), [])

  const [pendingAdd, setPendingAdd] = useState<PendingAdd | null>(null)
  const pendingRef = useRef(pendingAdd)
  pendingRef.current = pendingAdd
  /** What the person changed in the dialog, null while that is nothing. */
  const [choices, setChoices] = useState<AddChoices | null>(null)

  const beginAdd = useCallback(({ magnet, ...asked }: QueuedMagnet): boolean => {
    const { settle } = asked
    const request = describeAddRequest({ magnet })
    if (!request.ok) { showToast(request.problem); return false }
    const entry = entryOf(request.infoHash)
    if (entry && !entry.ephemeral && (settle || entry.started !== false)) {
      if (settle) settle('already')
      else showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return false
    }
    const next: PendingAdd = { ...asked, magnet: request.magnet, infoHash: entry?.infoHash ?? request.infoHash, name: request.name }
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
      if (beginAdd(next)) return
    }
  }, [beginAdd, isKept])

  /** A link from anywhere, which the person never chose to add: it always asks. */
  const askAboutLink = useCallback((magnet: string, from: string | null = null) => {
    addQueue.current.push({ magnet, external: true, always: true, from })
    if (!pendingRef.current) askNext()
  }, [askNext])

  /** `link` where Ripple was opened with it: any page can open that address, by itself too, and `from` is the one that did. */
  const commitMagnet = useCallback((raw: string, link?: { from: string | null }): boolean => {
    const magnets = readMagnets(raw)
    if (!magnets.length) return false
    // Re-adding would start the download, and a synced "Files missing" torrent starts only from its own Download button
    const fresh = magnets.filter((m) => !isKept(magnetInfoHash(m)))
    if (!fresh.length) {
      showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return true
    }
    if (addDialog) {
      addQueue.current.push(...fresh.map((magnet) => ({ magnet, external: !!link, from: link?.from ?? null })))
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
    if (!pendingAdd || pendingRef.current !== pendingAdd) return
    const { magnet, infoHash, bytes } = pendingAdd
    // the engine has nothing of it yet, or has it for a player alone, so the answers go with the add
    const answers = {
      ...planFor(chosen, pendingFiles),
      // left at the default it is no choice, and follows a default chosen later
      saveTo: chosen.location === defaultLocation ? undefined : chosen.location,
      sequential: chosen.sequential, paused: !chosen.start, top: chosen.topOfQueue,
    }
    if (bytes) addTorrentFile(bytes, { magnet, savePath: savePathFor(infoHash), ...answers })
    // before its file list is known. The account's .torrent of one not on this device first, as Download has it
    else if (magnet && entryOf(infoHash)?.started === false) void keepSyncedTorrentFile(infoHash).then(() => addMagnet(magnet, answers))
    else if (magnet) addMagnet(magnet, answers)
    showToast(chosen.start
      ? intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: pendingAdd.name })
      : intl.formatMessage({ id: '{name} added, paused', defaultMessage: '{name} added, paused' }, { name: pendingAdd.name }))
    closeAdd('added')
  }

  const neverAsk = () => {
    setAddDialog(false)
    void setSetting('addDialog', false)
    for (const next of addQueue.current.splice(0)) {
      if (next.always) addQueue.current.push(next)
      else if (!('infoHash' in next)) addMagnet(next.magnet)
      else if (next.bytes) addTorrentFile(next.bytes, { savePath: savePathFor(next.infoHash) })
    }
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
        ? { infoHash: proposal.infoHash, name: proposal.name, external: true, always: true, from: proposal.from, bytes: proposal.bytes, files: proposal.files, settle }
        : { magnet: proposal.magnet, external: true, always: true, from: proposal.from, settle })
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
    askAboutLink(magnet, referringSite())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.get('add'), listed])

  return {
    listed, commitMagnet, addTorrentFiles, askAboutLink, pendingAdd, pendingFiles, chosen, setChoices, confirmAdd, cancelAdd, neverAsk,
  }
}
