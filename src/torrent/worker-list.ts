import { get, set, del, update } from 'idb-keyval'
import type { Session } from 'libtorrent-wasm'
import type { Persisted, Removal } from './library'
import type { Places } from './moved-files'
import {
  LIST_KEY, REMOVED_KEY, SYNCED_FILE_CAP, copiedKey, mergeEntry, mergeRemovals, placesKey, resumeKey, thumbnailKey, torrentKey,
  writtenKey,
} from './library'
import { nativeSavePathFor } from './hybrid-storage'
import { placesByPath, writtenByPath, handles, infoHashByHandle, post, pumpAlerts, needsRootEntry, rootEntriesOf } from './worker-state'

/** The handle a created torrent is read from. The page writes and reads it, and this worker only deletes it. */
const sourceKey = (ih: string) => 'ripple:source:' + ih
/**
 * The trackers the person added to a torrent, as a move deletes the resume data that carries them and a created torrent
 * has none. Never in the synced list: a tracker url can carry a private passkey.
 */
export const addedTrackersKey = (ih: string) => 'ripple:trackers:' + ih

export const loadList = async (): Promise<Persisted[]> => (await get(LIST_KEY)) ?? []

// Chrome keeps a value over 64 KB, which the list is from about 150 torrents on, in a file of its own, and can lose it
// in a power cut. Every read then fails for good and an `update` never ends, but it can be written anew (Chromium 149).
const LIST_COPY_KEY = `${LIST_KEY}:copy`
const LIST_COPY_MS = 10 * 60_000
let copyDue = 0

export const firstList = async (): Promise<Persisted[]> => {
  try { return await loadList() } catch (err) {
    const copy = await get<Persisted[]>(LIST_COPY_KEY)
    if (!copy) throw err
    await set(LIST_KEY, copy)
    return copy
  }
}

// update() keeps each read-modify-write in one IDB transaction, so interleaved async handlers can't drop entries
export const changeList = async (change: (list: Persisted[]) => Persisted[]): Promise<Persisted[]> => {
  let list: Persisted[] = []
  await update<Persisted[]>(LIST_KEY, (prev) => (list = change(prev ?? [])))
  if (Date.now() >= copyDue) {
    copyDue = Date.now() + LIST_COPY_MS
    void set(LIST_COPY_KEY, list).catch(() => {})
  }
  return list
}

// `over` lands after the merge, for a save path the merge would keep
export const upsertList = async (entry: Persisted, over?: Partial<Persisted>) => {
  // after its last removal, which a clock that was ahead can have dated later than now
  const removal = (await get<Removal[]>(REMOVED_KEY).catch(() => undefined))?.find((r) => r.infoHash === entry.infoHash)
  const added = { ...entry, addedAt: Math.max(entry.addedAt, (removal?.removedAt ?? 0) + 1) }
  const list = await changeList((list) => {
    const i = list.findIndex((e) => e.infoHash === entry.infoHash)
    const merged = { ...mergeEntry(i >= 0 ? list[i] : null, added), ...over }
    if (i >= 0) list[i] = merged; else list.push(merged)
    return list
  })
  // a .torrent has its name and files from the add on, and a pass before this found no entry to put them in
  for (const [h, ih] of infoHashByHandle) if (ih === entry.infoHash) needsRootEntry.add(h)
  post({ type: 'list', list })
}

// `quiet` skips the broadcast, as every `list` message arms a debounced cloud backup write
export const patchEntries = async (patches: ReadonlyMap<string, Partial<Persisted>>, quiet = false) => {
  const list = await changeList((list) => list.map((e) => ({ ...e, ...patches.get(e.infoHash) })))
  if (!quiet) post({ type: 'list', list })
}
export const patchList = (ih: string, patch: Partial<Persisted>, quiet = false) => patchEntries(new Map([[ih, patch]]), quiet)

