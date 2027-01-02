import { get, set, del } from 'idb-keyval'
import { TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import type { Persisted, SaveLocation } from './library'
import type { Places } from './moved-files'
import { magnetInfoHash, sameInfoHash } from './magnet'
import { TOTAL_KEYS, mergeTotals } from './uptime'
import {
  SHARED_ROOT, applyRemovals, cacheSavePathFor, filledMetadata, isCacheSavePath, keptChoice, mergeRemovals,
  placesKey, resumeKey, savePathFor, staysEphemeral, syncedMetadata, torrentKey, writtenKey,
} from './library'
import { isGrantedSavePath, isNativeSavePath, nativeSavePathFor, sourceSavePathFor } from './hybrid-storage'
import { findFilms } from './moved-files'
import { resumeHasPrivateInfo } from './torrent-export'
import { isPrivateTorrent, readTorrentFile, readTorrentWebSeeds } from './torrent-file'
import type { SourceRef } from './walk-source'
import { forPage } from '../i18n/said'
import {
  session, folders, placesByPath, writtenByPath, sourceHandles, handles, magnetByHandle, infoHashByHandle, initialWebSeedsByHandle, recovery, addFailed,
  NOT_ADDED, addMagnet, post, pumpAlerts, ephemeralHandles, track, untrack, handleOf, planByHandle, TORRENT_REMOVED,
  TORRENT_PAUSED, failReads, inLane,
} from './worker-state'
import type { Message } from './worker-state'
import { isUserPaused, setStopReason, clearStopReason, setCtrlFlag, wantPause, wantStart, run, wake, holdingUpload } from './worker-control'
import {
  loadList, firstList, changeList, changeRemovals, tellList, upsertList, patchEntries, patchList, keepQueueOrder, touchUsed, keepPlaces, forgetPlaces,
  forgetStored,
} from './worker-list'
import { applyDiscoveryFlags, networkSettings, switchesByHandle, totalsStored, totalsAtWrite, readingOf, storedTotals, totalsOf, setSwitches, applyEntry } from './worker-entry'
import { dropReader } from './worker-magnet'
import { findWebrtcPeers } from './worker-peers'
import { reserveStorage, runStorageBudget } from './worker-space'
import { needsPriorityReset, setPlan, wantAll, activeViewers, applyViewing } from './worker-viewing'
import { folderUnchecked, needed } from './worker-own-files'
import { cameBack } from './worker-resume'
import { postState } from './worker-report'

/**
 * Whether the browser still has the library's files, or cleared its storage. The save path's directory is the sign, as
 * a torrent with nothing downloaded has no file yet (`ensureSavePath`).
 *
 * A folder's or a created torrent's path is never in OPFS, so a library of only those says nothing. With nothing to
 * ask, or on an error, the answer is true: a wrong true costs a recheck, a wrong false switches the whole library off.
 */
const opfsHasData = async (savePaths: string[]): Promise<boolean> => {
  const opfsPaths = savePaths.filter((sp) => !isGrantedSavePath(sp))
  if (!opfsPaths.length) return true
  try {
    const root = await navigator.storage.getDirectory()
    for (const sp of new Set(opfsPaths)) {
      let dir: FileSystemDirectoryHandle | null = root
      for (const seg of sp.split('/').filter(Boolean)) {
        dir = dir ? await dir.getDirectoryHandle(seg).catch(() => null) : null
      }
      if (dir) return true
    }
    return false
  } catch { return true }
}

/**
 * Adds a torrent served from the person's own files. The handles are registered before the add, as the engine builds
 * the torrent's storage inside that call and `onNewStorage` looks them up. `uploadMode` is set before the first alert
 * pump, as this backend refuses every write and a refused write is a fatal disk error.
 */
const addSource = (
  live: Session,
  { infoHash, magnet, bytes, handles, paused, seedStopped = false, ephemeral = false }:
  { infoHash: string, magnet: string, bytes: Uint8Array, handles: (SourceRef | null)[], paused: boolean, seedStopped?: boolean, ephemeral?: boolean },
): number | null => {
  const savePath = sourceSavePathFor(infoHash)
  sourceHandles.set(savePath, handles)
  dropReader(live, infoHash)
  const h = live.addTorrentFile(bytes, savePath)
  if (addFailed(h)) { sourceHandles.delete(savePath); return null }
  track(h, magnet, infoHash, savePath, ephemeral)
  const seeds = readTorrentWebSeeds(bytes)
  if (seeds.length) initialWebSeedsByHandle.set(h, seeds)
  if (networkSettings.disableDht || networkSettings.disablePex) applyDiscoveryFlags(h)
  live.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  if (paused) { setStopReason(h, 'user'); wantPause(h) }
  else if (seedStopped) { setStopReason(h, 'seed-policy'); wantPause(h) }
  recovery.hold(h, Date.now())
  return h
}

/** Adds what the list says ran here when the last engine ended. */
export const restoreList = async (session: Session) => {
  try {
    const list = await firstList()
    // only the entries the restore adds count: a Files missing row has no directory at all
    const cleared = !(await opfsHasData(list.filter((e) => e.started !== false).map((e) => e.savePath || SHARED_ROOT)))
    let changed = false
    const restore = async (e: Persisted) => {
      if (e.started === false) return
      // Not a created torrent: it is read through a grant a reload ends, and only a gesture on the page brings it back.
      // Without it the first read throws, which libtorrent takes as a fatal disk error (the retries in
      // `createResilientStorage` wrap OPFS alone). The page sends `start-source` once it has the grant.
      if (e.saveTo === 'source') return
      const savePath = e.savePath || SHARED_ROOT
      // one the browser cannot read back is one it no longer has
      const resume = await get<Uint8Array>(resumeKey(e.infoHash)).catch(() => undefined)
      const bytes = await get<Uint8Array>(torrentKey(e.infoHash)).catch(() => undefined)
      if (cleared && resume?.byteLength) {
        await del(resumeKey(e.infoHash)).catch(() => {})
        e.started = false; changed = true; return
      }
      if (e.private !== true && ((bytes?.byteLength && isPrivateTorrent(bytes)) || (resume?.byteLength && resumeHasPrivateInfo(resume)))) {
        e.private = true
        changed = true
      }
      const isPriv = e.private === true
      const safeResume = resume?.byteLength && (!isPriv || resumeHasPrivateInfo(resume)) ? resume : undefined
      if (isPriv && resume?.byteLength && !safeResume) {
        await del(resumeKey(e.infoHash)).catch(() => {})
      }
      const places = isNativeSavePath(savePath) && await get<Places>(placesKey(e.infoHash)).catch(() => undefined)
      if (places) placesByPath.set(savePath, places)
      const written = isNativeSavePath(savePath) && await get<Record<number, number>>(writtenKey(e.infoHash)).catch(() => undefined)
      dropReader(session, e.infoHash)
      let h = safeResume ? session.addTorrentWithResume(safeResume, savePath) : NOT_ADDED
      const resumed = !addFailed(h)
      if (!resumed && bytes?.byteLength) h = session.addTorrentFile(bytes, savePath)
      // never a private one by its bare magnet, which asks the public DHT
      const bare = addFailed(h) && !isPriv
      if (bare) h = addMagnet(session, e.magnet, savePath)
      if (addFailed(h)) {
        e.started = false
        changed = true
        return
      }
      track(h, e.magnet, e.infoHash, savePath, e.ephemeral === true)
      const seeds = [...new Set([
        ...(bytes?.byteLength ? readTorrentWebSeeds(bytes) : []),
        ...(safeResume ? readTorrentWebSeeds(safeResume) : []),
      ])]
      if (seeds.length) initialWebSeedsByHandle.set(h, seeds)
      if (resumed) cameBack(h)
      if (isNativeSavePath(savePath)) {
        folderUnchecked.add(h)
        if (resumed && written) writtenByPath.set(savePath, written)
        // a saved state brings it back, and with none the torrent would fetch into a folder that takes no writes
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
      }
      // the resume blob carries the limit in force when it was saved, a window's trickle included,
      // so the entry decides, and an entry with no limit gets 0, which is none
      applyEntry(h, { ...e, downloadLimit: e.downloadLimit ?? 0 })
      needsPriorityReset.add(h)
      // The entry decides, as the resume blob restores libtorrent's own `paused`: a cache torrent parked when its blob
      // was written, and kept since, would come back stopped. A temporary one is started too, since a paused torrent
      // connects to nobody and could never fetch its metadata. `applyViewing` parks it once its layout is in and its
      // check is over.
      if (e.paused) { setStopReason(h, 'user'); wantPause(h) }
      else if (e.seedStopped) { setStopReason(h, 'seed-policy'); wantPause(h) }
      else wantStart(h)
      if (e.resumed) setCtrlFlag(h, 'userStarted', true)
      if (e.forced && !e.paused) { setCtrlFlag(h, 'forced', true); run(h) }
      if (e.seedBypass && !e.paused && !e.seedStopped) setCtrlFlag(h, 'seedBypass', true)
      if (e.overMobile) setCtrlFlag(h, 'overMobile', true)
      recovery.hold(h, Date.now())
      // Held like a page's add until the pump at its layout or past its check, as it comes back running and asked a web
      // source for up to 16 MiB before that pump (swarm rig, 2026-11-14). A saved state only under /cache, and none in
      // a folder, as releasing the hold would clear its upload mode.
      if (e.ephemeral && !isNativeSavePath(savePath) && (!resumed || isCacheSavePath(savePath))) {
        holdingUpload.add(h)
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
        // the others have their file list, and the first pump parks them
        if (bare) applyViewing(h)
      }
    }
    for (const e of list) await restore(e).catch((err) => { console.error('[worker] restore failed', err) })
    if (changed) await changeList(() => list)
  } catch (err) { console.error('[worker] restore failed', err) }
}

/**
 * Whether a row this device is not running fetches into browser storage rather than at its save path: a folder and
 * picked files take no writes, and a synced row has the other device's path. A torrent made here reads its own files,
 * unless it is not started, as the browser could keep no way back to them.
 */
const fetchesToBrowser = (e: Persisted) => isGrantedSavePath(e.savePath) && (e.saveTo !== 'source' || e.started === false)
// one meant for the folder keeps that choice and moves there once it finishes; a page's own only where it was chosen
// here, as another device's folder says nothing of what to keep on this one
const keptSaveTo = (e: Persisted, ephemeral = false) =>
  e.saveTo === 'source' ? undefined : e.saveTo ?? (isNativeSavePath(e.savePath) && !ephemeral ? 'folder' : undefined)

/**
 * Download on any number of rows this device is not running, with one read of the list, one state and one write, so
 * each tab draws the list once. With `places`, from files the person has in a folder, some elsewhere than at their path
 * there.
 */
export const startEntries = async (session: Session, infoHashes: unknown[], places?: Places) => {
  const byHash = new Map((await loadList()).map((e) => [e.infoHash, e]))
  const patches = new Map<string, Partial<Persisted>>()
  for (const infoHash of infoHashes) {
    const e = typeof infoHash === 'string' ? byHash.get(infoHash) : undefined
    if (!e) continue
    // A created torrent was never in a swarm, and its `savePath` is a key into handles the page registers with
    // `create-source`. Added here with none, its first read is a fatal disk error, and `started: true` would hide the
    // row and its Remove. The UI has no button for it, but a stale tab can still ask.
    if (e.saveTo === 'source') {
      post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Nothing to download this from. Create it again from the same files.', defaultMessage: 'Nothing to download this from. Create it again from the same files.' }) })
      continue
    }
    const savePath = places ? nativeSavePathFor(e.infoHash) : fetchesToBrowser(e) ? savePathFor(e.infoHash) : e.savePath || SHARED_ROOT
    const bytes = (await get(torrentKey(e.infoHash)))
    if (e.private === true && !bytes?.byteLength) {
      post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
      continue
    }
    if (places) await keepPlaces(e.infoHash, places)
    else if (fetchesToBrowser(e)) await forgetPlaces(e.infoHash)
    dropReader(session, e.infoHash)
    const h = bytes && bytes.byteLength
      ? session.addTorrentFile(bytes, savePath)
      : addMagnet(session, e.magnet, savePath)
    if (addFailed(h)) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); continue }
    // Pressing Download keeps the torrent. Left temporary, it would download straight back into the front of the
    // eviction queue. A Start it had as cache goes too, as the entry of an evicted one still carries `resumed`.
    track(h, e.magnet, e.infoHash, savePath, false)
    if (bytes?.byteLength) {
      const seeds = readTorrentWebSeeds(bytes)
      if (seeds.length) initialWebSeedsByHandle.set(h, seeds)
    }
    const wantedFiles = keptChoice(e, false)
    applyEntry(h, { ...e, wantedFiles })
    needsPriorityReset.add(h)
    if (places) session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
    recovery.hold(h, Date.now())
    patches.set(e.infoHash, {
      savePath, saveTo: keptSaveTo(e), wantedFiles,
      started: true, paused: false, resumed: false, forced: false, seedStopped: false, seedBypass: false, ephemeral: false, lastUsedAt: Date.now(),
    })
  }
  if (!patches.size) return
  // before the entries change, so the live rows replace the ghosts in the same render
  postState()
  // a patch, as an upsert keeps the save path the entry had
  await patchEntries(patches)
}

