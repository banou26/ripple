import './node-shims'

import { get, set, del, update } from 'idb-keyval'
import { createSession, TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import type { Persisted } from './library'
import { hexInfoHash, magnetInfoHash, sameInfoHash } from './magnet'
import { createResilientStorage, createSyncAccessHandle } from './opfs-storage'
import { ASKS } from './engine-protocol'
import { cacheSavePathFor, isCacheSavePath, ownsItsDirectory, resumeKey, savePathFor, torrentKey } from './library'
import { createHybridStorage, isGrantedSavePath, isNativeSavePath } from './hybrid-storage'
import { RATE_LIMITS_KEY, isLimit, normalizeLimits } from './rate-limits'
import { NETWORK_SETTINGS_KEY, normalizeNetworkSettings } from './network-settings'
import { SEEDING_POLICY_KEY, normalizeSeedingPolicy, sameSeedingPolicy } from './seeding-policy'
import { forPage } from '../i18n/said'
import {
  vpn, sockets, transport, session, setSession, plugins, nzb, setStorage, folders, setFolders, placesByPath, sourceHandles, handles, magnetByHandle,
  infoHashByHandle, initialWebSeedsByHandle, webSeedsVersion, savePathByHandle, recovery, addFailed, post, pumpAlerts, ephemeralHandles, track, untrack, handleOf,
  planByHandle, TORRENT_REMOVED, TORRENT_PAUSED, failReads, inLane, retryRefused,
} from './worker-state'
import type { Message } from './worker-state'
import {
  handleControl, isUserPaused, isSeedStopped, hasSeedBypass, isOverMobile, setStopReason, clearStopReason, setCtrlFlag,
  wantPaused, wantStarted, wantPause, wantStart, settlePauses, COMPLETE_STATES, skipsQueue, run, wake, holdingUpload,
} from './worker-control'
import {
  NNTP_SERVER_KEY, addedTrackersKey, addedWebSeedsKey, loadList, firstList, upsertList, patchEntries, patchList, keepLayouts, keepQueueOrder, keepUnkept,
  removeFromList, removedWebSeedsKey, clearList,
} from './worker-list'
import { sanitizeNntpServer, validateNntpConfig, type StoredNntpServer } from './nntp'
import { normalizeWebSeeds } from './torrent-file'
import { applyDiscoveryFlags, networkSettings, sessionLimits, setNetworkSettings, setSessionLimits, switchesByHandle, startTotals, writeTotals, wantLimits, setSwitches } from './worker-entry'
import { resumeSaved, keepTorrentFile, isPrivateEntry, resumeInFlight, persistResume, saveChanged, saveDownloads, saveFinished } from './worker-resume'
import { reading, READ_LEASE_MS, dropReader, readMagnet } from './worker-magnet'
import { pollPeers, withWebrtcTrackers, webrtc, closeSockets, findWebrtcPeers, observeSwarms } from './worker-peers'
import { seedingPolicy, setSeedingPolicy, applySeedingPolicy } from './worker-seeding'
import { waiting, setWaiting, tendMobileData } from './worker-mobile'
import {
  admit, cache, EVICT_INTERVAL_MS, releaseStorage, SWEEP_INTERVAL_MS, SWEEP_FIRST_MS, reserveStorage, runOrphanSweep,
  runStorageBudget,
} from './worker-space'
import {
  wokenByRead, needsPriorityReset, EXPORT_LEASE_MS, exporting, deleting, deleteOwn, setPlan, activeViewers, applyViewing,
  watch, resetPriorities, tendViewing, unwatch, anchorSequential,
} from './worker-viewing'
import { folderUnchecked, nextLook, asChecked, doesWithout, tendOwnFiles, movesDue, moveUnread } from './worker-own-files'
import { normalizePeers } from './inbound'
import { inspect, pollTrackersSoon, postState, webSeedsOf } from './worker-report'
import { pumpWhileWaiting, resumingCommands, read, cancelRead } from './worker-reads'
import { restoreList, startEntries, startFromFolders, answerAdd, addFromMagnet, createSource, startSource, addFromFile, importList } from './worker-adds'

export type { Persisted } from './library'
export type { Reachability, TrackerInfo } from 'libtorrent-wasm'
export type { PeerInfo } from './plugin-peers'
export type { WebSeedInfo } from './nzb-peers'
export type { NntpServerConfig, StoredNntpServer } from './nntp'
export type { TorrentDetail, TorrentSnapshot } from './worker-report'

// the message channel is shared with @fkn/lib's socket relay, so a type missing here is dropped in silence
const OWN = new Set(['add-magnet', 'add-torrent-file', 'create-source', 'reserve-storage', 'start-source', 'read', 'cancel-read', 'remove', 'relocate', 'set-location', 'set-folders', 'set-folder', 'find-files', 'set-plan', 'delete-file', 'delete-local-files', 'remove-missing', 'watch', 'unwatch', 'unwatch-owner', 'pause', 'resume', 'force-start', 'recheck', 'import-list', 'clear-list', 'start', 'start-many', 'retry', 'retry-now', 'flush-resume', 'save-progress', 'inspect', 'torrent-detail', 'set-flags', 'reannounce', 'add-trackers', 'add-web-seeds', 'remove-web-seed', 'add-nzb-webseed', 'remove-nzb-webseed', 'get-nntp-server', 'queue-move', 'set-limits', 'set-session-limits', 'set-network-settings', 'set-seeding-policy', 'wait-for-wifi', 'set-temporary', 'export-start', 'export-chunk', 'export-end', 'import-start', 'import', 'read-magnet', 'serve', 'close-sockets'])

let readyPosted = false

// Firefox private windows throw SecurityError from getDirectory(), and others reject createSyncAccessHandle, which
// would reach the engine as a silent WASI EIO
const opfsAvailable = async (): Promise<boolean> => {
  let root: FileSystemDirectoryHandle | undefined
  let probe: string | undefined
  try {
    root = await navigator.storage.getDirectory()
    probe = `.ripple-probe-${crypto.randomUUID()}`
    const access = await createSyncAccessHandle(await root.getFileHandle(probe, { create: true }))
    access.close()
    await root.removeEntry(probe).catch(() => {})
    return true
  } catch (error) {
    if (root && probe) await root.removeEntry(probe).catch(() => {})
    // Chromium refuses the new file where the storage is full, which still opens the files it has
    return (error as { name?: string } | undefined)?.name === 'QuotaExceededError'
  }
}

const init = async () => {
  const origErr = console.error.bind(console)
  console.error = (...args: any[]) => { origErr(...args); try { post({ type: 'worker-error', args: args.map(String) }) } catch {} }

  if (!(await opfsAvailable())) {
    post({ type: 'storage-unavailable' })
    return
  }

  // The library needs no engine, so it is sent now. `createSession` takes over a second to reserve the relay's port,
  // which cannot come later: libtorrent never refreshes a listen socket's endpoint, so a later port is never announced.
  // An empty list is sent too: the question about a link waits to hear that its torrent is not here.
  void firstList()
    .then((list) => { post({ type: 'list', list }) })
    .catch(() => { /* the post-restore list below is the second chance */ })

  // read while the wasm loads, and bounded, as every command in every tab waits for `ready`; a timeout means unlimited
  const storedLimits = Promise.race([
    get(RATE_LIMITS_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])
  const storedNetworkSettings = Promise.race([
    get(NETWORK_SETTINGS_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])
  const storedSeedingPolicy = Promise.race([
    get(SEEDING_POLICY_KEY).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ])

  const initialNetwork = normalizeNetworkSettings(await storedNetworkSettings)

  // persistent storage is asked for on the page (use-persistent-storage.ts): a worker's StorageManager has no persist
  const storage = createHybridStorage(createResilientStorage(admit), () => folders, (savePath) => sourceHandles.get(savePath) ?? null, cache, (savePath) => placesByPath.get(savePath), doesWithout, asChecked, () => { keepUnkept(); retryRefused() })
  setStorage(storage)
  const session = await createSession({
    net: sockets.net, dgram: sockets.dgram, dnsLookup: sockets.lookup, storage, utpReceiveBufferBytes: 4_194_304,
    ...(initialNetwork.disableDht ? { enableDht: false } : {}),
    // with the VPN off nobody can dial in, and a browser that refuses the engine every socket must not hold up its start
    reserveListenPort: vpn,
  })
  setSession(session)
  for (let i = 0; i < 30; i++) session.tick()

  // before the restore adds anything, so a stored ceiling holds from the first byte
  setSessionLimits(session, normalizeLimits(await storedLimits))
  setNetworkSettings(session, initialNetwork)
  setSeedingPolicy(normalizeSeedingPolicy(await storedSeedingPolicy))

  await restoreList(session)

  // before the list is read again: a blocked read would leave every command waiting for good
  post({ type: 'ready' })
  readyPosted = true
  post({ type: 'list', list: await loadList().catch(() => []) })

  // with each restored torrent's status and files, or a finished film reads as a download at 0% until the loop's passes
  for (const h of handles) session.postStatus(h)
  session.tick()
  pumpAlerts(session)
  postState()

  setInterval(() => {
    const now = Date.now()
    pumpAlerts(session)
    for (const h of handles) session.postStatus(h)
    // WebRTC peers are found only for a torrent with a status, and with the VPN off a reader has no others
    for (const { reader } of reading.values()) if (reader !== undefined) session.postStatus(reader)
    findWebrtcPeers()
    webrtc?.refresh()
    plugins.refresh(session)

    resetPriorities(session)
    tendOwnFiles(session)
    tendViewing(session, now)

    startTotals(session)
    keepLayouts(session)
    applySeedingPolicy()
    tendMobileData(session)
    settlePauses(session)
    observeSwarms(session, now)
    pollPeers(session, now)

    postState()
    saveDownloads(session, now)
    saveFinished(session, now)
  }, 500)

  setInterval(() => writeTotals(session), 15_000)

  setInterval(() => { void runStorageBudget() }, EVICT_INTERVAL_MS)
  void runStorageBudget()

  // after metadata has had time to land, as a magnet still resolving has the shared root skipped
  setTimeout(() => {
    void runOrphanSweep()
    setInterval(() => { void runOrphanSweep() }, SWEEP_INTERVAL_MS)
  }, SWEEP_FIRST_MS)

  self.addEventListener('online', () => recovery.retryNow(Date.now()))
}

/** Ends what the person allowed torrents one by one, as what it was allowed against is over. */
const endAllowances = async (flag: 'seedBypass' | 'overMobile') => {
  for (const state of handleControl.values()) delete state[flag]
  const patches = new Map((await loadList()).filter((e) => e[flag]).map((e) => [e.infoHash, { [flag]: false }]))
  if (patches.size) await patchEntries(patches, true).catch(() => {})
}

/** Settles with the adds by file so far, which are outside the lane that a flush waits its turn in. */
let fileAdds: Promise<unknown> = Promise.resolve()

const handleMessage = async (session: Session, m: Message) => {
  try {
    if (m.type === 'add-magnet') {
      await addFromMagnet(session, m)
    } else if (m.type === 'create-source') {
      await createSource(session, m)
    } else if (m.type === 'start-source') {
      await startSource(session, m)
    } else if (m.type === 'add-torrent-file') {
      await addFromFile(session, m)
    } else if (m.type === 'read') {
      await read(session, m)
    } else if (m.type === 'cancel-read') {
      cancelRead(m)
    } else if (m.type === 'remove') {
      const ih = infoHashByHandle.get(m.handle) ?? m.infoHash
      failReads(m.handle, TORRENT_REMOVED)
      session.removeTorrent(m.handle, !!m.deleteFiles)
      untrack(m.handle)
      if (ih) await removeFromList(ih)
      // its row stays until the next state, and "Watch" pressed on it would add the torrent again
      postState()
    } else if (m.type === 'set-plan') {
      const wanted = Array.isArray(m.wanted) ? m.wanted.map((n: unknown) => Number(n) | 0) : undefined
      await setPlan(m.handle, { wanted, firstLast: m.firstLast === true })
    } else if (m.type === 'delete-file') {
      const h = m.handle as number
      const i = Number(m.fileIndex) | 0
      const files = session.files(h)
      const plan = planByHandle.get(h)
      const wanted = (plan?.wanted ?? files?.files.flatMap((f, j) => (f.pad ? [] : [j])) ?? []).filter((j) => j !== i)
      const file = files?.files[i]
      if (!file || file.pad || !wanted.length || ephemeralHandles.has(h) || !ownsItsDirectory(savePathByHandle.get(h), infoHashByHandle.get(h))) return
      await setPlan(h, { wanted, firstLast: plan?.firstLast })
      deleting.set(h, (deleting.get(h) ?? new Set()).add(i))
      void deleteOwn(h)
    } else if (m.type === 'delete-local-files') {
      const h = m.handle as number
      const ih = infoHashByHandle.get(h)
      if (!ih || !handles.includes(h) || ephemeralHandles.has(h)) return
      const savePath = savePathByHandle.get(h)
      if (isGrantedSavePath(savePath)) return
      const entry = (await loadList()).find((e) => e.infoHash === ih)
      if (entry?.saveTo === 'source' || entry?.ephemeral === true) return
      const magnet = magnetByHandle.get(h) ?? entry?.magnet ?? ''
      const isPriv = isPrivateEntry(h, entry, session)
      await resumeInFlight.get(h)
      const resume = await get(resumeKey(ih)).catch(() => undefined)
      if (resume?.byteLength) await keepTorrentFile(ih, resume, magnet).catch(() => {})
      if (isPriv && !(await get(torrentKey(ih)).catch(() => undefined))?.byteLength) {
        const fresh = await session.saveResumeData(h).catch(() => undefined)
        if (fresh?.byteLength) await keepTorrentFile(ih, fresh, magnet).catch(() => {})
      }
      if (isPriv && !(await get(torrentKey(ih)).catch(() => undefined))?.byteLength) {
        post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
        return
      }
      while (resumeInFlight.has(h)) await resumeInFlight.get(h)
      if (!handles.includes(h)) return
      await releaseStorage(session, h, ih, TORRENT_REMOVED, {
        ...(isCacheSavePath(savePath) ? { savePath: savePathFor(ih) } : {}),
        wantedFiles: undefined,
        resumed: false,
        forced: false,
        seedStopped: false,
        seedBypass: false,
      })
    } else if (m.type === 'set-folders' || m.type === 'set-folder') {
      // The last offer wins, as its grants were checked most recently. A page of an older version offers one or null.
      setFolders(m.folders ?? (m.folder ? [m.folder] : []), m.waiting !== false)
      nextLook.clear()
      if (folders.length) recovery.retryNow(Date.now())
    } else if (m.type === 'find-files') {
      post({ type: 'answer', id: m.id, value: await startFromFolders(session, m.infoHash) })
    } else if (m.type === 'set-temporary') {
      // The list entry and `ephemeralHandles` are two records of one fact, so both are written here. Not through
      // `staysEphemeral`, which can clear the flag and never set it.
      if (typeof m.infoHash === 'string') {
        const temporary = m.temporary === true
        const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
        if (h !== undefined) {
          if (temporary) { ephemeralHandles.add(h); setCtrlFlag(h, 'seedBypass', false) }
          else {
            ephemeralHandles.delete(h)
            wake(h)
          }
          if (activeViewers(h).length) applyViewing(h)
        }
        await patchList(m.infoHash, { ephemeral: temporary, ...(temporary ? { seedBypass: false } : {}) })
      }
    } else if (m.type === 'export-start') {
      // A fresh blob for the metadata, and the chunk files holding bytes. Only a chunked cache torrent, as the tab
      // keeps the same chunk files, and not a held one, whose blob would bring the tab's copy back in upload mode.
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const savePath = h === undefined ? undefined : savePathByHandle.get(h)
      const files = h === undefined ? null : session.files(h)
      if (h === undefined || !files || savePath === undefined || !isCacheSavePath(savePath) || holdingUpload.has(h)) {
        post({ type: 'answer', id: m.id, value: null })
        return
      }
      exporting.set(h, { running: (exporting.get(h)?.running ?? 0) + 1, until: Date.now() + EXPORT_LEASE_MS })
      const resume = await session.saveResumeData(h)
      const chunks = files.files.flatMap((file, fileIndex) =>
        file.pad ? [] : cache.chunksOf(savePath, fileIndex).map((chunk) => ({ fileIndex, chunk })))
      post({ type: 'answer', id: m.id, value: { magnet: magnetByHandle.get(h) ?? '', resume, chunkBytes: cache.chunkBytesOf(savePath), chunks } })
    } else if (m.type === 'export-chunk') {
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const savePath = h === undefined ? undefined : savePathByHandle.get(h)
      const lease = h === undefined ? undefined : exporting.get(h)
      if (!lease || savePath === undefined) throw new Error('that torrent is not being handed over')
      lease.until = Date.now() + EXPORT_LEASE_MS
      const data = await cache.readChunk(savePath, m.fileIndex, m.chunk)
      post({ type: 'answer', id: m.id, value: data }, [data.buffer])
    } else if (m.type === 'export-end') {
      const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
      const lease = h === undefined ? undefined : exporting.get(h)
      if (h === undefined || !lease) return
      lease.running -= 1
      if (!lease.running) exporting.delete(h)
    } else if (m.type === 'import-start') {
      // the row a tab shows while it copies a torrent in from the player. It also keeps the orphan sweep off the
      // directory, so the tab writes nothing before this answers.
      if (typeof m.infoHash !== 'string' || typeof m.magnet !== 'string') throw new Error('nothing to list')
      const at = Date.now()
      await upsertList({ infoHash: m.infoHash, magnet: m.magnet, savePath: cacheSavePathFor(m.infoHash), addedAt: at, lastUsedAt: at, ephemeral: false, started: true, paused: false })
      post({ type: 'answer', id: m.id, value: true })
    } else if (m.type === 'import') {
      // the blob claims only the pieces the tab checked, as libtorrent believes it without reading the files
      const ih = m.infoHash
      if (typeof ih !== 'string' || !(m.resume instanceof Uint8Array) || handles.some((x) => infoHashByHandle.get(x) === ih)) return
      const savePath = cacheSavePathFor(ih)
      await set(resumeKey(ih), m.resume)
      dropReader(session, ih)
      const h = session.addTorrentWithResume(m.resume, savePath)
      if (addFailed(h)) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); return }
      track(h, m.magnet, ih, savePath)
      if (networkSettings.disableDht || networkSettings.disablePex) applyDiscoveryFlags(h)
      needsPriorityReset.add(h)
      // the blob carries the player's own limit, a window's trickle included
      wantLimits(h, { down: 0 })
      wantStart(h)
      recovery.hold(h, Date.now())
      post({ type: 'added', handle: h, magnet: m.magnet })
    } else if (m.type === 'reserve-storage') {
      if (typeof m.infoHash === 'string' && m.infoHash) reserveStorage(m.infoHash, m.on !== false)
    } else if (m.type === 'set-location') {
      // intent only: a page decides on the move, as it can see whether the folder is reachable now
      if (typeof m.infoHash === 'string') await patchList(m.infoHash, { saveTo: m.to === 'folder' ? 'folder' : 'browser' })
    } else if (m.type === 'relocate') {
      if (typeof m.infoHash === 'string') movesDue.set(m.infoHash, m.to === 'folder' ? 'folder' : 'browser')
      await moveUnread(session)
    } else if (m.type === 'import-list') {
      await importList(session, m)
    } else if (m.type === 'start' || m.type === 'start-many') {
      await startEntries(session, m.type === 'start' ? [m.infoHash] : Array.isArray(m.infoHashes) ? m.infoHashes : [])
    } else if (m.type === 'remove-missing') {
      if (typeof m.infoHash === 'string') {
        const h = handles.find((x) => infoHashByHandle.get(x) === m.infoHash)
        if (h !== undefined) { failReads(h, TORRENT_REMOVED); session.removeTorrent(h, true); untrack(h) }
        await removeFromList(m.infoHash)
      }
    } else if (m.type === 'clear-list') {
      // the payload goes too: with the list gone nothing could show those bytes, restart them or give them back
      for (const h of [...handles]) { failReads(h, TORRENT_REMOVED); session.removeTorrent(h, true); untrack(h) }
      await clearList()
    } else if (m.type === 'pause') {
      setStopReason(m.handle, 'user')
      setCtrlFlag(m.handle, 'userStarted', false)
      setCtrlFlag(m.handle, 'forced', false)
      setCtrlFlag(m.handle, 'seedBypass', false)
      recovery.forget(m.handle)
      session.pauseTorrent(m.handle)
      failReads(m.handle, TORRENT_PAUSED)
      void persistResume(m.handle)
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await patchList(ih, { paused: true, resumed: false, forced: false, seedStopped: false, seedBypass: false })
    } else if (m.type === 'resume' || m.type === 'force-start') {
      const wasSeedStopped = isSeedStopped(m.handle)
      if (waiting) setCtrlFlag(m.handle, 'overMobile', true)
      clearStopReason(m.handle)
      // a temporary one's only: a Start given while it was the person's own says nothing once it is made temporary
      const sticks = ephemeralHandles.has(m.handle)
      if (sticks) setCtrlFlag(m.handle, 'userStarted', true)
      if (wasSeedStopped || COMPLETE_STATES.has(session.status(m.handle)?.state ?? -1)) {
        setCtrlFlag(m.handle, 'seedBypass', true)
      }
      const force = m.type === 'force-start'
      setCtrlFlag(m.handle, 'forced', force)
      wantStart(m.handle)
      recovery.forget(m.handle)
      run(m.handle)
      recovery.hold(m.handle, Date.now())
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await patchList(ih, { paused: false, resumed: sticks, forced: force, seedStopped: false, seedBypass: hasSeedBypass(m.handle), overMobile: isOverMobile(m.handle) })
    } else if (m.type === 'recheck') {
      // the engine forgets every piece before it hashes, so the saved blob describes a have-set that is gone
      const ih = infoHashByHandle.get(m.handle)
      if (ih) await del(resumeKey(ih)).catch(() => {})
      // or the finished torrent would not be saved again after the check
      resumeSaved.delete(m.handle)
      failReads(m.handle, forPage.formatMessage({ id: 'torrent rechecking', defaultMessage: 'torrent rechecking' }))
      // a paused torrent is out of the only rotation that starts checks, so forceRecheck clears the pause and libtorrent's
      // queue starts the check; what the person paused is paused again once it is over
      const staysPaused = isUserPaused(m.handle)
      if (staysPaused) wantPause(m.handle)
      else {
        clearStopReason(m.handle)
        wantPaused.delete(m.handle)
        wantStarted.delete(m.handle)
        setCtrlFlag(m.handle, 'seedBypass', false)
      }
      wokenByRead.delete(m.handle)
      recovery.forget(m.handle)
      if (isNativeSavePath(savePathByHandle.get(m.handle))) folderUnchecked.add(m.handle)
      session.forceRecheck(m.handle)
      // forceRecheck turns auto-management on, as a resume does
      if (skipsQueue(m.handle)) session.setFlags(m.handle, 0, TORRENT_FLAG.autoManaged)
      // the status from before the check reads as if the pause to come had landed
      session.postStatus(m.handle)
      session.tick()
      pumpAlerts(session)
      recovery.hold(m.handle, Date.now())
      if (ih && !staysPaused) await patchList(ih, { paused: false, seedStopped: false, seedBypass: false })
    } else if (m.type === 'retry-now') {
      recovery.retryNow(Date.now())
    } else if (m.type === 'retry') {
      recovery.retry(m.handle, Date.now())
    } else if (m.type === 'flush-resume' || m.type === 'save-progress') {
      // answered only once saved, as the page then replaces this engine: a download that just completed would keep the
      // blob of before its first piece, and a .torrent still being added would be gone
      const save = m.type === 'flush-resume' ? handles : handles.filter((h) => session.status(h)?.state === 3)
      await Promise.all([fileAdds, ...save.map(saveChanged)])
      if (m.id !== undefined) post({ type: 'answer', id: m.id })
    } else if (m.type === 'watch') {
      // with a read length it is a reader advancing, held to a read's re-anchor test; without one, a seek
      if (m.readLen != null) anchorSequential(m.viewer, m.handle, m.fileIndex, m.fromOffset ?? 0, m.readLen)
      else watch(m.viewer, m.handle, typeof m.fileIndex === 'number' ? m.fileIndex : (m.prepare === true ? -1 : 0), m.fromOffset ?? 0, m.held === true, m.bulk === true ? true : undefined, m.prepare === true, Array.isArray(m.needs) ? m.needs : undefined)
      pumpWhileWaiting()
    } else if (m.type === 'unwatch') {
      unwatch((viewer) => viewer === m.viewer)
      await moveUnread(session)
    } else if (m.type === 'set-flags') {
      // Not echoed: the engine refuses some combinations and drives `paused` itself, so the UI reads the flags off the
      // next status.
      setSwitches(m.handle, m.flags >>> 0, m.mask >>> 0)
      void saveChanged(m.handle)
      const ih = infoHashByHandle.get(m.handle)
      const switches = switchesByHandle.get(m.handle)
      if (ih && switches !== undefined) await patchList(ih, { switches }, true)
    } else if (m.type === 'reannounce') {
      session.forceReannounce(m.handle)
    } else if (m.type === 'add-trackers') {
      const refused = session.addTrackers(m.handle, m.urls)
      pollTrackersSoon()
      const ih = infoHashByHandle.get(m.handle)
      const taken = (m.urls as string[]).filter((url) => !refused.includes(url))
      if (ih && taken.length) {
        await update<string[]>(addedTrackersKey(ih), (prev) => [...new Set([...prev ?? [], ...taken])]).catch(() => {})
      }
      // nothing else would, as they are no part of what tells a blob from the one before it
      void saveChanged(m.handle)
      post({ type: 'answer', id: m.id, value: refused })
    } else if (m.type === 'add-web-seeds') {
      const rawUrls = (Array.isArray(m.urls) ? m.urls : []).map((u: unknown) => String(u).trim()).filter(Boolean)
      const addUrlSeeds = Reflect.get(session, 'addUrlSeeds')
      if (typeof addUrlSeeds !== 'function') {
        post({ type: 'answer', id: m.id, value: rawUrls })
        return
      }
      const files = session.files(m.handle)
      const realCount = files?.files.filter((f) => !f.pad).length ?? 0
      const normalized = realCount > 0 ? normalizeWebSeeds(rawUrls, realCount === 1) : rawUrls
      const refused = (addUrlSeeds as (h: number, urls: string[]) => string[]).call(session, m.handle, normalized)
      const refusedSet = new Set(refused)
      const taken = normalized.filter((url) => !refusedSet.has(url))
      const ih = infoHashByHandle.get(m.handle)
      if (taken.length) {
        webSeedsVersion.set(m.handle, (webSeedsVersion.get(m.handle) ?? 0) + 1)
        initialWebSeedsByHandle.set(m.handle, [...new Set([...(initialWebSeedsByHandle.get(m.handle) ?? []), ...taken])])
        if (ih) {
          await update<string[]>(addedWebSeedsKey(ih), (prev) => [...new Set([...prev ?? [], ...taken])]).catch(() => {})
          await update<string[]>(removedWebSeedsKey(ih), (prev) => (prev ?? []).filter((url) => !taken.includes(url))).catch(() => {})
        }
        void saveChanged(m.handle)
      }
      post({ type: 'answer', id: m.id, value: refused })
    } else if (m.type === 'remove-web-seed') {
      const url = String(m.url ?? '').trim()
      const removeUrlSeed = Reflect.get(session, 'removeUrlSeed')
      if (!url || typeof removeUrlSeed !== 'function') {
        post({ type: 'answer', id: m.id, value: false })
        return
      }
      const ok = (removeUrlSeed as (h: number, seed: string) => boolean).call(session, m.handle, url)
      if (ok) {
        webSeedsVersion.set(m.handle, (webSeedsVersion.get(m.handle) ?? 0) + 1)
        initialWebSeedsByHandle.set(m.handle, (initialWebSeedsByHandle.get(m.handle) ?? []).filter((u) => u !== url))
        const ih = infoHashByHandle.get(m.handle)
        if (ih) {
          await update<string[]>(addedWebSeedsKey(ih), (prev) => (prev ?? []).filter((u) => u !== url)).catch(() => {})
          await update<string[]>(removedWebSeedsKey(ih), (prev) => [...new Set([...prev ?? [], url])]).catch(() => {})
        }
        void saveChanged(m.handle)
      }
      post({ type: 'answer', id: m.id, value: ok })
    } else if (m.type === 'add-nzb-webseed') {
      if (transport() === 'direct') throw new Error('Connect VPN or FKN Desktop to use NNTP')
      const serverError = validateNntpConfig(m.server)
      if (serverError) throw new Error(serverError)
      const added = nzb.add(session, m.handle, String(m.name ?? ''), String(m.xml ?? ''), m.server)
      await set(NNTP_SERVER_KEY, sanitizeNntpServer(m.server)).catch(() => {})
      post({ type: 'answer', id: m.id, value: added })
    } else if (m.type === 'remove-nzb-webseed') {
      post({ type: 'answer', id: m.id, value: nzb.remove(m.handle, String(m.uri ?? '')) })
    } else if (m.type === 'get-nntp-server') {
      post({ type: 'answer', id: m.id, value: (await get<StoredNntpServer>(NNTP_SERVER_KEY).catch(() => undefined)) ?? null })
    } else if (m.type === 'queue-move') {
      session.moveInQueue(m.handle, m.where)
      await keepQueueOrder(session)
    } else if (m.type === 'set-limits') {
      // stored as well as applied, as the engine's copy does not outlive the session
      const down = isLimit(m.down) ? m.down : undefined
      const up = isLimit(m.up) ? m.up : undefined
      wantLimits(m.handle, { down, up })
      const ih = infoHashByHandle.get(m.handle)
      if (ih) {
        const patch: Partial<Persisted> = {}
        if (down !== undefined) patch.downloadLimit = down
        if (up !== undefined) patch.uploadLimit = up
        if (Object.keys(patch).length) await patchList(ih, patch)
      }
    } else if (m.type === 'set-session-limits') {
      // While a worker runs it is the only writer of RATE_LIMITS_KEY, so two tabs cannot interleave a
      // read-modify-write: settings sync writes it only with no engine running. A failed write still applies the
      // limits.
      const next = {
        down: isLimit(m.down) ? m.down : sessionLimits.down,
        up: isLimit(m.up) ? m.up : sessionLimits.up,
      }
      await set(RATE_LIMITS_KEY, { ...next }).catch(() => {})
      setSessionLimits(session, next)
      postState()
    } else if (m.type === 'set-network-settings') {
      const next = normalizeNetworkSettings(m.settings)
      await set(NETWORK_SETTINGS_KEY, next).catch(() => {})
      setNetworkSettings(session, next)
    } else if (m.type === 'set-seeding-policy') {
      const next = normalizeSeedingPolicy(m.policy)
      if (!sameSeedingPolicy(seedingPolicy, next)) await endAllowances('seedBypass')
      setSeedingPolicy(next)
      await set(SEEDING_POLICY_KEY, next).catch(() => {})
      applySeedingPolicy()
    } else if (m.type === 'wait-for-wifi') {
      setWaiting(m.on === true)
      tendMobileData(session)
      settlePauses(session)
      if (m.on !== true) await endAllowances('overMobile')
    } else if (m.type === 'inspect') {
      inspect(typeof m.handle === 'number' ? m.handle : null)
    } else if (m.type === 'torrent-detail') {
      // without `inspecting`, so an open details panel keeps its own torrent
      if (typeof m.handle !== 'number' || !handles.includes(m.handle)) {
        post({ type: 'answer', id: m.id, value: null })
      } else {
        const [peers, own] = await Promise.all([session.peers(m.handle), session.trackers(m.handle)])
        if (!handles.includes(m.handle)) {
          post({ type: 'answer', id: m.id, value: null })
        } else {
          const marked = plugins.mark(normalizePeers(session, peers))
          const seeds = webSeedsOf(m.handle, marked)
          post({ type: 'answer', id: m.id, value: { peers: marked, trackers: withWebrtcTrackers(m.handle, own), webSeeds: seeds.webSeeds, canEditWebSeeds: seeds.canEditWebSeeds } })
        }
      }
    } else if (m.type === 'read-magnet') {
      const from = Date.now()
      const asked = magnetInfoHash(m.magnet)
      const known = asked ? (await loadList()).find((e) => sameInfoHash(e.infoHash, asked)) : undefined
      const kept = asked ? await get<Uint8Array>(torrentKey(known?.infoHash ?? asked)) : undefined
      // as Download does, since a magnet alone would announce a private torrent where its own trackers do not
      const needsFile = !kept?.byteLength && known?.private === true && handleOf(asked) === undefined
      const bytes = kept?.byteLength ? kept : asked && !needsFile ? await readMagnet(session, m.magnet, hexInfoHash(asked)) : null
      // the page no longer waits for this one, and has asked again since if its question is still open
      if (Date.now() - from > READ_LEASE_MS) return
      if (needsFile) post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
      else if (!bytes) post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) })
      post({ type: 'answer', id: m.id, value: bytes })
    } else if (m.type === 'serve') {
      plugins.serve(session, m)
    } else if (m.type === 'unwatch-owner') {
      // a viewer id starts with the id of the tab that handed it out
      unwatch((viewer) => viewer.startsWith(m.owner + ':'))
      await moveUnread(session)
    }
  } catch (err: any) {
    if (m.type === 'read') post({ type: 'read-error', id: m.id, error: String(err?.stack ?? err) })
    else if (typeof m.addId === 'string') answerAdd(m, { type: 'add-failed', message: String(err?.message ?? err) })
    // start-many was answered on arrival
    else if (ASKS.has(m.type) && m.type !== 'start-many') post({ type: 'answer', id: m.id, error: String(err?.message ?? err) })
    else post({ type: 'error', message: String(err?.stack ?? err) })
  }
}

