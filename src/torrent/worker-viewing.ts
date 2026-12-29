import { PRIORITY, TORRENT_FLAG } from 'libtorrent-wasm'
import type { Session, TorrentFiles } from 'libtorrent-wasm'
import type { FileGeometry, Range, WindowPlan } from './window-plan'
import { pickVideoFile } from './pick-video'
import { READ_SIZE, deadlineStepMsFor, shouldReanchor, windowBytes, windowPiecesFor } from './stream-plan'
import { CHECKING_STATES } from './recovery'
import { chunksReached, piecesOf, piecesOfChunk, planWindow, shouldTrickle } from './window-plan'
import { DEMO_SAVE_PATH } from './constants'
import { SHARED_ROOT, isCacheSavePath } from './library'
import { hasPiece } from './downloaded-ranges'
import { ownPieces, piecePlan, planIsDefault, tailOf } from './piece-plan'
import {
  session, storage, handles, byHandle, handleSet, infoHashByHandle, savePathByHandle, recovery, ephemeralHandles, planByHandle,
  readsByHandle, waitedOn, viewers, retryRefused,
} from './worker-state'
import type { Viewer } from './worker-state'
import { filePieceRange, allHeld, hasBytes } from './worker-pieces'
import {
  stopReasonOf, isUserPaused, isCacheIdle, isSeedStopped, isStoppedOnPurpose, isForced, isUserStarted, hasSeedBypass,
  setStopReason, clearStopReason, setCtrlFlag, wantPause, run, wake, releaseHold,
} from './worker-control'
import { patchList, touchUsed } from './worker-list'
import { switchesByHandle, PREPARE_BYTES_PER_SECOND, prepareCap, trickling, downloadLimitOf } from './worker-entry'
import { clearResumeIfSafe, persistResume } from './worker-resume'
import { policyWantsStop, resumeFromPolicy } from './worker-seeding'
import {
  cache, lastReadAt, bounded, roomLeft, RECLAIM_POLL_MS, measureSpace, settleAfterDelete, storageFull, budgetPassRunning,
  runStorageBudget,
} from './worker-space'

// Parked torrents a read woke, which nothing else parks again. The pump does once no read waits and none without a
// viewer has come for PARK_AFTER_READ_MS: a save asks for its next chunk at once, or for a failed one within 3 s.
export const wokenByRead = handleSet()
const PARK_AFTER_READ_MS = 5_000

// When each torrent's last viewer went. A temporary one is parked a moment later: the next episode is often another file of
// it, opened as the last one goes, and a park closes every connection (2026-12-26: a swarm had them back after 0.6 to
// 1.8 s, a friend in the browser after 4 to 6 s, or not within 45).
const leftAt = byHandle<number>()
const PARK_AFTER_LEFT_MS = 1_000

// Priorities ride in resume data, so a torrent saved while one file streamed comes back with the others skipped. The
// pump writes its own once the layout lands, unless a viewer has planned a window by then.
export const needsPriorityReset = handleSet()

export const waitedOnMissing = (h: number) => [...readsByHandle.get(h)?.values() ?? []]
  .some((r) => (!r.viewer || viewers.get(h)?.has(r.viewer)) && !hasBytes(h, r.fileIndex, r.offset, r.len))

const finishFullDrop = async (h: number, before: number | undefined) => {
  if (before !== undefined) await settleAfterDelete(before)
  if ((await persistResume(h)) !== 'saved') await clearResumeIfSafe(h)
}

let preparing = false
const playerHeld = (h: number, v: Viewer): boolean => {
  const w = windows.get(h)
  if (w && w.fileIndex === v.fileIndex) return allHeld(h, w.ahead)
  return hasBytes(h, v.fileIndex, v.fromOffset, Infinity)
}
const playersHeld = () => [...viewers].every(([h, watching]) => [...watching.values()]
  .every((v) => v.held || v.bulk || v.prepare || playerHeld(h, v)))