// whether each file it needs is found; the check that follows decides whether they are the right ones
export const startFromFolders = async (live: Session, ih: string): Promise<boolean> => {
  const entry = (await loadList()).find((e) => e.infoHash === ih)
  const bytes = await get<Uint8Array>(torrentKey(ih))
  const listed = (bytes && (await readTorrentFile(bytes))?.files) || []
  const files = needed(listed.map(({ name, size, index }) => ({ path: name, size, index })), entry?.wantedFiles)
  const places = await get<Places>(placesKey(ih))
  const [found] = files.length ? await findFilms(folders, [{ files, places }]) : []
  await inLane(async () => {
    if (handleOf(ih) !== undefined) return
    if (typeof found === 'object') await startEntries(live, [ih], { ...places, ...found })
    // or a page would go on asking for access to a file that is not the torrent's
    else await forgetPlaces(ih)
  })
  return handleOf(ih) !== undefined
}

// an add a plugin made carries an id its answer names, so the tab that asked settles it and no tab shows it; `already`
// says the library kept the torrent before this add
export const answerAdd = (m: { addId?: unknown }, msg: { type: 'added' | 'add-failed', [key: string]: unknown }, already = false) =>
  post(typeof m.addId === 'string' ? { ...msg, addId: m.addId, ...(already && { already }) } : msg)

