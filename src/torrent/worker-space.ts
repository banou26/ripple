import { del } from 'idb-keyval'
import type { Session } from 'libtorrent-wasm'
import type { Admit } from './opfs-storage'
import type { EvictionCandidate, StorageFull, Verdict } from './storage-budget'
import type { Persisted } from './library'
import { READ_SIZE, windowBytes } from './stream-plan'
import { createChunkedStorage } from './chunked-storage'
import { MARGIN_BYTES, isFirefox, isOriginFull, keptReserve, keptRoom, planEviction } from './storage-budget'
import { isAmple, isWindowed, shareRoom } from './window-plan'
// aliased, as `storage` in this module is the engine's backend
import { storage as originStorage } from '@banou/ponyfill'
import { sweepProbes, sweepSaveRoot } from './opfs-sweep'
import { CACHE_ROOT, SHARED_ROOT, copiedKey, isCacheSavePath, ownsItsDirectory, resumeKey } from './library'
import { isGrantedSavePath } from './hybrid-storage'
import type { Said } from '../i18n/said'
import { forPage } from '../i18n/said'
import {
  session, storage, handles, byHandle, infoHashByHandle, savePathByHandle, recovery, post, ephemeralHandles, rootEntriesOf,
  untrack, waitedOn, failReads, viewers,
} from './worker-state'
import { loadList, patchList, forgetPlaces, withIdbRetry } from './worker-list'
import { resumeInFlight } from './worker-resume'
import { postState } from './worker-report'
import { resolveAutoViewers, windows, roomByHandle, tooBig, giving, claimsOn, onlyViewed, leftBehind, activeViewers, replan } from './worker-viewing'

// What kept downloads may grow browser storage by, as the last budget pass measured it, against every write's growth
// since: one write into a sparse file can take gigabytes. A temporary torrent's is never refused.
let kept = { room: Infinity, grownAt: 0 }
let grown = 0
export const admit: Admit = (id, growth) => {
  const refused = grown - kept.grownAt + growth > kept.room
    && handles.some((h) => !ephemeralHandles.has(h) && session?.files(h)?.storageIndex === id)
  if (!refused) grown += growth
  return !refused
}
// a build-time knob, for the end to end test of a file bigger than the room
export const cache = createChunkedStorage(Number(import.meta.env.VITE_RIPPLE_CHUNK_BYTES) || undefined, admit)

// When a torrent last served a read without a viewer, as the library's save, zip and folder mirror do: a viewer check
// alone would have it evicted mid-copy. A read under a viewer is held by that viewer's claim.
export const lastReadAt = byHandle<number>()

/**
 * The usage a pass read after the browser first refused a temporary film's write: the real ceiling for this session. No
 * stated figure is one before that: Brave states a fixed 2 GiB and refuses nothing past it, and Chrome with
 * StaticStorageQuota a headroom that never moves (2026-12-05). Never taken under the usage, as writes can still land.
 */
let refusedCeiling: number | undefined
export const bounded = () => refusedCeiling !== undefined
// whether kept downloads are held short of the reserve: from the start on Firefox, whose stated quota is a real limit
const keptBounded = () => bounded() || isFirefox()
// the last estimate, and the cache's own count when it was read, for the room left between passes
let lastMeasured: { space: Space, footprint: number } | null = null

// above the margin, which a window's room leaves out
export const roomLeft = () => lastMeasured
  ? lastMeasured.space.limitBytes - lastMeasured.space.usedBytes - (cache.footprint() - lastMeasured.footprint) - MARGIN_BYTES
  : Infinity

/**
 * What a prepared file is charged on disk once its two bands land. OPFS charges a file from its start, so the tail
 * costs its chunk from that chunk's start, and the whole file when it is one file on disk (no `chunkBytes`).
 */
const bandsCharge = (size: number, pieceLength: number, chunkBytes?: number) => {
  const tailFrom = Math.max(0, size - READ_SIZE - pieceLength)
  const tailChunk = chunkBytes ? Math.floor(tailFrom / chunkBytes) * chunkBytes : 0
  return Math.min(size, windowBytes(pieceLength) + size - tailChunk)
}