const preparedHandles = () => [...viewers].filter(([, watching]) => [...watching.values()].some((v) => v.prepare)).map(([h]) => h)
const separatePrepare = (h: number) => {
  const watching = viewers.get(h)
  if (!watching?.size) return false
  let hasPrepare = false
  for (const v of watching.values()) {
    if (v.prepare) hasPrepare = true
    else if (!v.held) return false
  }
  return hasPrepare
}
const syncPrepareLimits = () => {
  if (!session) return
  const desired = new Map<number, number>()
  if (!preparing) {
    for (const h of preparedHandles()) {
      if (separatePrepare(h)) desired.set(h, PREPARE_BYTES_PER_SECOND)
    }
  }
  for (const h of new Set([...prepareCap.keys(), ...desired.keys()])) {
    const next = desired.get(h)
    if (prepareCap.get(h) === next) continue
    if (next === undefined) prepareCap.delete(h)
    else prepareCap.set(h, next)
    if (handles.includes(h)) session.setDownloadLimit(h, downloadLimitOf(h) ?? 0)
  }
}
export const resolveAutoViewers = (h: number, files: TorrentFiles) => {
  const watching = viewers.get(h)
  if (!watching) return
  let picked: number | undefined
  for (const v of watching.values()) {
    if (v.fileIndex >= 0) continue
    picked ??= pickVideoFile(files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
    v.fileIndex = picked
  }
}
// torrents owed a budget pass with the layout known: one a first viewer claims, so the cache goes before the tail write
// planned beside the head, and one a new player joins while files it left could give room
const newlyWatched = handleSet()
// watched before the layout was known, so planned again from the pump
const pendingViewing = handleSet()

// over each watched cache file bigger than its room (`window-plan.ts`); absent, the whole file is wanted
type Windowed = WindowPlan & { fileIndex: number, file: FileGeometry, chunkBytes: number }
export const windows = byHandle<Windowed>()
export const roomByHandle = byHandle<number>()
export const tooBig = handleSet()
// torrents whose unwatched files the last pass gave up, for a watched file short of room
export const giving = handleSet()

/**
 * The pieces something reads now, every viewer's head and every waiting read. A window plans around one reader, and
 * these keep the others from losing their chunks and requests.
 */
const pinnedOf = (h: number, fileIndex: number, file: FileGeometry): Range[] => [
  ...activeViewers(h).filter((v) => v.fileIndex === fileIndex)
    .map((v) => piecesOf(file, v.fromOffset, v.fromOffset + windowBytes(file.pieceLength))),
  ...[...readsByHandle.get(h)?.values() ?? []].filter((r) => r.fileIndex === fileIndex && (!r.viewer || viewers.get(h)?.has(r.viewer)))
    .map((r) => piecesOf(file, r.offset, r.offset + r.len)),
]

const windowFor = (h: number, files: TorrentFiles, active: Viewer[]): Windowed | null => {
  const room = roomByHandle.get(h)
  const [first] = active
  if (room === undefined || !first || !bounded() || !ephemeralHandles.has(h)) return null
  // one window per torrent, so players on two of its files get the whole-file plan
  if (active.some((v) => v.fileIndex !== first.fileIndex)) return null
  const entry = files.files[first.fileIndex]
  const savePath = savePathByHandle.get(h)
  if (!entry || savePath === undefined) return null
  const file = { offset: entry.offset, size: entry.size, pieceLength: files.pieceLength }
  const chunkBytes = cache.chunkBytesOf(savePath)
  const held = cache.chunksOf(savePath, first.fileIndex)
  const plan = planWindow({ file, chunkBytes, room, reader: first.fromOffset, held, pinned: pinnedOf(h, first.fileIndex, file) })
  return plan && { ...plan, fileIndex: first.fileIndex, file, chunkBytes }
}

// what the engine is told: a window that keeps other chunks downloads the same pieces
const samePlan = (a: Windowed, b: Windowed) =>
  a.fileIndex === b.fileIndex && JSON.stringify(a.want) === JSON.stringify(b.want)

/**
 * Cache torrents the player is handing to Ripple's own tab: how many handovers run, as two tabs can take one at once,
 * and until when. Meanwhile the window gives back no chunk it offered. A lease each chunk read renews, so that a page
 * gone mid-copy lets it lapse.
 */
export const EXPORT_LEASE_MS = 30_000
export const exporting = byHandle<{ running: number, until: number }>()
const exported = (h: number) => (exporting.get(h)?.until ?? 0) > Date.now()

// never while a read waits: its piece would come at the trickle's rate, and the stall rescue takes the requests back
// every attempt, so it would never arrive
const trickle = (h: number) => {
  const w = windows.get(h)
  const on = !waitedOn(h) && (leftAt.has(h) || (!!w && shouldTrickle(allHeld(h, w.ahead), roomLeft(), w.chunkBytes)))
  if (on === trickling.has(h)) return
  if (on) trickling.add(h); else trickling.delete(h)
  session?.setDownloadLimit(h, downloadLimitOf(h) ?? 0)
}

/**
 * Forgets the slack again before it is all held: a torrent with no wanted piece missing drops its seeds, and a seek
 * then waits for peers (28 to 34 s, 2026-10-19). At half, as at 14 MB/s the last pieces of a 64 MiB slack came in
 * between two passes. Not on a torrent that holds every piece (state 5): a seek there waits on no peer, and since
 * libtorrent-wasm 0.3.36 a seed forgets pieces too and would fetch them again.
 */
const keepSlackMissing = (h: number) => {
  const w = windows.get(h)
  const bf = session?.bitfield(h)
  if (!w || !bf || w.slack.end <= w.slack.start || exported(h) || session?.status(h)?.state === 5) return
  const held: number[] = []
  for (let p = w.slack.start; p < w.slack.end; p++) if (hasPiece(bf, p)) held.push(p)
  if (held.length * 2 >= w.slack.end - w.slack.start) session?.forgetPieces(h, held)
}

export const claimsOn = (h: number) => [...viewers.get(h)?.values() ?? []]

export const claimedFiles = (h: number) => new Set(claimsOn(h).flatMap((v) => [v.fileIndex, ...v.needs ?? []]))

// a cache torrent only the claimed files are written of: a held claim, a bulk one that names no files, or a stored plan
// no save is at, is a download page still wanting the others
export const onlyViewed = (h: number) => isCacheSavePath(savePathByHandle.get(h)) && ephemeralHandles.has(h)
  && claimsOn(h).every((v) => !v.held && (!v.bulk || v.needs))
  && (claimsOn(h).some((v) => v.needs) || planIsDefault(planByHandle.get(h) ?? {}))

/**
 * The chunks of a watched cache torrent's files that no claim is on, as an episode left for the next one. A chunk with
 * a piece that reaches into a claimed file or a read in flight stays.
 */
export const leftBehind = (h: number) => {
  const files = session?.files(h)
  const savePath = savePathByHandle.get(h)
  if (!files || savePath === undefined || !onlyViewed(h) || !claimsOn(h).some((v) => !v.prepare) || !bounded() || exported(h)) return []
  const claimed = claimedFiles(h)
  const chunkBytes = cache.chunkBytesOf(savePath)
  const geometry = ({ offset, size }: { offset: number, size: number }) => ({ offset, size, pieceLength: files.pieceLength })
  const guarded = files.files.flatMap((f, i) => (claimed.has(i) ? [piecesOf(geometry(f), 0, f.size)] : pinnedOf(h, i, geometry(f))))
  return files.files.flatMap((f, i) => (f.pad || claimed.has(i) ? [] : cache.chunksOf(savePath, i)
    .map((chunk) => ({ chunk, fileIndex: i, pieces: piecesOfChunk(geometry(f), chunkBytes, chunk) }))
    .filter(({ pieces }) => !guarded.some((g) => g.start < pieces.end && pieces.start < g.end))))
}

const DROP_RETRY_MS = 1_000
const dropsRunning = handleSet()
const dropsAgain = handleSet()
/**
 * Gives back the chunks its window no longer keeps, in this order, because a restore trusts the resume blob without
 * checking the files: the engine forgets each chunk's pieces (one with a piece in flight waits for the next pass), the
 * blob is saved without them, and then, in one synchronous step per chunk, they are forgotten again and the chunk is
 * deleted if none came back. Only the engine's answer says so, as the bitfield here lags it.
 */
const dropOutside = async (h: number) => {
  if (dropsRunning.has(h)) { dropsAgain.add(h); return }
  dropsRunning.add(h)
  let retry = false
  try {
    if (exported(h)) { retry = true; return }
    const savePath = savePathByHandle.get(h)
    const doomed = () => {
      const w = windows.get(h)
      const left = giving.has(h) ? leftBehind(h) : []
      if (!w || savePath === undefined) return left
      // what is being read now, as of now rather than as of the plan
      const keep = new Set([...w.keep, ...chunksReached(w.file, w.chunkBytes, pinnedOf(h, w.fileIndex, w.file))])
      return [...cache.chunksOf(savePath, w.fileIndex).filter((chunk) => !keep.has(chunk))
        .map((chunk) => ({ chunk, fileIndex: w.fileIndex, pieces: piecesOfChunk(w.file, w.chunkBytes, chunk) })), ...left]
    }
    const forget = ({ start, end }: Range) => session?.forgetPieces(h, Array.from({ length: end - start }, (_, i) => start + i)) ?? null
    const ready = doomed().filter(({ pieces }) => {
      const reply = forget(pieces)
      // a piece still downloading keeps its chunk, so its requests are taken back for the retry:
      // under the trickle they would otherwise hold the room for minutes
      if (reply?.busy) {
        for (let p = pieces.start; p < pieces.end; p++) session?.cancelPieceRequests(h, p)
        retry = true
      }
      return reply?.busy === 0
    })
    if (!ready.length || savePath === undefined) return
    const saved = await persistResume(h)
    if (saved === 'failed') { retry = true; return }
    if (saved === 'full' && !(await clearResumeIfSafe(h))) { retry = true; return }
    // a pass that read the usage before the left files' chunks went, and listed them after, would find no spare room
    while (budgetPassRunning && giving.has(h)) await new Promise((resolve) => setTimeout(resolve, RECLAIM_POLL_MS))
    const before = saved === 'full' ? (await measureSpace())?.usedBytes : undefined
    const still = new Set(doomed().map(({ fileIndex, chunk }) => `${fileIndex}:${chunk}`))
    const removals: Promise<void>[] = []
    for (const { chunk, fileIndex, pieces } of ready) {
      if (!still.has(`${fileIndex}:${chunk}`)) continue
      const again = forget(pieces)
      if (!again || again.forgotten || again.busy) continue
      removals.push(cache.drop(savePath, fileIndex, chunk))
    }
    await Promise.all(removals)
    if (removals.length) {
      if (saved === 'full') await finishFullDrop(h, before)
      recovery.retry(h, Date.now())
    }
  } catch (err) {
    console.error('[worker] dropping chunks failed', String(err))
  } finally {
    dropsRunning.delete(h)
    if (dropsAgain.delete(h)) void dropOutside(h)
    else if (retry && (windows.has(h) || giving.has(h))) setTimeout(() => void dropOutside(h), DROP_RETRY_MS)
  }
}

/**
 * Each file left out whose last piece a chosen file shares keeps its tail in a parts file (`cutFile`), so the writes of
 * that piece are not charged the file's whole extent. Only in a torrent's own directory in browser storage.
 */
const splitTails = (h: number) => {
  const files = session?.files(h)
  const wanted = planByHandle.get(h)?.wanted
  // each `/dl/<infoHash>` is a torrent's own, and a .torrent add writes the plan before the engine reports its hash
  if (!files || !wanted || !savePathByHandle.get(h)?.startsWith(SHARED_ROOT + '/') || !storage?.cutFile) return
  const keep = new Set(wanted)
  for (const [i, file] of files.files.entries()) {
    if (file.pad || keep.has(i)) continue
    const own = ownPieces(files.files, files.pieceLength, i, keep)
    const tail = own && tailOf(file, files.pieceLength, own)
    if (tail) void storage.cutFile(files.storageIndex, i, tail, tail).catch((err) => console.error('[worker] moving a tail failed', String(err)))
  }
}

// the files the person deleted whose bytes are still to go, by torrent: in memory, so a reload drops them
export const deleting = byHandle<Set<number>>()
const deletesRunning = handleSet()
const deletesAgain = handleSet()
/**
 * Deletes the bytes of each file in `deleting` that no chosen or watched file shares, in `dropOutside`'s order. A file
 * a player or a read is on, a torrent handed to a tab, a piece in flight or a check waits for the next pass.
 */
export const deleteOwn = async (h: number) => {
  if (deletesRunning.has(h)) { deletesAgain.add(h); return }
  const pending = deleting.get(h)
  if (!pending?.size) return
  deletesRunning.add(h)
  let retry = false
  try {
    const files = session?.files(h)
    const savePath = savePathByHandle.get(h)
    if (!session || !files || savePath === undefined) { retry = true; return }
    const wanted = planByHandle.get(h)?.wanted ?? files.files.map((_, i) => i)
    const watched = activeViewers(h).map((v) => v.fileIndex)
    const reading = [...readsByHandle.get(h)?.values() ?? []].map((r) => r.fileIndex)
    const keep = new Set([...wanted, ...watched])
    for (const i of [...pending]) {
      const file = files.files[i]
      const own = ownPieces(files.files, files.pieceLength, i, keep)
      if (!file || !own || wanted.includes(i)) { pending.delete(i); continue }
      if (watched.includes(i) || reading.includes(i) || exported(h)) { retry = true; continue }
      const pieces = Array.from({ length: own.end - own.start }, (_, k) => own.start + k)
      const reply = session.forgetPieces(h, pieces)
      if (reply?.busy) for (const p of pieces) session.cancelPieceRequests(h, p)
      const saved = !reply || reply.busy ? 'failed' : await persistResume(h)
      if (saved === 'failed') { retry = true; continue }
      if (saved === 'full' && !(await clearResumeIfSafe(h))) { retry = true; continue }
      const before = saved === 'full' ? (await measureSpace())?.usedBytes : undefined
      if (!pending.has(i)) continue
      const again = session.forgetPieces(h, pieces)
      if (!again || again.forgotten || again.busy) { retry = true; continue }
      const head = Math.max(0, own.start * files.pieceLength - file.offset)
      const tail = tailOf(file, files.pieceLength, own)
      // a cut that fails leaves the bytes where they are, unclaimed, and the file is not tried again
      pending.delete(i)
      const chunkBytes = cache.chunkBytesOf(savePath)
      const cut = isCacheSavePath(savePath)
        ? Promise.all(cache.chunksOf(savePath, i)
          .filter((k) => k * chunkBytes >= head && Math.min((k + 1) * chunkBytes, file.size) <= (tail ?? file.size))
          .map((k) => cache.drop(savePath, i, k)))
        : storage?.cutFile?.(files.storageIndex, i, head, tail)
      await cut?.catch((err) => console.error('[worker] deleting a file failed', String(err)))
      if (saved === 'full') await finishFullDrop(h, before)
      recovery.retry(h, Date.now())
      retryRefused()
    }
  } catch (err) {
    console.error('[worker] deleting a file failed', String(err))
  } finally {
    deletesRunning.delete(h)
    if (deletesAgain.delete(h)) void deleteOwn(h)
    else if (retry) setTimeout(() => void deleteOwn(h), DROP_RETRY_MS)
  }
}

const wantFiles = (live: Session, h: number, files: TorrentFiles, plan: { wanted?: number[], firstLast?: boolean }) =>
  live.prioritizePieces(h, piecePlan({
    files: files.files,
    pieceLength: files.pieceLength,
    numPieces: Math.ceil(files.totalSize / files.pieceLength),
    ...plan,
  }))

/** Writes the ordinary map too: a plan back to every file has to undo the skips of the one before it. */
const applyPiecePlan = (h: number) => {
  const plan = planByHandle.get(h)
  if (!session || !plan) return
  const files = session.files(h)
  if (!files) return
  wantFiles(session, h, files, plan)
  splitTails(h)
}

/** Stored as well as applied, as the engine's copy does not survive a restore. A file wanted again is not deleted. */
export const setPlan = async (h: number, plan: { wanted?: number[], firstLast?: boolean }) => {
  planByHandle.set(h, plan)
  for (const i of deleting.get(h) ?? []) if (!plan.wanted || plan.wanted.includes(i)) deleting.get(h)?.delete(i)
  // a watched torrent's window owns its priorities, and applyViewing writes the plan once nobody reads
  if (!activeViewers(h).length) applyPiecePlan(h)
  else splitTails(h)
  const ih = infoHashByHandle.get(h)
  if (ih) await patchList(ih, { wantedFiles: plan.wanted, firstLast: plan.firstLast })
}

/** For a temporary torrent the person adds themselves, without saying which files: see {@link keptChoice}. */
export const wantAll = (h: number) => setPlan(h, { firstLast: planByHandle.get(h)?.firstLast })

/** The claims asking for bytes, which priorities and pauses follow. Whether anybody has it open is `viewers`. */
export const activeViewers = (h: number): Viewer[] => {
  const watching = viewers.get(h)
  if (!watching) return []
  const allowPrepare = preparing || separatePrepare(h)
  return [...watching.values()].filter((v) => !v.held && (!v.prepare || allowPrepare))
}

const headFirst = handleSet()

/**
 * The pieces a first watch's first read covers, until they are all in, and null for any other plan. The band is exactly
 * those: libtorrent picks top-priority pieces in shuffled order, and the band's last piece came in before the first
 * read's own in nearly every first watch (swarm rig, 2026-11-17).
 */
const firstReadOf = (h: number, files: TorrentFiles, active: Viewer[]): Range | null => {
  const [only] = active
  const file = only && files.files[only.fileIndex]
  const read = only && file?.size && !only.bulk && !only.prepare && headFirst.has(h)
    ? piecesOf({ ...file, pieceLength: files.pieceLength }, only.fromOffset, only.fromOffset + READ_SIZE)
    : null
  if (!read || allHeld(h, read)) { headFirst.delete(h); return null }
  return read
}

export const planPastFirstRead = () => {
  for (const h of [...headFirst]) {
    const files = session?.files(h)
    if (files && !firstReadOf(h, files, activeViewers(h))) applyViewing(h)
  }
}

const canAutoParkEphemeral = (h: number) =>
  ephemeralHandles.has(h) && savePathByHandle.get(h) !== DEMO_SAVE_PATH && !isUserPaused(h) && !isUserStarted(h) && !isForced(h)

const parkCache = (h: number) => {
  setCtrlFlag(h, 'watchedPastQueue', false)
  setStopReason(h, 'cache-idle')
  wantPause(h)
  session?.pauseTorrent(h)
  releaseHold(h)
  void persistResume(h)
}

const viewerWantedRanges = (files: TorrentFiles, v: Viewer): Range[] => {
  const file = files.files[v.fileIndex]
  if (!file || file.size <= 0) return []
  const numPieces = Math.ceil(files.totalSize / files.pieceLength)
  const p0 = Math.floor(file.offset / files.pieceLength)
  const p1 = Math.min(numPieces - 1, Math.floor((file.offset + file.size - 1) / files.pieceLength))
  if (p1 < p0) return []
  if (!v.prepare) return [{ start: p0, end: p1 + 1 }]
  const wp = windowPiecesFor(files.pieceLength)
  const offsets = [v.fromOffset, Math.max(0, file.size - READ_SIZE)]
  return offsets.map((offset) => {
    const at = Math.min(Math.max(offset, 0), Math.max(0, file.size - 1))
    const head = Math.min(Math.max(Math.floor((file.offset + at) / files.pieceLength), p0), p1)
    return { start: head, end: Math.min(p1 + 1, head + wp) }
  })
}

export const activeWantedHeld = (h: number, files: TorrentFiles, active: Viewer[]) =>
  active.every((v) => viewerWantedRanges(files, v).every((r) => allHeld(h, r)))

export const hasStreamWindow = (h: number, files: TorrentFiles | null, active: Viewer[]): boolean =>
  windows.has(h) || (!!files && !!windowFor(h, files, active.filter((v) => !v.prepare)))

// how far before its end a Matroska file's index is looked for
const MATROSKA_TAIL_BYTES = 1024 * 1024

/**
 * Every file a save has yet to read, as far as the room allows. With one at a time nothing wanted was missing at the end
 * of each, and the engine drops its seeds then: a folder of 40 KB photos came from one sharer at one a minute (2026-12-25).
 */
const planSaves = (live: Session, h: number, files: TorrentFiles, saves: Viewer[]) => {
  let room = roomLeft()
  const wanted: number[] = []
  for (const { fileIndex, needs = [fileIndex] } of saves) {
    for (const i of needs) {
      if (!hasBytes(h, i, 0, Infinity)) room -= files.files[i]?.size ?? 0
      if (room < 0 && i !== fileIndex) break
      wanted.push(i)
    }
  }
  // a player's, whose deadlines outlive it
  if (live.hasStreamWindow(h)) live.clearStreamWindow(h)
  wantFiles(live, h, files, { wanted })
  live.setFlags(h, TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
}

export const applyViewing = (h: number) => {
  if (!session) return
  // a handle the engine no longer has: left in pendingViewing it would be retried on every pump for good
  if (!handles.includes(h)) { viewers.delete(h); pendingViewing.delete(h); return }
  const active = activeViewers(h)
  const files = session.files(h)
  if (!active.length && files && canAutoParkEphemeral(h) && Date.now() - (leftAt.get(h) ?? 0) < PARK_AFTER_LEFT_MS) {
    trickle(h)
    pendingViewing.add(h)
    return
  }
  leftAt.delete(h)
  if (!active.length) {
    headFirst.delete(h)
    // a page waits for the file list of a temporary one, and the queue would keep it behind three other downloads
    if (!files && canAutoParkEphemeral(h)) {
      if (setCtrlFlag(h, 'watchedPastQueue', true)) run(h)
    // before the park below, which would otherwise be undone: the queue starts a paused torrent it manages
    } else if (setCtrlFlag(h, 'watchedPastQueue', false) && !isForced(h) && !isStoppedOnPurpose(h)) {
      session.setFlags(h, TORRENT_FLAG.autoManaged, TORRENT_FLAG.autoManaged)
    }
    // `prioritizePieces` needs the layout, and a paused torrent connects to nobody, so it would never get one
    if (!files) { pendingViewing.add(h); return }
    pendingViewing.delete(h)
    windows.delete(h)
    trickle(h)
    session.clearStreamWindow(h)
    // Only now: that call has it want every piece again, and a finished torrent closes the peers it kept.
    session.setFlags(h, 0, TORRENT_FLAG.stayConnected)
    // clearStreamWindow ends by turning sequential order off, the person's own included
    const switches = switchesByHandle.get(h)
    if (switches) session.setFlags(h, switches & TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
    if (!planIsDefault(planByHandle.get(h) ?? {})) applyPiecePlan(h)
    if (canAutoParkEphemeral(h) && !isCacheIdle(h)) {
      const st = session.status(h)
      // a park now would stop the check where it is
      if (!st || CHECKING_STATES.has(st.state)) { pendingViewing.add(h); return }
      if (clearStopReason(h, 'seed-policy')) {
        const ih = infoHashByHandle.get(h)
        if (ih) void patchList(ih, { seedStopped: false }).catch(() => {})
      }
      parkCache(h)
    } else releaseHold(h)
    return
  }
  if (files) resolveAutoViewers(h, files)
  if (files && (isSeedStopped(h) || (
    isCacheIdle(h)
    && !isForced(h)
    && !hasSeedBypass(h)
    && !waitedOnMissing(h)
    && !(ephemeralHandles.has(h) && hasStreamWindow(h, files, active))
    && policyWantsStop(h)
  ))) {
    if (activeWantedHeld(h, files, active)) {
      if (stopReasonOf(h) === 'cache-idle') {
        setStopReason(h, 'seed-policy')
        const ih = infoHashByHandle.get(h)
        if (ih) void patchList(ih, { seedStopped: true }).catch(() => {})
      }
      pendingViewing.delete(h)
      headFirst.delete(h)
      return
    }
    if (clearStopReason(h, 'seed-policy')) resumeFromPolicy(h)
  }
  wake(h)
  if (!isUserPaused(h) && !isSeedStopped(h) && setCtrlFlag(h, 'watchedPastQueue', true)) run(h)
  // Watched, so nothing is held back, and before the layout: in upload mode libtorrent drops every seed the moment the
  // metadata lands (`upload_upload_connection`), and with the VPN off the one WebRTC peer comes back too late.
  releaseHold(h)
  // With every wanted piece here the engine closes its peers, and one over WebRTC stays away for a minute. A window
  // that moves on, a jump back and the next episode want more long before.
  session.setFlags(h, TORRENT_FLAG.stayConnected, TORRENT_FLAG.stayConnected)
  if (!files) {
    // The peers that let us are asked the moment the file list is here, before this pass can plan it. In random order those
    // requests were taken back again, and the film's first piece was asked for up to a second later (2026-12-26).
    session.setFlags(h, TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
    pendingViewing.add(h)
    return
  }
  if (newlyWatched.delete(h)) void runStorageBudget()
  const first = firstReadOf(h, files, active)
  const claims = active.flatMap(({ fileIndex, fromOffset, index, bulk, prepare }) => {
    const head = { fileIndex, offset: fromOffset }
    const file = files.files[fileIndex]
    if (prepare) return file?.size ? [head, { fileIndex, offset: Math.max(0, file.size - READ_SIZE) }] : []
    if (bulk || !file?.size) return [head]
    const tail = { fileIndex, offset: file.size - 1 }
    if (index !== undefined) return [head, { fileIndex, offset: index }, tail]
    // Matroska can read across the last piece boundary before the first frame. The last piece is claimed too, as a
    // claim's later pieces get staggered deadlines.
    const offset = file.size - MATROSKA_TAIL_BYTES
    if (fromOffset === 0 && offset > 0 && files.pieceLength <= MATROSKA_TAIL_BYTES && /\.(mkv|webm)$/i.test(file.path)) {
      const { start, end } = piecesOf({ ...file, pieceLength: files.pieceLength }, offset, file.size)
      if (end - start > 1) return [head, tail, { fileIndex, offset }]
    }
    return [head, tail]
  })
  const players = active.filter((viewer) => !viewer.prepare)
  // The unwatched files are skipped because libtorrent's sequential cursor sits at the first piece the torrent lacks,
  // so capacity past the window would go to its first file. The band is picked in shuffled order, so it is sized from
  // the piece length to barely more than one demuxer read. Deadlines only when a player waits on one: see `bulk` on
  // `Viewer`.
  const timed = players.some((viewer) => !viewer.bulk)
  const window = windowFor(h, files, players)
  if (window) windows.set(h, window); else windows.delete(h)
  // a prepared file outside every other claim's pieces keeps only its two bands
  const keep = window?.want ?? (players.length < active.length
    ? players.map(({ fileIndex }) => files.files[fileIndex])
      .flatMap((file) => file?.size ? [piecesOf({ ...file, pieceLength: files.pieceLength }, 0, file.size)] : [])
    : undefined)
  const saved = !window && active.every((viewer) => viewer.bulk)
  if (saved) planSaves(session, h, files, active)
  const planned = saved || session.setStreamWindow(h, claims, {
    unclaimedPriority: PRIORITY.skip,
    windowPieces: first ? first.end - first.start : windowPiecesFor(files.pieceLength),
    deadlineStepMs: deadlineStepMsFor(files.pieceLength, session.status(h)?.downloadRate || 3_000_000),
    deadlines: timed,
    ...(keep ? { keep } : {}),
  })
  if (planned) pendingViewing.delete(h)
  else pendingViewing.add(h)
  // at once rather than on the next pass: a seek forward of gigabytes fills the margin in seconds
  if (window) void dropOutside(h)
  keepSlackMissing(h)
  trickle(h)
}

export const replan = (h: number) => {
  const files = session?.files(h)
  const players = activeViewers(h).filter((viewer) => !viewer.prepare)
  if (!files || !players.length) return
  const next = windowFor(h, files, players)
  const was = windows.get(h)
  if (next && was && samePlan(next, was)) { windows.set(h, next); void dropOutside(h); return }
  // applyViewing drops for a window it plans
  if (next || was) applyViewing(h)
  if (!next && giving.has(h)) void dropOutside(h)
}

export const watch = (viewer: string, h: number, fileIndex: number, fromOffset: number, held = false, bulk?: boolean, prepare = false, needs?: number[]) => {
  // A read does not wait on the command queue, so one can arrive after its torrent was evicted. The engine reuses a
  // handle number for the same infohash, so an entry made here would attach to the next add.
  if (!handles.includes(h)) return
  const files = session?.files(h)
  const resolvedIndex = fileIndex < 0 && files
    ? pickVideoFile(files.files.map((f) => ({ name: f.path, size: f.size, pad: f.pad })))
    : fileIndex
  let watching = viewers.get(h)
  const first = !watching?.size
  if (!watching) viewers.set(h, watching = new Map())
  // carried forward, as a re-anchor passes no flag: a save that forgot it was bulk would get its deadlines back
  const was = watching.get(viewer)
  const kind = bulk ?? was?.bulk
  // its reads moving on to a file say that the ones before it are done
  const toRead = needs ?? was?.needs?.slice(Math.max(0, was.needs.indexOf(resolvedIndex)))
  watching.set(viewer, {
    fileIndex: resolvedIndex,
    fromOffset,
    ...(held ? { held } : {}),
    ...(kind ? { bulk: kind } : {}),
    ...(prepare ? { prepare } : {}),
    ...(toRead ? { needs: toRead } : {}),
  })
  if (first) { touchUsed(h); newlyWatched.add(h); headFirst.add(h) }
  else if (was?.fromOffset !== fromOffset) headFirst.delete(h)
  if (!first && !was && !prepare && leftBehind(h).length) newlyWatched.add(h)
  // read now rather than at the next pump, which may be half a second away and from before this player
  if (prepare || preparedHandles().length) preparing = playersHeld()
  applyViewing(h)
  syncPrepareLimits()
}

/** The first plan of a torrent whose file list just came, or came back with it. */
export const resetPriorities = (live: Session) => {
  for (const h of [...needsPriorityReset]) {
    if (!live.files(h)) continue
    needsPriorityReset.delete(h)
    // Not clearStreamWindow alone: a restored cache torrent nobody watches has to be parked here too, or every reload
    // restarts them all. Active viewers, as a download page's held claim is no reason to skip this.
    if (!activeViewers(h).length) applyViewing(h)
  }
}

/** A file prepared in a torrent that plays waits until what is watched is all here. */
const settlePreparing = () => {
  const prepared = preparedHandles()
  if (prepared.length && playersHeld() !== preparing) {
    preparing = !preparing
    for (const h of prepared) if (!separatePrepare(h)) applyViewing(h)
  } else if (!prepared.length) {
    preparing = false
  }
}

/** On every pump: the plans that waited for a file list, a read or a piece. */
export const tendViewing = (live: Session, now: number) => {
  for (const [h] of viewers) {
    const files = live.files(h)
    if (files) resolveAutoViewers(h, files)
  }
  settlePreparing()
  for (const h of [...pendingViewing]) applyViewing(h)
  syncPrepareLimits()
  planPastFirstRead()
  for (const h of [...wokenByRead]) {
    if (waitedOn(h) || now - (lastReadAt.get(h) ?? 0) < PARK_AFTER_READ_MS) continue
    wokenByRead.delete(h)
    applyViewing(h)
  }
  for (const h of [...windows.keys()]) { keepSlackMissing(h); trickle(h) }
}

export const unwatch = (matches: (viewer: string) => boolean) => {
  let released = false
  for (const [h, watching] of [...viewers]) {
    let changed = false
    for (const viewer of [...watching.keys()]) if (matches(viewer)) { watching.delete(viewer); changed = true }
    if (!watching.size) { viewers.delete(h); if (changed) { touchUsed(h); released = true } }
    if (changed) { leftAt.set(h, Date.now()); applyViewing(h) }
  }
  settlePreparing()
  syncPrepareLimits()
  if (released && storageFull) void runStorageBudget()
}

export const anchorSequential = (viewer: string | undefined, h: number, fileIndex: number, offset: number, len: number) => {
  if (!viewer || !handles.includes(h)) return
  const current = viewers.get(h)?.get(viewer)
  // `held` too: a read asks for bytes, so a claim that only held the torrent becomes a real one here
  if (!current || current.held || current.fileIndex !== fileIndex) { watch(viewer, h, fileIndex, offset); return }
  const r = filePieceRange(h, fileIndex)
  if (!r) return
  const span = { fileOffset: r.file.offset, pieceLength: r.pieceLength, p1: r.p1 }
  const here = hasBytes(h, fileIndex, offset, len)
  if (shouldReanchor(span, current.fromOffset, offset, len, here)) { watch(viewer, h, fileIndex, offset); return }
  // A read of the index at the file's end. A partial read asks for one piece at a time, and no window covers these:
  // 14.6 s for the five of a 129 MB film, each after the one before it (Firefox 159, 2026-12-23).
  const asked = current.index ?? r.p1 * r.pieceLength - r.file.offset
  const ahead = offset - current.fromOffset
  if ((ahead >= 0 && ahead < windowBytes(r.pieceLength)) || offset >= asked || here) return
  current.index = offset
  applyViewing(h)
}