// a deliberate add of a torrent held as cache keeps it
const keepInLibrary = async (
  h: number,
  ih: string,
  options?: { paused?: boolean, patch?: Partial<Persisted> },
) => {
  ephemeralHandles.delete(h)
  clearStopReason(h, 'seed-policy')
  setCtrlFlag(h, 'seedBypass', false)
  // Started too, as `applyViewing` parked it when its last viewer left: it would sit at Queued for good, with no Resume
  // and with `recovery` reading `cache-idle` as stopped on purpose.
  if (options?.paused) {
    setStopReason(h, 'user')
    wantPause(h)
    session?.pauseTorrent(h)
  } else wake(h)
  // a kept download is never windowed, so what its window dropped downloads again
  if (activeViewers(h).length) applyViewing(h)
  await patchList(ih, { ephemeral: false, seedStopped: false, seedBypass: false, lastUsedAt: Date.now(), ...options?.patch })
}

/** What the question about an add was answered, as either add brings it. With no `firstLast` nobody was asked. */
const answersOf = (m: Message) => ({
  // somebody answered, so what it was set to before goes: with every file ticked, none left out earlier stays out
  answered: typeof m.firstLast === 'boolean',
  wanted: Array.isArray(m.wanted) ? m.wanted.map((n: unknown) => Number(n) | 0) : undefined,
  firstLast: m.firstLast === true,
  // here and not in a `set-location` after it: `add-torrent-file` is unqueued, so that would find no entry
  saveTo: m.saveTo === 'browser' || m.saveTo === 'folder' ? { saveTo: m.saveTo as SaveLocation } : {},
})