/**
 * What the watched files still have to grow by, and the room each watched cache file may take.
 *
 * Each file owes its size less its size on disk, not its missing pieces, as OPFS charges the extent. A windowed file
 * owes only what its room still has free, and one only prepared what its bands are charged ({@link bandsCharge}).
 * `rooms` count the cold cache the pass may give up: left out, a cache holding the room leaves less than a window
 * needs, the film owes its whole size, and it never starts.
 * `laterBytes`, `tooBig` and the refusals are judged as if the cache still in its grace had gone too.
 * `refusedBytes` is owed by the file each torrent last had a write refused to, which is not always a watched one, and
 * `keptRefusedBytes` is the part of it owed by kept downloads.
 * `left` is what giving up the files no viewer is on ({@link leftBehind}) returns, by torrent, and only when a watched
 * file does not fit without it. The rooms count it, and `pendingBytes` does not owe it.
 */
type Owed = { pendingBytes: number, laterBytes: number, refusedBytes: number, keptRefusedBytes: number, rooms: Map<number, number>, tooBig: ReadonlySet<number>, left: Map<number, number> }
const owedByViewers = async (space: Space, cold: { evictable: EvictionCandidate[], graced: EvictionCandidate[] } = { evictable: [], graced: [] }): Promise<Owed> => {
  const owes = (f: { size: number, held: number }) => Math.max(0, f.size - f.held)
  const watched: { h: number, size: number, held: number, cache: boolean, chunkBytes: number }[] = []
  const refused: { h: number, size: number, held: number }[] = []
  const left = new Map<number, number>()
  for (const [h, watching] of [...viewers]) {
    const live = storage
    const files = session?.files(h)
    const savePath = savePathByHandle.get(h)
    if (!live || !files || !watching.size || savePath === undefined || isGrantedSavePath(savePath)) continue
    resolveAutoViewers(h, files)
    const played = new Set([...watching.values()].filter((v) => !v.prepare).map((v) => v.fileIndex))
    const chunkBytes = cache.chunkBytesOf(savePath)
    const measure = async (fileIndex: number) => {
      const size = files.files[fileIndex]?.size ?? 0
      const bandsOnly = !played.has(fileIndex) && [...watching.values()].some((v) => v.prepare && v.fileIndex === fileIndex)
      return {
        h,
        size: bandsOnly ? bandsCharge(size, files.pieceLength, isCacheSavePath(savePath) ? chunkBytes : undefined) : size,
        held: (await live.usageOfStorage(files.storageIndex, fileIndex)) ?? 0,
      }
    }
    const player = activeViewers(h).find((v) => !v.prepare)
    const windowable = bounded() && ephemeralHandles.has(h) && isCacheSavePath(savePath)
    for (const fileIndex of new Set([...watching.values()].map((v) => v.fileIndex))) {
      watched.push({ ...await measure(fileIndex), cache: windowable && fileIndex === player?.fileIndex, chunkBytes })
    }
    const refusal = live.refusedFile(files.storageIndex)
    // the record outlives the claim, and a file left behind, or one a save has yet to come to, owes nothing for a write
    // nothing makes
    if (refusal !== undefined && !(onlyViewed(h) && !claimsOn(h).some((v) => v.fileIndex === refusal))) refused.push(await measure(refusal))
    const gone = leftBehind(h)
    let spare = 0
    // a chunk that stays is counted whole, so this is never more than the drop gives back
    for (const i of new Set(gone.map((c) => c.fileIndex))) {
      const stays = cache.chunksOf(savePath, i).length - gone.filter((c) => c.fileIndex === i).length
      spare += Math.max(0, ((await live.usageOfStorage(files.storageIndex, i)) ?? 0) - stays * chunkBytes)
    }
    if (spare > 0) left.set(h, spare)
  }
  const owedBy = (list: { size: number, held: number }[]) => list.reduce((sum, f) => sum + owes(f), 0)
  const others = watched.filter((f) => !f.cache)
  // a kept download grows no further than `admit` lets it, so it owes no more than the room past the reserve
  const keptOwe = owedBy(others.filter((f) => !ephemeralHandles.has(f.h)))
  const keptCap = Math.max(0, keptRoom({ ...space, candidates: [...cold.evictable, ...cold.graced] }, keptBounded()))
  const othersOwe = owedBy(others) - keptOwe + Math.min(keptOwe, keptCap)
  // what the watched cache files share: what is free, what they hold and the cache that may go, less what the rest owes
  const mine = watched.filter((f) => f.cache)
  const bytes = (list: EvictionCandidate[]) => list.reduce((sum, c) => sum + c.bytesOnDisk, 0)
  const pool = space.limitBytes - space.usedBytes + mine.reduce((sum, f) => sum + f.held, 0) + bytes(cold.evictable) - othersOwe - MARGIN_BYTES
  const owing = (extra: number) => {
    const shares = shareRoom(mine.map((f) => f.size), pool + extra)
    const windowed = new Set(mine.filter((f, i) => isWindowed(f.size, shares[i] ?? 0, f.chunkBytes)).map((f) => f.h))
    const owed = mine.reduce((sum, f, i) => sum + (windowed.has(f.h) ? Math.max(0, (shares[i] ?? 0) - f.held) : owes(f)), othersOwe)
    return { shares, windowed, owed }
  }
  const fits = owing(0)
  // only for a file that neither fits whole nor has an ample window, so the episode before stays when it can
  const spare = mine.some((f, i) => f.size > (fits.shares[i] ?? 0) && !isAmple(fits.shares[i] ?? 0, f.chunkBytes)) ? [...left.values()].reduce((sum, b) => sum + b, 0) : 0
  if (!spare) left.clear()
  const now = owing(spare)
  const later = owing(spare + bytes(cold.graced))
  const refusals = refused.filter((f) => !later.windowed.has(f.h))
  const keptRefused = refusals.filter((f) => !ephemeralHandles.has(f.h))
  const keptRefusedBytes = owedBy(keptRefused) + keptRefused.length * keptReserve(space.limitBytes)
  const refusedBytes = owedBy(refusals.filter((f) => ephemeralHandles.has(f.h))) + keptRefusedBytes
  const rooms = new Map(mine.map((f, i) => [f.h, now.shares[i] ?? 0]))
  return { pendingBytes: Math.max(0, now.owed - spare), laterBytes: later.owed, refusedBytes, keptRefusedBytes, rooms, tooBig: later.windowed, left }
}