// Unqueued: add-torrent-file, whose infohash poll can take ten seconds and which looks for its handle again after it;
// reads, as playback must never wait behind a list change; read-magnet and find-files, which can take minutes; serve,
// which touches no list; set-folders, so that a find-files sent after it looks in the folders it names; and wait-for-wifi,
// as every second a command holds it back uses mobile data.
const UNQUEUED = new Set(['read', 'cancel-read', 'add-torrent-file', 'export-chunk', 'torrent-detail', 'read-magnet', 'find-files', 'set-folders', 'set-folder', 'serve', 'wait-for-wifi', 'get-nntp-server'])

self.addEventListener('message', (e: MessageEvent) => {
  const m = e.data
  if (!m || typeof m !== 'object' || typeof m.type !== 'string' || !OWN.has(m.type)) return
  // ahead of every command and of an engine still starting, which may hold its port already: the page ends this worker
  // as soon as it is answered, and the relay keeps what is still open then
  if (m.type === 'close-sockets') {
    void closeSockets().then(() => post({ type: 'answer', id: m.id }))
    return
  }
  const live = session
  if (!live) {
    if (m.type === 'read') post({ type: 'read-error', id: m.id, error: 'the engine is still starting' })
    else if (ASKS.has(m.type)) post({ type: 'answer', id: m.id, error: 'worker not initialized' })
    else post({ type: 'error', message: 'worker not initialized' })
    return
  }
  if (UNQUEUED.has(m.type)) {
    const run = handleMessage(live, m)
    if (m.type === 'add-torrent-file') fileAdds = Promise.all([fileAdds, run])
    return
  }
  // on arrival, as a command may wait in the queue: an engine without this command never answers
  if (m.type === 'start-many') post({ type: 'answer', id: m.id, value: true })
  if (m.type === 'clear-list') resumingCommands.clear()
  else if ((m.type === 'pause' || m.type === 'remove') && typeof m.handle === 'number') resumingCommands.delete(m.handle)
  // a deletion of its files that is still being done gives the handle up before this has its turn
  if (m.type === 'remove') m.infoHash = infoHashByHandle.get(m.handle)
  const runCommand = inLane(() => handleMessage(live, m))
  if (
    typeof m.handle === 'number'
    && (m.type === 'resume' || m.type === 'force-start' || (m.type === 'watch' && resumingCommands.has(m.handle)))
  ) {
    const handle = m.handle
    resumingCommands.set(handle, runCommand)
    void runCommand.finally(() => {
      if (resumingCommands.get(handle) === runCommand) resumingCommands.delete(handle)
    })
  }
})

// before ready there will be no session at all, so the page has to be told; after it, it is one command's problem
init().catch((e: any) => post({ type: readyPosted ? 'error' : 'fatal', message: String(e?.stack ?? e) }))