/** What a torrent being added is set to: the answers over what its entry had. */
const setAs = (m: Message, known: Persisted | undefined, ephemeral: boolean): Partial<Persisted> => {
  const { answered, wanted, firstLast } = answersOf(m)
  return { ...known, ...(answered
    ? { wantedFiles: wanted, firstLast, switches: (known?.switches ?? 0) & ~TORRENT_FLAG.sequentialDownload }
    : { wantedFiles: wanted ?? keptChoice(known, ephemeral) }) }
}

/** The answers as its entry has them, where the merge would keep what an entry this device is not running had. */
const listedAs = (h: number, m: Message): Partial<Persisted> => {
  const { answered, wanted, firstLast, saveTo } = answersOf(m)
  return {
    ...(answered ? { wantedFiles: wanted, firstLast: firstLast || undefined, switches: switchesByHandle.get(h), saveTo: undefined } : {}),
    ...saveTo,
  }
}

/** The answers the engine takes at once, with no file list. */
const startAs = (live: Session, h: number, m: Message) => {
  if (m.sequential === true) setSwitches(h, TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
  if (m.paused === true) { setStopReason(h, 'user'); wantPause(h) }
  if (m.top === true) live.moveInQueue(h, 'top')
}

/** An add of a torrent held as cache: it stays, set to the answers. */
const keepCached = async (live: Session, h: number, ih: string, m: Message, patch: Partial<Persisted> = {}) => {
  const { answered, wanted, firstLast, saveTo } = answersOf(m)
  if (answered) {
    if (!live.files(h)) needsPriorityReset.add(h)
    await setPlan(h, { wanted, firstLast })
    setSwitches(h, m.sequential === true ? TORRENT_FLAG.sequentialDownload : 0, TORRENT_FLAG.sequentialDownload)
    if (m.paused !== true) wake(h, 'user')
  } else await wantAll(h)
  if (m.top === true) live.moveInQueue(h, 'top')
  await keepInLibrary(h, ih, {
    paused: m.paused === true,
    patch: { ...(answered ? { paused: m.paused === true, switches: switchesByHandle.get(h) } : {}), ...patch, ...saveTo },
  })
  if (m.top === true) await keepQueueOrder(live)
}

export const addFromMagnet = async (session: Session, m: Message) => {
  const asked = magnetInfoHash(m.magnet)
  const running = asked ? [...infoHashByHandle].find(([, hash]) => sameInfoHash(hash, asked)) : undefined
  if (running) {
    const [existing, ih] = running
    const already = !ephemeralHandles.has(existing)
    if (m.ephemeral) touchUsed(existing)
    else if (already) await keepInLibrary(existing, ih)
    else await keepCached(session, existing, ih, m)
    answerAdd(m, { type: 'added', handle: existing, magnet: magnetByHandle.get(existing) || m.magnet }, already)
  } else {
    // bytes already on disk stay where they were written, so a re-add never orphans the old directory
    const known = asked ? (await loadList()).find((e) => sameInfoHash(e.infoHash, asked)) : undefined
    // the entry's own spelling of the hash, and its magnet with it, as the page joins the two by that hash
    const ih = known?.infoHash ?? asked
    const magnet = known && known.infoHash !== asked ? known.magnet : m.magnet
    // a torrent already in the library is not cache, whatever opened it, or it would park when the player closes
    const ephemeral = staysEphemeral(known, m.ephemeral === true)
    const elsewhere = !!known && fetchesToBrowser(known)
    const savePath = m.savePath || (!elsewhere && known?.savePath) || (ephemeral && ih ? cacheSavePathFor(ih) : savePathFor(ih))
    let h: number
    if (known?.private === true) {
      const bytes = ih ? await get(torrentKey(ih)).catch(() => undefined) : undefined
      if (!bytes?.byteLength) {
        answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
        return
      }
      dropReader(session, ih)
      h = session.addTorrentFile(bytes, savePath)
      if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be read', defaultMessage: 'That torrent could not be read' }) }); return }
    } else {
      dropReader(session, ih)
      h = addMagnet(session, magnet, savePath)
      if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) }); return }
    }
    track(h, magnet, ih, savePath, ephemeral)
    applyEntry(h, setAs(m, known, ephemeral))
    startAs(session, h, m)
    // the pass writes the files the person chose; it never parks a library torrent
    if ((known || answersOf(m).answered) && !ephemeral) needsPriorityReset.add(h)
    // A hold settles the priorities in the first pump after the metadata, where `applyViewing` parks a cache
    // torrent with no viewer: a page-opened one gets its file list and stops. Only when asked for: a player claims
    // its viewer a round trip after that pump, and a park in between would cost the swarm just built.
    if (m.hold === true) {
      needsPriorityReset.add(h)
      if (ephemeral) {
        holdingUpload.add(h)
        session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
        applyViewing(h)
      }
    }
    recovery.hold(h, Date.now())
    if (elsewhere) await forgetPlaces(known.infoHash)
    const at = Date.now()
    // started and paused written out, as this add is what clears an eviction's tombstone
    if (ih) await upsertList(
      { infoHash: ih, magnet, savePath, addedAt: at, lastUsedAt: at, ephemeral, started: true, paused: m.paused === true },
      { ...(elsewhere ? { savePath, saveTo: keptSaveTo(known, ephemeral) } : {}), ...listedAs(h, m) },
    )
    if (m.top === true) await keepQueueOrder(session)
    answerAdd(m, { type: 'added', handle: h, magnet })
    // now rather than on the next pass: a player claims a torrent from a state, and its claim starts it past the
    // engine's queue (494 ms of a first watch's 588 ms from the add to the first connection, swarm rig, 2026-11-17)
    postState()
    findWebrtcPeers()
    void runStorageBudget()
  }
}