export const keepLayouts = (live: Session) => {
  // Metadata lands here once. `rootEntry` lets the orphan sweep account for the torrent when it does not run, and the
  // rest gives another device of the account, which has only the magnet, a name and a size to show.
  const landed = new Map<string, Partial<Persisted>>()
  for (const h of [...needsRootEntry]) {
    const [name] = rootEntriesOf(h)
    if (!name) continue
    needsRootEntry.delete(h)
    const ih = infoHashByHandle.get(h)
    if (!ih) continue
    const files = live.files(h)
    landed.set(ih, {
      rootEntry: name,
      name,
      // not `totalSize`, which covers the pads: a created hybrid torrent would fail its size check on the next load
      size: files?.contentSize,
      // Capped, as the whole library is mirrored in one json blob. A reader takes a list of exactly the cap as
      // incomplete, which is why `size` is stored apart.
      // pads excluded, so a file after one says its number in the engine's list, by which a link and a plugin name it
      files: files?.files.map((f, index) => ({ ...f, index })).filter((f) => !f.pad).slice(0, SYNCED_FILE_CAP)
        .map(({ path, size, index }, place) => ({ name: path, size, ...(index === place ? {} : { index }) })),
      ...(live.isPrivate?.(h) === true ? { private: true } : {}),
    })
  }
  // one write for all, as each has every tab draw the list again; not quiet, as the cloud write follows the broadcast
  if (landed.size) void patchEntries(landed).catch(() => {})
}

/**
 * Store the list in the order of the engine's queue: no saved state holds a torrent's place in it, and the restart adds
 * the list from first to last, each at the queue's end.
 */
export const keepQueueOrder = async (live: Session) => {
  // a move shows only in the statuses asked for after it
  for (const h of handles) live.postStatus(h)
  live.tick()
  pumpAlerts(live)
  const places = new Map([...infoHashByHandle].map(([h, ih]) => [ih, live.status(h)?.queuePosition ?? -1]))
  const last = handles.length
  // a finished torrent's place is -1, and it goes last with those not on this device
  const placeOf = (e: Persisted) => { const at = places.get(e.infoHash) ?? -1; return at < 0 ? last : at }
  await changeList((list) => list.sort((a, b) => placeOf(a) - placeOf(b)))
}

export const touchUsed = (h: number) => {
  const ih = infoHashByHandle.get(h)
  if (ih) void patchList(ih, { lastUsedAt: Date.now() }, true).catch(() => {})
}
export const keepPlaces = async (ih: string, places: Places) => {
  placesByPath.set(nativeSavePathFor(ih), places)
  await set(placesKey(ih), places).catch(() => {})
}
export const forgetPlaces = async (ih: string) => {
  placesByPath.delete(nativeSavePathFor(ih))
  writtenByPath.delete(nativeSavePathFor(ih))
  await del(placesKey(ih)).catch(() => {})
  await del(writtenKey(ih)).catch(() => {})
}
export const forgetStored = async (ih: string) => {
  await del(resumeKey(ih)).catch(() => {})
  await del(torrentKey(ih)).catch(() => {})
  await del(sourceKey(ih)).catch(() => {})
  await del(addedTrackersKey(ih)).catch(() => {})
  // the page drops it on a Remove too, but a row taken by another device's removal has no page action
  await del(thumbnailKey(ih)).catch(() => {})
  await del(copiedKey(ih)).catch(() => {})
  await forgetPlaces(ih)
}
export const removeFromList = async (ih: string) => {
  // the list's copy must lose it now too
  copyDue = 0
  let addedAt = 0
  const list = await changeList((list) => {
    addedAt = list.find((e) => e.infoHash === ih)?.addedAt ?? 0
    return list.filter((e) => e.infoHash !== ih)
  })
  // for the cloud backup, whose next write would put the entry back. Not dated before the add, which a clock that was
  // ahead can have dated later than now
  await update<Removal[]>(REMOVED_KEY, (prev) => mergeRemovals(prev, [{ infoHash: ih, removedAt: Math.max(Date.now(), addedAt) }]))
  await forgetStored(ih)
  post({ type: 'list', list })
}

export const clearList = async () => {
  let dropped: Persisted[] = []
  copyDue = 0
  await changeList((list) => { dropped = list; return [] })
  // the previous account's removals, which would otherwise hide the next account's torrents
  await del(REMOVED_KEY).catch(() => {})
  for (const e of dropped) await forgetStored(e.infoHash)
  post({ type: 'list', list: [], synced: true })
}
