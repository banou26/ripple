import { get, del } from 'idb-keyval'
import { TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session } from 'libtorrent-wasm'
import type { SaveLocation } from './library'
import type { Film } from './moved-files'
import { CHECKING_STATES } from './recovery'
import { resumeKey, torrentKey } from './library'
import { isNativeSavePath, isSourceSavePath, nativeSavePathFor, sourceSavePathFor } from './hybrid-storage'
import { findFilms, isGone } from './moved-files'
import { currentLocation, savePathIn } from './save-location'
import type { SourceRef } from './walk-source'
import { fileFrom } from './walk-source'
import { forPage } from '../i18n/said'
import {
  session, folders, waiting, placesByPath, writtenByPath, sourceHandles, handles, byHandle, handleSet, magnetByHandle,
  infoHashByHandle, savePathByHandle, recovery, addFailed, addMagnet, post, ephemeralHandles, track, untrack, planByHandle,
  failReads, viewers, inLane,
} from './worker-state'
import { hasBytes } from './worker-pieces'
import { handleControl, isUserPaused, setStopReason, setCtrlFlag, wantPause, wantStart, run } from './worker-control'
import { loadList, patchList, keepPlaces, forgetPlaces } from './worker-list'
import { totalsOf, applyEntry } from './worker-entry'
import { resumeSaved, keepTorrentFile, isPrivateEntry } from './worker-resume'
import { dropReader } from './worker-magnet'
import { releaseStorage } from './worker-space'
import { needsPriorityReset } from './worker-viewing'

// Folder torrents whose files are to be looked for: restored, checked again, or with a read that found no file. The
// engine trusts a saved state without asking the storage (`no_verify_files`): with its files deleted, a torrent came
// back seeding at progress 1 (libtorrent-wasm 0.3.28), and a running one stays at 100% while each peer's request is
// refused (0.3.37).
export const folderUnchecked = handleSet()
/** Those with a read that found no file, checked whole again even when it is back: another may have taken its name. */
const lost = handleSet()
/**
 * When a read may have a torrent looked for again that was left as it was, as a folder refused to be read. A peer asks
 * many times a second, and each look goes through every file of the other folders.
 */
export const nextLook = byHandle<number>()
const LOOK_AGAIN_MS = 10 * 60_000

/** The files a torrent has to have in a folder: not pads and empty files, and not those left out. */
export const needed = (files: (Film['files'][number] & { pad?: boolean })[], wanted?: number[]): Film['files'] => {
  const keep = wanted && new Set(wanted)
  return files.filter(({ index, size, pad }) => !pad && size > 0 && (!keep || keep.has(index)))
}
const neededHere = (h: number) =>
  needed(session?.files(h)?.files.map((file, index) => ({ ...file, index })) ?? [], planByHandle.get(h)?.wanted)

/**
 * Whether a file of the person's own is still the one its pieces were checked in, as a peer would be given whatever
 * another program wrote to it since. A check over one still being written is held to the time it found first: refused,
 * it would start over at every write.
 */
export const asChecked = (savePath: string, fileIndex: number, written: number): boolean => {
  let checked = writtenByPath.get(savePath)
  if (!checked) writtenByPath.set(savePath, checked = {})
  if (checked[fileIndex] === written) return true
  const h = handles.find((x) => savePathByHandle.get(x) === savePath)
  if (h === undefined) return false
  const st = session?.status(h)
  if (checked[fileIndex] !== undefined) return !st || CHECKING_STATES.has(st.state)
  checked[fileIndex] = written
  // kept with the saved state, which is otherwise written again only when that changes
  resumeSaved.delete(h)
  return true
}

const checkSource = async (h: number) => {
  const ih = infoHashByHandle.get(h)
  // a read before this one had it added again
  if (!ih || !session) return
  const refs = sourceHandles.get(sourceSavePathFor(ih)) ?? []
  // a byte of each is read, as a `File` goes on giving the size of one that is gone
  const whole = await Promise.all(neededHere(h).map(async ({ index, size }) => {
    const file = await fileFrom(refs[index] as SourceRef)
    await file.slice(0, 1).arrayBuffer()
    return file.size >= size
  })).catch((error: unknown) => { if (isGone(error)) return [false]; throw error })
  await (whole.includes(false) ? releaseMissing(session, h, ih) : relocate(session, h, ih, 'source'))
}