export const createSource = async (session: Session, m: Message) => {
  // A torrent made from the person's own files, hashed and checked by the page. The stored .torrent is the only
  // copy of its metadata: with no swarm to ask, a magnet alone could never resolve on the next load.
  const ih: string = m.infoHash
  const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
  const bytes = m.bytes as Uint8Array
  if (typeof ih !== 'string' || !ih || !fileHandles.length || !bytes?.byteLength) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'That torrent could not be created', defaultMessage: 'That torrent could not be created' }) })
    return
  }
  // a `null` is a pad file, and the page throws before sending if a real one is missing
  if (!fileHandles.some((handle) => handle)) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
    return
  }
  // not compared with `m.files`, which is capped: hybrid-storage compares the count with libtorrent's own file list
  await set(torrentKey(ih), bytes)
  const h = addSource(session, { infoHash: ih, magnet: m.magnet, bytes, handles: fileHandles, paused: false })
  if (h === null) {
    await del(torrentKey(ih)).catch(() => {})
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The engine refused the torrent that was just built', defaultMessage: 'The engine refused the torrent that was just built' }) })
    return
  }
  const at = Date.now()
  await upsertList({
    infoHash: ih,
    magnet: m.magnet,
    savePath: sourceSavePathFor(ih),
    addedAt: at,
    lastUsedAt: at,
    ephemeral: false,
    // False when the page could keep no handle, which makes it a ghost on the next load. Started, it would show
    // nowhere and could not be removed, as the page's waiting list skips a source with no stored handle. Absent
    // means true, for an older client.
    started: m.reopenable !== false,
    paused: false,
    saveTo: 'source',
    ...syncedMetadata({ name: m.name, size: m.size, files: m.files }),
    ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}),
  })
  post({ type: 'added', handle: h, magnet: m.magnet })
}