export const EVICT_INTERVAL_MS = 10_000
// after its last read without a viewer (`lastReadAt`), as a copy pauses between chunks
const READ_GRACE_MS = 60_000
// /watch re-opening a torrent touches it and attaches a viewer only once the layout arrives: a pass in between must not
// delete it
const RECENT_USE_MS = 15_000
// a delete lands asynchronously, and a pass that read its own stale usage would go through the whole cache
export const RECLAIM_POLL_MS = 250
const RECLAIM_WAIT_MS = 4_000

// `grownAt`: how much of the running write count the estimate already covers
type Space = { usedBytes: number, limitBytes: number, grownAt: number, fileBytes?: number, copies?: number }

export const measureSpace = async (): Promise<Space | null> => {
  const previous = lastMeasured?.space
  const started = copiesStarted
  let grownAt = grown
  try {
    // through `@banou/ponyfill`: Chrome 151's own usage said 752 bytes for a verified 1.78 GB, by which there is always
    // room until a write fails with QuotaExceededError, which stops the torrent
    const { usage, quota, usageDetails } = await originStorage.estimate()
    // an unknown quota is not a full disk
    if (!quota || usage === undefined) return null
    const fileBytes = usageDetails?.fileSystem
    // A file copied in by the page grows the same storage outside admit(). Compare only readings with no copy between.
    const copies = !reservedHashes.size && started === copiesStarted ? started : undefined
    if (copies !== undefined && previous?.copies === copies && grown > grownAt) {
      // The answer can include part of a write that arrived while we waited. Count only the growth since
      // the last estimate, less earlier writes. Where possible leave out changes to other stores.
      const rise = fileBytes !== undefined && previous.fileBytes !== undefined
        ? fileBytes - previous.fileBytes
        : usage - previous.usedBytes
      grownAt = Math.max(grownAt, Math.min(grown, previous.grownAt + rise))
    }
    return { usedBytes: usage, limitBytes: quota, grownAt, fileBytes, copies }
  } catch { return null }
}

