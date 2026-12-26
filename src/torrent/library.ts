// Only the fields `portableOf` names reach the cloud backup, the others describe this device.
// started: false is not in this device's session (synced from another one, evicted, or its files deleted), else it is
// paused: a pause the user asked for, kept across reloads so auto-recovery never undoes it
// resumed: a start the user asked for, after which the idle park leaves a temporary torrent running until their pause
// forced: the user's Force start, outside libtorrent's queue until their Pause or Resume
// seedStopped: stopped by the seeding limits. seedBypass: the user started it past them, until the limits change
// overMobile: the user started it on mobile data, where the others wait for Wi-Fi, until Wi-Fi is back
// ephemeral: asked for by the player and not the user: only these are ever auto-deleted, by lastUsedAt
// rootEntry: the one name it takes inside its save path, by which the orphan sweep accounts for it
// wantedFiles: absent means all. Kept here, as firstLast is, because clearStreamWindow rewrites the whole priority map
// saveTo: where the user wants it. savePath is where its bytes are, and the two disagree until a download finishes
// downloadLimit, uploadLimit: bytes per second, absent for never set and 0 for deliberately unlimited. The engine cannot
// be asked for them: its getters are sync calls into an io_context that only runs inside a tick
// switches: libtorrent's flags (setSwitches in worker.ts), which the engine loses with a stream window and on a removal
export type Persisted = {
  infoHash: string, magnet: string, savePath: string, addedAt: number,
  started?: boolean, paused?: boolean, resumed?: boolean, forced?: boolean, ephemeral?: boolean, lastUsedAt?: number, rootEntry?: string,
  seedStopped?: boolean, seedBypass?: boolean, overMobile?: boolean,
  saveTo?: SaveLocation, wantedFiles?: number[], firstLast?: boolean,
  downloadLimit?: number, uploadLimit?: number, switches?: number,
  /** Made on this device from the person's own files, wherever its bytes are: auto-save must not write a third copy. */
  created?: boolean,
  /** `files` has no pads, so `index` is a file's number in the engine's list. Absent, it is the place here. */
  name?: string, size?: number, files?: { name: string, size: number, index?: number }[],
  /**
   * Totals across sessions, kept here since libtorrent's own ride in the resume data, which is written once for a
   * finished torrent. Merged between devices by the highest (`mergeTotals` in uptime.ts).
   */
  activeSeconds?: number, seedingSeconds?: number,
  /** Bytes, kept and merged as the seconds are. */
  downloaded?: number, uploaded?: number, wasted?: number,
  /**
   * BEP 27's flag. Without its `.torrent` such a torrent must not be added by its bare magnet, which would announce it on
   * the public DHT.
   */
  private?: boolean,
}

/**
 * Where a torrent's bytes live: `browser` is OPFS, `folder` the directory the user granted for finished downloads, and
 * `source` the person's own files a torrent was made from, which Ripple never moves, copies or deletes. A test for
 * `'folder'` with an else takes `source` for browser storage.
 */
export type SaveLocation = 'browser' | 'folder' | 'source'

/**
 * The save root from before per-torrent directories. Nothing rooted here is ever auto-evicted: a single-file torrent has
 * no directory of its own here, so two with the same filename are the same OPFS file.
 */
export const SHARED_ROOT = '/dl'

export const savePathFor = (infoHash: string | null) => (infoHash ? SHARED_ROOT + '/' + infoHash : SHARED_ROOT)

/** Where a new cache torrent is kept, as chunk files (`chunked-storage.ts`). Older ones stay at `/dl/<infoHash>`. */
export const CACHE_ROOT = '/cache'

export const cacheSavePathFor = (infoHash: string) => CACHE_ROOT + '/' + infoHash

export const isCacheSavePath = (savePath: string | undefined): boolean => !!savePath?.startsWith(CACHE_ROOT + '/')