/**
 * What the storage asks when a read finds a file of the person's own gone, changed or too short: whether the torrent
 * does without it. One the person left out then reads as zeroes, so that a check goes on past it, but never for bytes
 * the torrent says it holds, as those go to a peer. Any other file is looked for.
 */
export const doesWithout = (savePath: string, fileIndex: number, offset: number, len: number): boolean => {
  const h = handles.find((x) => savePathByHandle.get(x) === savePath)
  const made = isSourceSavePath(savePath)
  // the next read says it again, once the browser has allowed every place it may be in
  if (h === undefined || (waiting && !made)) return false
  const wanted = planByHandle.get(h)?.wanted
  if (wanted && !wanted.includes(fileIndex)) return !hasBytes(h, fileIndex, offset, len)
  if (made) void inLane(() => checkSource(h))
  else if (Date.now() >= (nextLook.get(h) ?? 0)) { folderUnchecked.add(h); lost.add(h) }
  return false
}

/**
 * For a torrent in the person's own files with one that is nowhere or was changed. A folder takes no writes, so its
 * Download fetches into browser storage, and the move into the folder follows when it finishes.
 */
const releaseMissing = (live: Session, h: number, ih: string) =>
  releaseStorage(live, h, ih, forPage.formatMessage({ id: 'Files missing', defaultMessage: 'Files missing' }))

/** Whether the check of the person's own files ended with a wanted byte missing, which nothing can fetch there. */
const failedCheck = (h: number): boolean => {
  const savePath = savePathByHandle.get(h)
  return (isSourceSavePath(savePath) || (!waiting && isNativeSavePath(savePath)))
    && session?.status(h)?.state === 3
    && neededHere(h).some(({ index, size }) => !hasBytes(h, index, 0, size))
}

let looking = false
/**
 * Looks without holding up the commands. A torrent whose files were found elsewhere, or that a read found gone, is
 * checked whole before it is shared again.
 */
const lookForFiles = async (live: Session) => {
  const films = [...folderUnchecked].flatMap((h) => {
    const ih = infoHashByHandle.get(h)
    return ih && live.files(h) ? [{ h, ih, files: neededHere(h), places: placesByPath.get(nativeSavePathFor(ih)) }] : []
  })
  for (const { h } of films) folderUnchecked.delete(h)
  const asked = folders
  const answers = await findFilms(asked, films)
  for (const [i, { h, ih, places }] of films.entries()) {
    const found = answers[i] ?? 'unknown'
    await inLane(async () => {
      if (!isNativeSavePath(savePathByHandle.get(h))) return
      if (typeof found === 'object') {
        const moved = Object.keys(found).length > 0
        if (moved) await keepPlaces(ih, { ...places, ...found })
        if (moved || lost.has(h)) await relocate(live, h, ih, 'folder')
      // a folder offered since the walk began may have it
      } else if (folders !== asked) folderUnchecked.add(h)
      else if (found === 'missing') await releaseMissing(live, h, ih)
      else nextLook.set(h, Date.now() + LOOK_AGAIN_MS)
    })
  }
}

/** On every pump: looks for the person's own files that are gone, and gives up a torrent whose check of them failed. */
export const tendOwnFiles = (live: Session) => {
  if (folderUnchecked.size && !waiting && !looking) {
    looking = true
    void lookForFiles(live).finally(() => { looking = false })
  }
  for (const h of handles) {
    const ih = infoHashByHandle.get(h)
    // asked again in its turn, as a look before it may have had the torrent added again
    if (ih && failedCheck(h)) void inLane(async () => { if (failedCheck(h)) await releaseMissing(live, h, ih) })
  }
}

/**
 * Points a torrent at the other storage, or at the person's own files again where they moved or were written to. The
 * page has copied the files by now, as it has the folder's handle.
 *
 * `removeTorrent` deletes the files only when leaving browser storage, where they are Ripple's own copy: in a folder
 * they are the person's. The resume blob always goes, as it describes the old path, and the re-add then checks the
 * files.
 */