// Settled once half of `freed` is back, not at any drop: Firefox reported 1 MiB less while it had yet to count a
// 1.6 GiB delete (2026-11-06). Half, because what a storage counts and what the browser charges can differ.
export const settleAfterDelete = async (before: number, freed = 0): Promise<Space | null> => {
  for (let waited = 0; waited < RECLAIM_WAIT_MS; waited += RECLAIM_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, RECLAIM_POLL_MS))
    const now = await measureSpace()
    if (!now || before - now.usedBytes > freed / 2) return now
  }
  return measureSpace()
}

/**
 * Gives up the bytes and keeps the row, which is mirrored to the person's other devices. The torrent is removed first,
 * so that libtorrent closes its sync access handles and deletes the files itself: OPFS refuses to remove a file with an
 * open handle, and one deleted under a live torrent is made again empty on the next read, as zeros. The resume blob
 * goes too: with no file there, `check()` answers no_error, and the saved have-set is believed.
 */
export const releaseStorage = async (live: Session, h: number, ih: string, reason: Said, patch: Partial<Persisted> = {}) => {
  const pendingResume = resumeInFlight.get(h)
  failReads(h, reason)
  live.removeTorrent(h, true)
  untrack(h)
  await withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
  // downloaded again, it is copied to the person's folder again
  await del(copiedKey(ih)).catch(() => {})
  await forgetPlaces(ih)
  if (pendingResume) {
    void pendingResume.then(() => {
      if (!handles.some((x) => infoHashByHandle.get(x) === ih)) void withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
    })
  }
  await patchList(ih, { started: false, paused: false, ...patch })
  // the page's row names the handle until the next state, and a command for it would be lost
  postState()
}

const evict = (live: Session, h: number, ih: string) =>
  releaseStorage(live, h, ih, forPage.formatMessage({ id: 'torrent removed to make room', defaultMessage: 'torrent removed to make room' }))

// what a pass may give up, and what is still in its grace, which only a verdict on the room counts
const collectCandidates = async (list: Persisted[], now: number) => {
  const byHash = new Map(list.map((e) => [e.infoHash, e]))
  const evictable: EvictionCandidate[] = []
  const graced: EvictionCandidate[] = []
  for (const h of [...handles]) {
    const ih = infoHashByHandle.get(h)
    if (!ih) continue
    const entry = byHash.get(ih)
    // only what the player asked for, and only where deleting a directory can reach nothing else
    if (!entry?.ephemeral || !ownsItsDirectory(entry.savePath, ih)) continue
    if (viewers.get(h)?.size || waitedOn(h)) continue
    const usedAt = entry.lastUsedAt ?? entry.addedAt
    const bytesOnDisk = (await storage?.usageOf(entry.savePath)) ?? 0
    if (bytesOnDisk <= 0) continue
    const inGrace = now - (lastReadAt.get(h) ?? 0) < READ_GRACE_MS || now - usedAt < RECENT_USE_MS
    const found = { infoHash: ih, usedAt, bytesOnDisk }
    if (inGrace) graced.push(found); else evictable.push(found)
  }
  return { evictable, graced }
}

// from the estimate after a pass, never from the plan: a pass that just freed 10 GB must not call the origin full
export let storageFull: StorageFull = false
const reportSpace = (verdict: Verdict, keptRefusedBytes: number) => {
  const full = isOriginFull(verdict) && (isOriginFull({ ...verdict, refusedBytes: verdict.refusedBytes - keptRefusedBytes }) || 'kept')
  if (full === storageFull) return
  storageFull = full
  post({ type: 'storage-full', full, usedBytes: verdict.usedBytes, limitBytes: verdict.limitBytes })
}

export const SWEEP_INTERVAL_MS = 10 * 60_000
export const SWEEP_FIRST_MS = 60_000

/**
 * Save directories a page is writing into. The copy comes before the add, so for minutes the directory has no list
 * entry and no handle, which is what the orphan sweep deletes. In memory only: a tab that dies mid-copy leaves a real
 * orphan. A page asserts its own again after a handover, as a new engine starts with none.
 */