/** Only a torrent that owns its whole directory can have that directory deleted out from under it. */
export const ownsItsDirectory = (savePath: string | undefined, infoHash: string | undefined) =>
  !!infoHash && (savePath === savePathFor(infoHash) || savePath === cacheSavePathFor(infoHash))

/**
 * Whether an add of `adding` onto `was` leaves the torrent in the reclaimable cache. The engine asks it too, or it would
 * park a torrent the list calls the user's own. One not on this device has no copy here to keep: as the person's own, a
 * link to one episode of it would download the whole torrent for good.
 */
export const staysEphemeral = (was: Persisted | null | undefined, adding: boolean): boolean =>
  adding && (!was || was.ephemeral === true || was.started === false)

/** A temporary torrent's choice is its page's (one episode of a pack), so it ends once the person takes the torrent. */
export const keptChoice = (was: Persisted | null | undefined, ephemeral: boolean): number[] | undefined =>
  was?.ephemeral === true && !ephemeral ? undefined : was?.wantedFiles

/**
 * An entry combined with an add of the same torrent. `started`, `paused` and the other run flags are the add's alone: a
 * stale `started: false` would leave a torrent running now that the next restore skips. `savePath` is the old one, where
 * the bytes already are. An add leaves most other fields out, so each names the old value too, or the spread would erase
 * it: a new field needs its line here.
 */
export const mergeEntry = (was: Persisted | null | undefined, next: Persisted): Persisted => {
  const { private: nextPrivate, ...rest } = next
  const priv = nextPrivate === true || was?.private === true
  return was
    ? {
      ...rest,
      ephemeral: staysEphemeral(was, next.ephemeral === true),
      addedAt: Math.min(was.addedAt, next.addedAt),
      lastUsedAt: Math.max(was.lastUsedAt ?? 0, next.lastUsedAt ?? next.addedAt),
      savePath: was.savePath || next.savePath,
      rootEntry: next.rootEntry ?? was.rootEntry,
      name: next.name ?? was.name,
      size: next.size ?? was.size,
      files: next.files ?? was.files,
      downloadLimit: next.downloadLimit ?? was.downloadLimit,
      uploadLimit: next.uploadLimit ?? was.uploadLimit,
      switches: next.switches ?? was.switches,
      activeSeconds: next.activeSeconds ?? was.activeSeconds,
      seedingSeconds: next.seedingSeconds ?? was.seedingSeconds,
      downloaded: next.downloaded ?? was.downloaded,
      uploaded: next.uploaded ?? was.uploaded,
      wasted: next.wasted ?? was.wasted,
      saveTo: next.saveTo ?? was.saveTo,
      wantedFiles: next.wantedFiles ?? keptChoice(was, next.ephemeral === true),
      firstLast: next.firstLast ?? was.firstLast,
      created: next.created ?? was.created,
      // once known to be private, a later add never clears it
      ...(priv ? { private: true } : {}),
    }
    : (priv ? { ...rest, private: true } : rest)
}

/** The list is mirrored to the cloud as one json document, so the files each torrent puts in it are capped. */
export const SYNCED_FILE_CAP = 100

/** Checked field by field and capped again, since it is cloud json that a newer or older ripple may have written. */
export const syncedMetadata = (e: Partial<Persisted>): Pick<Persisted, 'name' | 'size' | 'files'> => ({
  name: typeof e.name === 'string' && e.name ? e.name : undefined,
  size: typeof e.size === 'number' && Number.isFinite(e.size) && e.size >= 0 ? e.size : undefined,
  files: Array.isArray(e.files)
    ? e.files
      .filter((f): f is { name: string, size: number, index?: number } =>
        !!f && typeof f.name === 'string' && typeof f.size === 'number' && Number.isFinite(f.size)
        && (f.index === undefined || (Number.isSafeInteger(f.index) && f.index >= 0)))
      .slice(0, SYNCED_FILE_CAP)
    : undefined,
})

const numbered = (files?: Persisted['files']) => files?.some((f) => f.index !== undefined) === true