export const startSource = async (session: Session, m: Message) => {
  // sent by the page on a later load, once it has a read grant again: see the restore loop
  const ih: string = m.infoHash
  const fileHandles = (m.handles ?? []) as (SourceRef | null)[]
  if (typeof ih !== 'string' || !ih || !fileHandles.length) return
  if (!fileHandles.some((handle) => handle)) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Some of those files could not be opened', defaultMessage: 'Some of those files could not be opened' }) })
    return
  }
  // not an error: every tab with the stored handle regains the grant on its own and asks
  const running = [...infoHashByHandle].find(([, hash]) => hash === ih)?.[0]
  if (running !== undefined && sourceHandles.has(sourceSavePathFor(ih))) {
    post({ type: 'added', handle: running, magnet: magnetByHandle.get(running) ?? '' })
    return
  }
  const bytes = (await get(torrentKey(ih)))
  if (!bytes?.byteLength) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The torrent this was built from is no longer stored', defaultMessage: 'The torrent this was built from is no longer stored' }) })
    return
  }
  const entry = (await loadList()).find((e) => e.infoHash === ih)
  // its own link was opened before its files were allowed again, and the torrent that added has none of them
  if (running !== undefined && handles.includes(running)) {
    failReads(running, TORRENT_REMOVED)
    session.removeTorrent(running, false)
    untrack(running)
  }
  const h = addSource(session, {
    infoHash: ih,
    magnet: entry?.magnet ?? m.magnet ?? '',
    bytes,
    handles: fileHandles,
    paused: entry?.paused === true,
    seedStopped: entry?.seedStopped === true,
    ephemeral: entry?.ephemeral === true,
  })
  if (h === null) { post({ type: 'add-failed', message: forPage.formatMessage({ id: 'The engine refused that torrent', defaultMessage: 'The engine refused that torrent' }) }); return }
  applyEntry(h, entry)
  needsPriorityReset.add(h)
  if (entry?.forced && !entry.paused) { setCtrlFlag(h, 'forced', true); run(h) }
  if (entry?.seedBypass && !entry.paused && !entry.seedStopped) setCtrlFlag(h, 'seedBypass', true)
  await patchList(ih, { started: true, lastUsedAt: Date.now() })
  post({ type: 'added', handle: h, magnet: entry?.magnet ?? '' })
}