const reservedHashes = new Set<string>()
let copiesStarted = 0
export const reserveStorage = (infoHash: string, on: boolean) => {
  if (on) {
    copiesStarted++
    reservedHashes.add(infoHash)
  } else reservedHashes.delete(infoHash)
}

let sweepRunning = false
export const runOrphanSweep = async (): Promise<number> => {
  if (!session || sweepRunning) return 0
  sweepRunning = true
  try {
    const list = await loadList()
    const listedHashes = new Set(list.map((e) => e.infoHash.toLowerCase()))
    for (const ih of reservedHashes) listedHashes.add(ih.toLowerCase())
    const claimedNames = new Set<string>()
    let attributable = true

    // an add writes the list after the engine has made the directory, so what runs counts as known before its entry
    // lands
    for (const h of handles) {
      const ih = infoHashByHandle.get(h)
      if (ih) listedHashes.add(ih.toLowerCase())
      const savePath = savePathByHandle.get(h) ?? SHARED_ROOT
      // a .torrent add writes into its own directory before the engine reports its hash
      if (savePath.startsWith(SHARED_ROOT + '/')) listedHashes.add(savePath.slice(SHARED_ROOT.length + 1).toLowerCase())
      if (savePath !== SHARED_ROOT) continue
      const names = rootEntriesOf(h)
      // in the shared root and no layout yet: its folder cannot be told from an orphan
      if (!names.length) { attributable = false; continue }
      for (const name of names) claimedNames.add(name)
    }

    for (const e of list) {
      const savePath = e.savePath || SHARED_ROOT
      // its own directory under the cache root, which the second sweep below judges by name
      if (isCacheSavePath(savePath)) continue
      if (savePath !== SHARED_ROOT && !savePath.startsWith(SHARED_ROOT + '/')) { attributable = false; continue }
      if (savePath !== SHARED_ROOT) continue
      if (e.rootEntry) { claimedNames.add(e.rootEntry); continue }
      const live = handles.some((h) => infoHashByHandle.get(h) === e.infoHash)
      // Should run but does not, and never recorded what it occupies. One that never started here has written nothing.
      if (!live && e.started !== false) attributable = false
    }

    const root = await navigator.storage.getDirectory()
    const removed = [
      ...await sweepSaveRoot(root, SHARED_ROOT, { listedHashes, claimedNames, attributable }),
      // nothing but hash directories is ever written there, so only those can be judged
      ...await sweepSaveRoot(root, CACHE_ROOT, { listedHashes, claimedNames: new Set(), attributable: false }),
    ]
    await sweepProbes(root).catch(() => 0)
    if (removed.length) console.log('[worker] removed storage nothing owns', removed)
    return removed.length
  } catch (err) {
    console.error('[worker] orphan sweep failed', String(err))
    return 0
  } finally { sweepRunning = false }
}