const relocate = async (live: Session, h: number, ih: string, to: SaveLocation) => {
  const from = currentLocation(savePathByHandle.get(h))
  const magnet = magnetByHandle.get(h) ?? ''
  const savePath = savePathIn(to, ih)
  const wasPaused = isUserPaused(h)
  const prevCtrl = handleControl.get(h)
  const wasSeedStopped = prevCtrl?.stop === 'seed-policy'
  const wasStarted = prevCtrl?.userStarted === true
  const wasForced = prevCtrl?.forced === true
  const wasSeedBypass = prevCtrl?.seedBypass === true
  const wasEphemeral = ephemeralHandles.has(h)
  const entry = (await loadList()).find((e) => e.infoHash === ih)
  const saveTo = from === to ? entry?.saveTo : to
  const isPriv = isPrivateEntry(h, entry, live)

  // a private torrent never falls back to a bare magnet, which announces its infohash on the public DHT, so nothing is
  // torn down before its .torrent is known to be stored
  const resume = await get(resumeKey(ih)).catch(() => undefined)
  if (resume?.byteLength) await keepTorrentFile(ih, resume, magnet).catch(() => {})
  const bytes = await get(torrentKey(ih)).catch(() => undefined)
  if (isPriv && !bytes?.byteLength) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'This private torrent needs its .torrent file. Add it again.', defaultMessage: 'This private torrent needs its .torrent file. Add it again.' }) })
    return
  }

  const totals = totalsOf(h)
  failReads(h, forPage.formatMessage({ id: 'files moved', defaultMessage: 'files moved' }))
  live.removeTorrent(h, from === 'browser')
  untrack(h)
  await del(resumeKey(ih)).catch(() => {})
  if (from !== to) await forgetPlaces(ih)

  dropReader(live, ih)
  // `isPriv` returned above when there is none
  const next = bytes?.byteLength
    ? live.addTorrentFile(bytes, savePath)
    : addMagnet(live, magnet, savePath)
  if (addFailed(next)) {
    post({ type: 'add-failed', message: forPage.formatMessage({ id: 'Moving the files left the torrent unaddable', defaultMessage: 'Moving the files left the torrent unaddable' }) })
    await patchList(ih, { savePath, saveTo, started: false })
    return
  }
  track(next, magnet, ih, savePath, wasEphemeral)
  applyEntry(next, { ...entry, ...totals })
  needsPriorityReset.add(next)
  // Upload only outside browser storage: that backend refuses every write, and a refused write reaches libtorrent as a
  // fatal disk error.
  if (to !== 'browser') live.setFlags(next, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  if (wasPaused) { setStopReason(next, 'user'); wantPause(next) }
  else if (wasSeedStopped) { setStopReason(next, 'seed-policy'); wantPause(next) }
  else wantStart(next)
  if (wasStarted) setCtrlFlag(next, 'userStarted', true)
  if (wasForced && !wasPaused) { setCtrlFlag(next, 'forced', true); run(next) }
  if (wasSeedBypass && !wasPaused && !wasSeedStopped) setCtrlFlag(next, 'seedBypass', true)
  recovery.hold(next, Date.now())
  await patchList(ih, { savePath, saveTo, started: true })
}

/**
 * The moves asked for, by info hash, until nobody watches or saves the torrent: a move ends every read of it, and the
 * next ones wait for its pieces to be checked again, at about 40 MB/s in a folder.
 */
export const movesDue = new Map<string, SaveLocation>()
export const moveUnread = async (live: Session) => {
  for (const [ih, to] of [...movesDue]) {
    // by hash, since a handle kept from before may name another torrent by now
    const h = handles.find((x) => infoHashByHandle.get(x) === ih)
    if (h !== undefined && viewers.has(h)) continue
    movesDue.delete(ih)
    if (h !== undefined && currentLocation(savePathByHandle.get(h)) !== to) await relocate(live, h, ih, to)
  }
}
