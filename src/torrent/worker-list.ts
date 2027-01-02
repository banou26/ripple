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
export const addedWebSeedsKey = (ih: string) => 'ripple:webseeds:' + ih
export const removedWebSeedsKey = (ih: string) => 'ripple:webseeds-removed:' + ih
/** Local NNTP server defaults (host, port, username, connections). Never cloud-synced and never holds passwords. */
export const NNTP_SERVER_KEY = 'ripple:nntp-server'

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

/**
 * What the browser had no room to keep, by key, as when a removal is written down and its files are only just going. It
 * holds for this engine all the same, and is written with the key's next change, once files are gone, or after
 * {@link KEEP_AGAIN_MS}.
 */
const unkept = new Map<string, unknown>()
const KEEP_AGAIN_MS = 2_000
let keepAgain: ReturnType<typeof setTimeout> | undefined

const latest = async <T>(key: string) => (unkept.has(key) ? structuredClone(unkept.get(key)) as T : get<T>(key))

// update() keeps each read-modify-write in one IDB transaction, so interleaved async handlers can't drop entries
const keep = async <T>(key: string, change: (value: T | undefined) => T): Promise<T> => {
  let value: T | undefined
  try {
    await withIdbRetry(() => update<T>(key, (stored) => (value = change(unkept.has(key) ? structuredClone(unkept.get(key)) as T : stored))))
    unkept.delete(key)
  } catch (err) {
    if (!isIdbFull(err)) throw err
    unkept.set(key, value ??= change(await latest<T>(key)))
    keepAgain ??= setTimeout(() => { keepAgain = undefined; keepUnkept() }, KEEP_AGAIN_MS)
  }
  return value as T
}
export const keepUnkept = () => { for (const key of [...unkept.keys()]) void keep(key, (held) => held).catch(() => {}) }

export const loadList = async (): Promise<Persisted[]> => (await latest<Persisted[]>(LIST_KEY)) ?? []
export const changeRemovals = (change: (removals: Removal[] | undefined) => Removal[]) => keep<Removal[]>(REMOVED_KEY, change)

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

let newest: Persisted[] = []
export const changeList = async (change: (list: Persisted[]) => Persisted[]) => {
  newest = await keep<Persisted[]>(LIST_KEY, (list) => change(list ?? []))
  if (Date.now() >= copyDue) {
    copyDue = Date.now() + LIST_COPY_MS
    void set(LIST_COPY_KEY, newest).catch(() => {})
  }
}
/** Never the list a caller's own change left, which another change may have followed: a tab would keep the older one. */
export const tellList = (more: { synced?: true } = {}) => post({ type: 'list', list: newest, ...more })

// `over` lands after the merge, for a save path the merge would keep
export const upsertList = async (entry: Persisted, over?: Partial<Persisted>) => {
  // after its last removal, which a clock that was ahead can have dated later than now
  const removal = (await latest<Removal[]>(REMOVED_KEY).catch(() => undefined))?.find((r) => r.infoHash === entry.infoHash)
  const added = { ...entry, addedAt: Math.max(entry.addedAt, (removal?.removedAt ?? 0) + 1) }
  await changeList((list) => {
    const i = list.findIndex((e) => e.infoHash === entry.infoHash)
    const merged = { ...mergeEntry(i >= 0 ? list[i] : null, added), ...over }
    if (i >= 0) list[i] = merged; else list.push(merged)
    return list
  })
  // a .torrent has its name and files from the add on, and a pass before this found no entry to put them in
  for (const [h, ih] of infoHashByHandle) if (ih === entry.infoHash) needsRootEntry.add(h)
  tellList()
}

// `quiet` skips the broadcast, as every `list` message arms a debounced cloud backup write
export const patchEntries = async (patches: ReadonlyMap<string, Partial<Persisted>>, quiet = false) => {
  await changeList((list) => list.map((e) => ({ ...e, ...patches.get(e.infoHash) })))
  if (!quiet) tellList()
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
  await del(addedWebSeedsKey(ih)).catch(() => {})
  await del(removedWebSeedsKey(ih)).catch(() => {})
  // the page drops it on a Remove too, but a row taken by another device's removal has no page action
  await del(thumbnailKey(ih)).catch(() => {})
  await del(copiedKey(ih)).catch(() => {})
  await forgetPlaces(ih)
}
export const removeFromList = async (ih: string) => {
  // the list's copy must lose it now too
  copyDue = 0
  let addedAt = 0
  await changeList((list) => {
    addedAt = list.find((e) => e.infoHash === ih)?.addedAt ?? addedAt
    return list.filter((e) => e.infoHash !== ih)
  })
  // for the cloud backup, whose next write would put the entry back. Not dated before the add, which a clock that was
  // ahead can have dated later than now
  const removal = { infoHash: ih, removedAt: Math.max(Date.now(), addedAt) }
  await changeRemovals((removals) => mergeRemovals(removals, [removal]))
  await forgetStored(ih)
  tellList()
}

export const clearList = async () => {
  let dropped: Persisted[] = []
  copyDue = 0
  await changeList((list) => { dropped = list; return [] })
  // the previous account's removals, which would otherwise hide the next account's torrents
  unkept.delete(REMOVED_KEY)
  await del(REMOVED_KEY).catch(() => {})
  for (const e of dropped) await forgetStored(e.infoHash)
  post({ type: 'list', list: [], synced: true })
}