export let budgetPassRunning = false
// asked for while a pass runs, mostly by a viewer attaching after it read what the watched files owe, so it runs again
let budgetPassAgain = false
export const runStorageBudget = async () => {
  const live = session
  if (!live) return
  if (budgetPassRunning) { budgetPassAgain = true; return }
  budgetPassRunning = true
  // the last figure this pass measured, reported in `finally`: a pass that fails part way is when a full origin most
  // needs saying
  let measured: Space | null = null
  let owed: Owed = { pendingBytes: 0, laterBytes: 0, refusedBytes: 0, keptRefusedBytes: 0, rooms: new Map(), tooBig: new Set(), left: new Map() }
  let candidates: EvictionCandidate[] = []
  let graced: EvictionCandidate[] = []
  // Until a write is refused the numbers cannot say it: the ponyfill latches the first quota, so a file that grows past
  // it reads as owing more than is free while every write still lands.
  const verdict = (space: Space): Verdict => ({
    ...space,
    pendingBytes: bounded() ? owed.laterBytes : 0,
    refusedBytes: owed.refusedBytes,
    // what the unwatched files give back is cache too, so no pass calls the origin full before their drop lands
    candidates: [...candidates, ...graced, ...[...owed.left].map(([h, bytesOnDisk]) => ({ infoHash: infoHashByHandle.get(h) ?? '', usedAt: 0, bytesOnDisk }))],
  })
  const replanAll = () => {
    roomByHandle.clear()
    tooBig.clear()
    giving.clear()
    for (const [h, room] of owed.rooms) roomByHandle.set(h, room)
    for (const h of owed.tooBig) tooBig.add(h)
    for (const h of owed.left.keys()) giving.add(h)
    for (const h of new Set([...roomByHandle.keys(), ...windows.keys(), ...giving])) replan(h)
  }
  try {
    let space = await measureSpace()
    if (!space) return
    measured = space
    let earlier = 0
    const seen = (now: Space): Space => {
      const footprint = cache.footprint()
      // a cache write grows by a chunk at most, so it is refused within a chunk of the ceiling, where a write of a kept
      // download can grow its file by gigabytes at once
      const refused = [...viewers.keys()].some((h) => {
        const id = session?.files(h)?.storageIndex
        return id !== undefined && ephemeralHandles.has(h) && isCacheSavePath(savePathByHandle.get(h)) && storage?.refusedFile(id) !== undefined
      })
      // a refusal first seen after a delete of this pass may have met the usage before it; only this pass's readings,
      // as a ceiling that floats can be under a usage an earlier pass read
      if (refusedCeiling === undefined && refused) refusedCeiling = Math.max(now.usedBytes, earlier)
      earlier = now.usedBytes
      const judged = refusedCeiling === undefined ? now : { ...now, limitBytes: Math.min(now.limitBytes, Math.max(refusedCeiling, now.usedBytes)) }
      lastMeasured = { space: judged, footprint }
      return judged
    }
    space = measured = seen(space)
    // before the list is read, so a pass whose list read fails still reports what the watched files owe
    owed = await owedByViewers(space)
    const collected = await collectCandidates(await loadList(), Date.now())
    candidates = collected.evictable
    graced = collected.graced
    owed = await owedByViewers(space, collected)
    let gaveUp = false
    // One at a time, measured again in between: the plan's sizes decide the order and whether to start, and the
    // browser's own accounting when there is room, so a wrong size costs one more pass rather than the whole cache.
    while (candidates.length) {
      const [next] = planEviction({ ...space, pendingBytes: owed.pendingBytes, candidates })
      if (!next) break
      const freed = candidates.find((c) => c.infoHash === next)?.bytesOnDisk ?? 0
      candidates = candidates.filter((c) => c.infoHash !== next)
      const h = handles.find((x) => infoHashByHandle.get(x) === next)
      if (h === undefined) continue
      // asked again right before the delete: measuring takes seconds, and commands do not wait for this pass
      if (viewers.get(h)?.size || waitedOn(h)) continue
      const before = space.usedBytes
      // No honest figure until the delete is read back. Cleared before `evict`, whose list write can fail on a full
      // origin with the bytes already gone: `finally` would then report the usage of before.
      measured = null
      await evict(live, h, next)
      gaveUp = true
      const after = await settleAfterDelete(before, freed)
      if (!after) return
      space = measured = seen(after)
      owed = await owedByViewers(space, { evictable: candidates, graced })
    }
    // a watched torrent stopped on a refused write restarts now, not at its backoff's next try, minutes away
    if (gaveUp) for (const h of viewers.keys()) recovery.retry(h, Date.now())
    replanAll()
    // bytes nothing owns, as an account switch leaves behind, can always go, so sweep before calling the origin full
    if (isOriginFull(verdict(space)) && await runOrphanSweep()) {
      space = seen((await settleAfterDelete(space.usedBytes)) ?? space)
      owed = await owedByViewers(space, { evictable: candidates, graced })
      for (const h of viewers.keys()) recovery.retry(h, Date.now())
      replanAll()
    }
    measured = space
  } catch (err) {
    console.error('[worker] storage budget pass failed', String(err))
  } finally {
    budgetPassRunning = false
    if (measured) {
      reportSpace(verdict(measured), owed.keptRefusedBytes)
      kept = { room: keptRoom(verdict(measured), keptBounded()), grownAt: measured.grownAt }
    }
    if (budgetPassAgain) { budgetPassAgain = false; void runStorageBudget() }
  }
}