export const addFromFile = async (session: Session, m: Message) => {
  // The page reads the infohash and asks for `/dl/<infoHash>`. One sent without a save path shares the root.
  const savePath = m.savePath || SHARED_ROOT
  const bytes = m.bytes as Uint8Array
  const file = await readTorrentFile(bytes)
  const named = file && magnetInfoHash(file.magnet)
  dropReader(session, named)
  // by its hash first: the engine gives a hybrid torrent that came by its v1 magnet a second handle for its file
  const h = handleOf(named) ?? session.addTorrentFile(bytes, savePath)
  if (addFailed(h)) { answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'That file is not a valid .torrent', defaultMessage: 'That file is not a valid .torrent' }) }); return }
  const { wanted, firstLast, saveTo } = answersOf(m)
  // The engine answers a torrent it already holds with that torrent's handle, whose entry stays as it is. The page
  // is told, as it cannot see one whose hash the poll below has yet to find. A non-temporary add keeps one the
  // player holds.
  if (handles.includes(h)) {
    const cached = !m.ephemeral && ephemeralHandles.has(h) ? infoHashByHandle.get(h) : undefined
    if (cached) {
      await set(torrentKey(cached), bytes)
      await keepCached(session, h, cached, m, isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {})
    } else if (m.ephemeral && ephemeralHandles.has(h)) {
      touchUsed(h)
    }
    answerAdd(m, { type: 'added', handle: h, magnet: magnetByHandle.get(h) ?? '' }, !cached)
    if (!cached && !m.ephemeral && typeof m.addId !== 'string') {
      post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }) })
    }
    return
  }
  // its hashes alone, from the first state on: the page draws a torrent without them beside its own entry, as two
  let made = file?.magnet.replace(/&dn=.*/, '') ?? ''
  track(h, made, named, savePath, m.ephemeral === true)
  const fileSeeds = readTorrentWebSeeds(bytes)
  if (fileSeeds.length) initialWebSeedsByHandle.set(h, fileSeeds)
  if (networkSettings.disableDht || networkSettings.disablePex) applyDiscoveryFlags(h)
  // The add dialog's answers. Held in upload mode until the pump writes the plan: a .torrent has its layout from
  // the add, so libtorrent would ask for pieces before that pump, which is also where the pause lands.
  if (wanted || firstLast || m.paused === true) {
    planByHandle.set(h, { wanted, firstLast })
    needsPriorityReset.add(h)
    holdingUpload.add(h)
    session.setFlags(h, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  }
  startAs(session, h, m)
  recovery.hold(h, Date.now())
  // a tick brings its add alert with its files, so its row has its name at once
  session.tick()
  pumpAlerts(session)
  let hash = named
  for (let i = 0; i < 40 && !hash && !(hash = session.infohash(h)); i++) await new Promise((r) => setTimeout(r, 250))
  // read before the check below, as nothing may wait between that check and the track
  const known = (await loadList()).find((e) => sameInfoHash(e.infoHash, hash))
  // removed during the poll, and tracking it again would bring back a torrent with no entry
  if (!handles.includes(h)) return
  if (!hash) {
    session.removeTorrent(h, true)
    untrack(h)
    answerAdd(m, { type: 'add-failed', message: forPage.formatMessage({ id: 'Could not read that torrent', defaultMessage: 'Could not read that torrent' }) })
    return
  }
  // the listed spelling of its hash, else the one it was asked for by, as with an add by magnet
  const asked = typeof m.magnet === 'string' ? magnetInfoHash(m.magnet) : null
  const ih = known?.infoHash ?? (asked && sameInfoHash(asked, hash) ? asked : hash)
  // The magnet is the torrent's identity in the list, the /watch url and the player: the one it came by, else the
  // listed one, and only if spelled as `ih`, by which the page joins a running torrent to its entry. Else it is
  // made of the hashes. `session.infohash` gives 64 hex characters for a v2-only torrent, which `parse_magnet_uri`
  // refuses after `urn:btih:`. The v1 form must not change, as stored entries are compared with it.
  if (!made) {
    const v2 = session.infohashV2(h)
    made = 'magnet:?' + [
      ...(hash.length === 40 ? [`xt=urn:btih:${hash}`] : []),
      // `1220` is the multihash prefix, sha2-256 of 32 bytes: part of the urn, never of the id
      ...(v2 ? [`xt=urn:btmh:1220${v2}`] : []),
    ].join('&')
  }
  const magnet = [asked && m.magnet, known?.magnet].find((given) => given && magnetInfoHash(given) === ih) ?? made
  track(h, magnet, ih, savePath, staysEphemeral(known, m.ephemeral === true))
  // the add's own answers over what the entry had, as the upsert below merges them
  applyEntry(h, setAs(m, known, m.ephemeral === true))
  // libtorrent takes super seeding off an unfinished torrent itself, but only as its check ends
  if (known?.switches) session.setFlags(h, 0, TORRENT_FLAG.superSeeding)
  if (known && !ephemeralHandles.has(h)) needsPriorityReset.add(h)
  await set(torrentKey(ih), bytes)
  if (known && fetchesToBrowser(known)) await forgetPlaces(ih)
  const addedAt = Date.now()
  // the session's pause, not the add's: a Pause sent during the poll above had no entry to write itself into
  await upsertList(
    { infoHash: ih, magnet, savePath, addedAt, lastUsedAt: addedAt, ephemeral: m.ephemeral === true, started: true, paused: isUserPaused(h), wantedFiles: wanted, firstLast: firstLast || undefined, switches: switchesByHandle.get(h), ...saveTo, ...(m.created === true ? { created: true } : {}), ...(isPrivateTorrent(bytes) || session.isPrivate?.(h) === true ? { private: true } : {}) },
    // what the merge would keep of an entry this device is not running, though the engine was told otherwise
    {
      savePath,
      ...(known && fetchesToBrowser(known) ? { saveTo: keptSaveTo(known, m.ephemeral === true) } : {}),
      ...listedAs(h, m),
    },
  )
  // the row its entry stands for, or the page draws it as one still starting until the next state
  postState()
  if (m.top === true) await keepQueueOrder(session)
  // Here and not by the page: this handler is unqueued and polls for up to ten seconds, so the page's release would
  // run before the entry above, which is what claims the directory.
  reserveStorage(hash, false)
  answerAdd(m, { type: 'added', handle: h, magnet })
}