/**
 * An entry's name, size and files, with what this copy lacks from another device's. A file list from before 2026-12-23
 * lacks its files' numbers in the engine's list, and gives way to one that has them.
 */
export const filledMetadata = (mine: Partial<Persisted>, theirs: Partial<Persisted>): Pick<Persisted, 'name' | 'size' | 'files'> => {
  const { name, size, files } = syncedMetadata(theirs)
  return {
    name: mine.name ?? name,
    size: mine.size ?? size,
    files: mine.files && (numbered(mine.files) || !numbered(files)) ? mine.files : files,
  }
}

/** The page reads it too, at mount, to show thumbnails seconds before the engine exists. */
export const LIST_KEY = 'ripple:torrents'

/**
 * A torrent removed from the library. The cloud backup is merged, so without this the next write would put the entry
 * back. An entry added after `removedAt` survives it.
 */
export type Removal = { infoHash: string, removedAt: number }

export const REMOVED_KEY = 'ripple:removed'

/** The latest removal of each torrent across every source given. Checked, since one is cloud json. */
export const mergeRemovals = (...sources: unknown[]): Removal[] => {
  const latest = new Map<string, number>()
  for (const source of sources) {
    if (!Array.isArray(source)) continue
    for (const r of source as (Partial<Removal> | null)[]) {
      if (typeof r?.infoHash !== 'string' || !r.infoHash) continue
      if (typeof r.removedAt !== 'number' || !Number.isFinite(r.removedAt)) continue
      latest.set(r.infoHash, Math.max(latest.get(r.infoHash) ?? r.removedAt, r.removedAt))
    }
  }
  return [...latest].map(([infoHash, removedAt]) => ({ infoHash, removedAt }))
}

/** A test for entries: true when the entry was never removed, or added again after its latest removal. */
export const survivesRemovals = (removals: readonly Removal[]) => {
  const removedAt = new Map(removals.map((r) => [r.infoHash, r.removedAt]))
  return (e: Pick<Persisted, 'infoHash' | 'addedAt'>): boolean => {
    const at = removedAt.get(e.infoHash)
    return at === undefined || (e.addedAt ?? 0) > at
  }
}

/**
 * An import with every removal applied to both sides. A local entry is dropped only when this browser is not running it,
 * so a removal on one device never stops a download on another.
 */
export const applyRemovals = (list: Persisted[], incoming: Persisted[], removals: readonly Removal[]) => {
  const survives = survivesRemovals(removals)
  const kept = incoming.filter((e) => !!e && survives(e))
  const back = new Set(kept.map((e) => e.infoHash))
  return {
    list: list.filter((e) => e.started !== false || back.has(e.infoHash) || survives(e)),
    incoming: kept,
  }
}

/** The resume blob. The worker writes it with the info dictionary in it, and the page rebuilds a .torrent from that. */
export const resumeKey = (infoHash: string) => 'ripple:resume:' + infoHash

/**
 * The `.torrent`: the file it was added from, byte for byte, else one the worker rebuilt from the resume data, or the
 * account's copy.
 */
export const torrentKey = (infoHash: string) => 'ripple:torrent:' + infoHash

/** Where a torrent's picture lives. The page writes it; the worker drops it with a row it removes. */
export const thumbnailKey = (infoHash: string) => 'ripple:thumb:' + infoHash

/** Where auto-save keeps what it copied of a torrent. The page writes it; the worker drops it with a row it removes. */
export const copiedKey = (infoHash: string) => 'ripple:copied:' + infoHash

/**
 * Where a torrent's files are that are not at their path in a folder: `Places` in moved-files.ts. The worker writes it
 * after a search and the page after a pick, and the worker drops it with the row or the copy it was for.
 */
export const placesKey = (infoHash: string) => 'ripple:places:' + infoHash

/** When each file of a torrent in a folder was last written as its pieces were checked, by the engine's file index. */
export const writtenKey = (infoHash: string) => 'ripple:written:' + infoHash
