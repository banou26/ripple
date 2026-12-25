import { get, set, del, update } from 'idb-keyval'
import type { Session, TorrentStatus } from 'libtorrent-wasm'
import type { Persisted } from './library'
import { CHECKING_STATES } from './recovery'
import { resumeKey, torrentKey, writtenKey } from './library'
import { isGrantedSavePath, isSourceSavePath } from './hybrid-storage'
import { buildTorrentFile, infoFromResume, magnetExtras } from './torrent-export'
import { session, writtenByPath, handles, byHandle, magnetByHandle, infoHashByHandle, savePathByHandle } from './worker-state'
import { holdingUpload } from './worker-control'
import { loadList } from './worker-list'

// what the blob last written for each handle was taken from, so a torrent with nothing new is not written again
export const resumeSaved = byHandle<string>()
// the pieces held as well as the bytes fetched, since a film played through a window drops some as it gains others
export const savedFrom = (st: TorrentStatus) => [st.paused, st.allTimeDownload, st.totalDone].join()

const resumeRetry = byHandle<{ tries: number, at: number }>()

/**
 * A magnet has no directory in OPFS until its first write, and the restore reads a resume blob with none behind it as
 * storage the browser cleared (`opfsHasData`), which stops the torrent.
 */
const ensureSavePath = async (savePath: string | undefined) => {
  if (!savePath || isGrantedSavePath(savePath)) return
  let dir = await navigator.storage.getDirectory()
  for (const segment of savePath.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(segment, { create: true })
}

/**
 * Keeps a .torrent for a torrent added by magnet, so a move, a Download on another device and Save .torrent need no
 * peer. Never over one already kept, which may have trackers a rebuild cannot know.
 */
export const keepTorrentFile = async (ih: string, resume: Uint8Array, magnet: string) => {
  if ((await get(torrentKey(ih)))?.byteLength) return
  const info = infoFromResume(resume)
  if (!info) return
  const bytes = buildTorrentFile(info, magnetExtras(magnet))
  // in one transaction, so a .torrent add's own file written since the read above stays
  await update<Uint8Array>(torrentKey(ih), (prev) => (prev?.byteLength ? prev : bytes))
}

type ResumeResult = 'saved' | 'full' | 'failed'
// Firefox closes the IndexedDB connection after a QuotaExceededError abort, so the next write, before idb-keyval drops
// its handle in `onclose`, throws InvalidStateError
export const isIdbFull = (err: unknown) => {
  const name = (err as { name?: string })?.name
  return name === 'QuotaExceededError' || name === 'InvalidStateError'
}
export const withIdbRetry = async <T>(op: () => Promise<T>): Promise<T> => {
  try {
    return await op()
  } catch (err) {
    if ((err as { name?: string })?.name !== 'InvalidStateError') throw err
    await new Promise((resolve) => setTimeout(resolve, 50))
    return op()
  }
}
export const isPrivateEntry = (h: number, entry?: Pick<Persisted, 'private'>, sess = session) =>
  entry?.private === true || sess?.isPrivate?.(h) === true

export const clearResumeIfSafe = async (h: number): Promise<boolean> => {
  const ih = infoHashByHandle.get(h)
  if (!ih) return false
  try {
    if (!(await withIdbRetry(() => get(resumeKey(ih))))?.byteLength) return true
    // Keep the only metadata copy of a private torrent when no .torrent file is stored yet.
    const isPriv = session?.isPrivate?.(h) === true
      || isPrivateEntry(h, (await withIdbRetry(() => loadList())).find((e) => e.infoHash === ih))
    if (isPriv && !(await withIdbRetry(() => get(torrentKey(ih))))?.byteLength) return false
    await withIdbRetry(() => del(resumeKey(ih)))
    resumeSaved.delete(h)
    return true
  } catch {
    return false
  }
}

// saveResumeData gives up after 8 s, longer than the loops that call this, so a second must not stack on the first
export const resumeInFlight = byHandle<Promise<ResumeResult>>()
export const persistResume = async (h: number): Promise<ResumeResult> => {
  const ih = infoHashByHandle.get(h)
  if (!ih || !session || resumeInFlight.has(h)) return 'failed'
  // a created torrent gets no blob: it holds every byte already, and a blob would only matter after its files moved
  if (isSourceSavePath(savePathByHandle.get(h))) return 'failed'
  // Nor a torrent mid-check: libtorrent writes only the pieces checked so far, and the restore trusts the blob without
  // hashing (`no_verify_files`), so the rest would download again. The blob from before the check stays.
  const st = session.status(h)
  // Nor one the engine has not reported on, which may not have started its check: a save asked with the add of a
  // .torrent whose files were on disk held none of its 16 pieces (libtorrent-wasm, node, 2026-11-15).
  if (!st || CHECKING_STATES.has(st.state)) return 'failed'
  // nor a held add, as a page closing before the park flushes it: nothing would clear its upload mode on the next load
  if (holdingUpload.has(h)) return 'failed'
  const from = savedFrom(st)
  const saving = (async (): Promise<ResumeResult> => {
    try {
      const blob = await session.saveResumeData(h)
      // given up meanwhile, and its blob would restore a have-set the disk cannot back
      if (!handles.includes(h)) return 'failed'
      await ensureSavePath(savePathByHandle.get(h))
      if (!handles.includes(h)) return 'failed'
      const written = writtenByPath.get(savePathByHandle.get(h) ?? '')
      await withIdbRetry(() => set(resumeKey(ih), blob))
      if (written) await withIdbRetry(() => set(writtenKey(ih), written))
      if (!handles.includes(h)) {
        await withIdbRetry(() => del(resumeKey(ih))).catch(() => {})
        await withIdbRetry(() => del(writtenKey(ih))).catch(() => {})
        return 'failed'
      }
      resumeSaved.set(h, from)
      await keepTorrentFile(ih, blob, magnetByHandle.get(h) ?? '').catch(() => {})
      return 'saved'
    } catch (err) {
      if (!handles.includes(h)) return 'failed'
      if (isIdbFull(err)) {
        console.warn('[worker] saving resume data skipped: storage full', String(err))
        return 'full'
      }
      console.error('[worker] saving resume data failed', String(err))
      return 'failed'
    }
  })().finally(() => resumeInFlight.delete(h))
  resumeInFlight.set(h, saving)
  return saving
}
// for a change to be saved: a save under way was asked before it, and a second is refused while that one runs
export const saveChanged = async (h: number) => { await resumeInFlight.get(h); await persistResume(h) }

const SAVE_MS = 15_000
// When each download is saved next. The first saves follow closely, as a page reloaded soon after an add goes on from the
// last one: with none it waits for a peer to send the file list again, then hashes the whole torrent, what is not there
// included (2 s and 1.7 s for 1 GB, headless Chromium, 2026-12-25).
const nextSave = byHandle<{ at: number, wait: number }>()
/** For one added from its saved state, so that a start does not save the whole library. */
export const cameBack = (h: number) => { nextSave.set(h, { at: Date.now() + SAVE_MS, wait: SAVE_MS }) }

export const saveDownloads = (live: Session, now: number) => {
  for (const h of handles) {
    const st = live.status(h)
    if (st?.state !== 3) continue
    const { at, wait } = nextSave.get(h) ?? { at: now, wait: 1_000 }
    if (now < at) continue
    nextSave.set(h, { at: now + wait, wait: Math.min(wait * 2, SAVE_MS) })
    if (resumeSaved.get(h) !== savedFrom(st)) void persistResume(h)
  }
}

export const saveFinished = (live: Session, now: number) => {
  for (const h of handles) {
    const st = live.status(h)
    // Again when its pause changes too, though a finished torrent's pieces do not: the blob carries `paused`, so one
    // parked as cache and then kept would come back stopped on every load.
    if (!st || (st.state !== 4 && st.state !== 5) || resumeSaved.get(h) === savedFrom(st) || resumeInFlight.has(h)) continue
    const retry = resumeRetry.get(h)
    if (retry && now < retry.at) continue
    void persistResume(h).then((saved) => {
      if (saved === 'saved') { resumeRetry.delete(h); return }
      const tries = (resumeRetry.get(h)?.tries ?? 0) + 1
      resumeRetry.set(h, { tries, at: Date.now() + Math.min(1_000 * 2 ** tries, 60_000) })
    })
  }
}