export const importList = async (session: Session, m: Message) => {
  const removals = await changeRemovals((prev) => mergeRemovals(prev, m.removed))
  let dropped: Persisted[] = []
  let changed = false
  const newlyPrivate: string[] = []
  await changeList((prev) => {
    newlyPrivate.length = 0
    const applied = applyRemovals(prev, Array.isArray(m.list) ? m.list : [], removals)
    const { list } = applied
    dropped = prev.filter((e) => !list.includes(e))
    changed = dropped.length > 0
    const byHash = new Map(list.map((e) => [e.infoHash, e]))
    for (const e of applied.incoming) {
      if (!e || typeof e.infoHash !== 'string' || !e.magnet) continue
      const meta = syncedMetadata(e)
      const mine = byHash.get(e.infoHash)
      if (mine) {
        // This device's entry wins, as it describes this browser. Metadata only fills a gap.
        const filled = filledMetadata(mine, e)
        if (filled.name !== mine.name || filled.size !== mine.size || filled.files !== mine.files) { Object.assign(mine, filled); changed = true }
        if (e.private === true && mine.private !== true) {
          mine.private = true
          newlyPrivate.push(mine.infoHash)
          changed = true
        }
        // The counters take the highest of each instead, as both devices add to them: a maximum survives whole-file
        // writes racing each other, where a lost one is published in full by the next.
        const merged = mergeTotals(storedTotals(mine), storedTotals(e))
        const higher = TOTAL_KEYS.filter((key) => (mine[key] ?? 0) !== merged[key])
        // each pass of an open page imports, and starting a running torrent's count over puts off its writes
        if (!higher.length) continue
        // or the next write puts a running torrent's lower totals back
        const running = handles.find((h) => infoHashByHandle.get(h) === mine.infoHash)
        if (running !== undefined) {
          totalsStored.set(running, mergeTotals(totalsOf(running), merged))
          const st = session.status(running)
          if (st) totalsAtWrite.set(running, readingOf(st))
        }
        for (const key of higher) mine[key] = merged[key]
        changed = true
        continue
      }
      // a library entry, as a cache one is device-local, with the counters the other device has of it
      const entry: Persisted = { infoHash: e.infoHash, magnet: e.magnet, savePath: e.savePath || SHARED_ROOT, addedAt: e.addedAt || Date.now(), started: false, ephemeral: false, ...meta, ...storedTotals(e), ...(e.private === true ? { private: true } : {}) }
      list.push(entry)
      byHash.set(entry.infoHash, entry)
      changed = true
    }
    return list
  })
  for (const e of dropped) await forgetStored(e.infoHash)
  const stoppedPatches = new Map<string, Partial<Persisted>>()
  for (const ih of newlyPrivate) {
    const h = handles.find((x) => infoHashByHandle.get(x) === ih)
    if (h !== undefined && session.isPrivate?.(h) !== true) {
      failReads(h, TORRENT_PAUSED)
      session.removeTorrent(h, false)
      untrack(h)
      stoppedPatches.set(ih, { started: false })
    }
  }
  if (stoppedPatches.size) {
    await patchEntries(stoppedPatches, true)
    changed = true
  }
  if (changed) tellList({ synced: true })
}
