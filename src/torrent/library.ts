import type { TorrentFormat } from './make-torrent'

/**
 * The shape of a library entry, and the one rule for combining two of them.
 *
 * Small and separate because it is where the damage is silent. Every field here decides something
 * the user can lose: whether a torrent is restored on the next reload, whether its bytes may be
 * reclaimed automatically, and which directory they were written to.
 */

// started === false is a torrent synced from another device and NOT added to the session; both flags are device-local and deliberately left out of the cloud backup
// absent or true means active here; paused === true is a pause the user asked for, kept across reloads so auto-recovery never restarts a torrent stopped on purpose
// resumed === true is a start the user asked for, after which the idle park leaves a temporary torrent running until their pause clears it
// forced === true is the user's Force start: the torrent runs outside libtorrent's queue until their Pause or Resume clears it
// ephemeral === true is a torrent the PLAYER asked for rather than the user: its bytes are a cache the engine may reclaim, and only those are ever auto-deleted
// lastUsedAt orders that cache; rootEntry is the one name the torrent occupies inside its save path, which is what lets the orphan sweep account for it
// wantedFiles is the file selection, absent meaning all of them, and firstLast is qBittorrent's "download first and last pieces first"; both live here rather than only in the engine because clearStreamWindow rewrites the whole priority map on every restore
// saveTo is where the user WANTS this torrent, which is not the same fact as savePath, where its bytes are: a folder cannot hold a download in progress, so the two disagree until it finishes
// downloadLimit and uploadLimit are this torrent's own speed ceilings in bytes per second, and they live here because the engine cannot be asked: the getters for them are sync calls into an io_context that only runs inside a tick, so what the user asked for is only ever what we remember asking for
// absent means never given one, which is NOT the same as 0: 0 is a torrent deliberately exempted from a limit, and collapsing the two cannot be undone once written
// switches is what the person turned on in this torrent's options, as libtorrent's flags (setSwitches in worker.ts); the end of a stream window and a removal from the engine both lose the engine's own copy
export type Persisted = {
  infoHash: string, magnet: string, savePath: string, addedAt: number,
  started?: boolean, paused?: boolean, resumed?: boolean, forced?: boolean, ephemeral?: boolean, lastUsedAt?: number, rootEntry?: string,
  /** Device-local seeding-policy pause/override flags, excluded from cloud backups by `portableOf`. */
  seedStopped?: boolean, seedBypass?: boolean,
  saveTo?: SaveLocation, wantedFiles?: number[], firstLast?: boolean,
  downloadLimit?: number, uploadLimit?: number, switches?: number,
  /**
   * True for a torrent MADE on this device from the person's own files.
   *
   * Separate from `saveTo === 'source'`, which says where the bytes are read FROM, because since the
   * copy path a created torrent can live in browser storage like any download and still be one the
   * person made. The distinction is what the auto-save mirror needs: the originals are still on
   * their disk, so mirroring a created torrent into their save folder writes a THIRD copy of
   * something they already have twice. `home.tsx` used to get that right for free by testing
   * `saveTo`, and stopped the moment a created torrent could be `browser`.
   */
  created?: boolean,
  /**
   * What the torrent IS, written once its metadata lands and then never re-derived.
   *
   * Device-portable on purpose, unlike everything above it that describes what this browser is
   * holding. A second device signed into the same account has the magnet and nothing else, so
   * without these its row could only show eight characters of infohash and a size of zero. The
   * metadata is a property of the torrent, not of the machine, so it travels.
   *
   * `files` is capped when it is written; see the writer for why and for what a truncated list
   * means to a reader. It holds no pads, so a file after one has another number in the engine's list
   * than its place here, and `index` says it. Absent, the two are the same.
   */
  name?: string, size?: number, files?: { name: string, size: number, index?: number }[],
  /**
   * Which metainfo format this torrent was CREATED in, for a torrent Ripple made.
   *
   * Needed on a later load and only for a `source` torrent, because rebuilding its handle array
   * means knowing where the pad files fall, and a pad's position depends on the format. Absent means
   * v1, which is what every torrent in the library before this field was one.
   *
   * Not in the cloud projection, and that is not an oversight: a source torrent is the person's own
   * files on one machine, so another device can never start one and has no use for the field.
   */
  format?: TorrentFormat,
  /**
   * The piece length this torrent was CREATED at, for a torrent Ripple made.
   *
   * Needed for the same reason as `format`, and it is the half that was missed: the pads are laid
   * out against the piece length, so a later load that recomputed it from the automatic rule would
   * produce a different file list for the same folder. Where the counts happen to match, the nulls
   * land at different indices and reads past the first pad serve one file's bytes for another, with
   * nothing reporting an error. Absent means the automatic choice, which is what it was.
   */
  pieceLength?: number,
  /**
   * How long this torrent has run, and of that how long it has seeded, across every session.
   *
   * Kept here rather than left to libtorrent's own counters, which do survive in resume data and in
   * practice do not survive at all: a finished torrent's blob is written once and never again, and a
   * torrent created from the user's own files has no blob by design. `uptime.ts` has the detail and
   * the rule that stops the two mechanisms counting the same seconds twice.
   *
   * Synced between devices with the bytes below, by the highest of each.
   */
  activeSeconds?: number, seedingSeconds?: number,
  /**
   * Bytes moved across every session, accumulated here for the reason the seconds above are.
   *
   * libtorrent counts `all_time_download` and `all_time_upload` itself and rides them in resume data,
   * and they come back exactly as unreliably: a finished torrent's blob is written once and then
   * never again, so a library left seeding reports whatever it had uploaded seconds after it
   * finished. That reads as the upload total resetting on every reload.
   *
   * These travel between devices. The owner asked for stats that agree across
   * their machines, and the merge is a maximum rather than a sum: a laptop on 3 GB and a desktop on
   * 2 GB both end on 3 GB. See `mergeTotals` in uptime.ts for why a maximum is the one merge that can
   * be run in any order, any number of times, without moving a number backwards.
   */
  downloaded?: number, uploaded?: number, wasted?: number,
  /**
   * True when this torrent's info dictionary carries BEP 27's `private` flag.
   *
   * Device-portable like `name`, `size` and `files`: it is a property of the torrent itself, not
   * of this browser. Keeping it on the persisted entry and mirroring it to the account lets
   * `restore`, `relocate` and `startEntries` refuse to fall back to a bare magnet when the kept
   * `.torrent` is absent (a bare magnet has no info dict, so libtorrent would announce a private
   * infohash on the public DHT), and lets a second device withhold Copy magnet and share links
   * before the `.torrent` file has been pulled.
   */
  private?: boolean,
}

/**
 * Where a torrent's files are meant to live.
 *
 * Declared here rather than in `save-location.ts`, which owns the rules, because that module reads
 * save paths out of this one and the dependency cannot run both ways.
 *
 * Device-local, like `started` and `paused`: a folder belongs to one machine, so it has no business
 * being mirrored to another. The cloud backup allowlists four fields, so it stays out for free.
 */
/**
 * Where a torrent's bytes live.
 *
 * `browser` is OPFS and `folder` is the directory the user granted for finished downloads. Those two
 * are interchangeable in one direction or the other and `move-files.ts` carries a torrent between
 * them.
 *
 * `source` is neither, and is not a destination anything can be moved to or from. It means the bytes
 * are a file or folder the person picked in order to CREATE a torrent from it: Ripple did not write
 * them, does not own them, and has no business copying or deleting them.
 *
 * Adding it to this union compiles on its own, which is worth knowing rather than assuming: every
 * existing reader tests for `'folder'` and has an else, so a third value silently takes the else and
 * a source-backed torrent reads as "in browser storage". The rules that keep it still are therefore
 * written out one at a time in `save-location.ts` and tested there, and the type is a name for the
 * idea rather than a guarantee about the callers.
 */
export type SaveLocation = 'browser' | 'folder' | 'source'

/**
 * The save root every torrent used before per-torrent directories.
 *
 * Deleting one torrent's files there can delete another's: libtorrent names files by their path
 * inside the save path, and a single-file torrent gets no directory of its own, so two releases
 * carrying the same filename are the same OPFS file. Nothing rooted here is ever auto-evicted.
 */
export const SHARED_ROOT = '/dl'

export const savePathFor = (infoHash: string | null) => (infoHash ? SHARED_ROOT + '/' + infoHash : SHARED_ROOT)

/**
 * Where a new cache torrent is kept, as chunk files (`chunked-storage.ts`). Entries written before
 * it stay at `/dl/<infoHash>`, one file per torrent file.
 */
export const CACHE_ROOT = '/cache'

export const cacheSavePathFor = (infoHash: string) => CACHE_ROOT + '/' + infoHash

export const isCacheSavePath = (savePath: string | undefined): boolean => !!savePath?.startsWith(CACHE_ROOT + '/')

/** Only a torrent that owns its whole directory can have that directory deleted out from under it. */
export const ownsItsDirectory = (savePath: string | undefined, infoHash: string | undefined) =>
  !!infoHash && (savePath === savePathFor(infoHash) || savePath === cacheSavePathFor(infoHash))

/**
 * Combine an existing entry with an add of the same torrent.
 *
 * Field by field, never a spread of either side whole, because the two halves disagree about which
 * direction history flows:
 *
 * - `started` and `paused` come from the INCOMING entry alone. An add is what clears the tombstone
 *   an eviction leaves behind, and carrying a stale `started: false` forward leaves a torrent live
 *   and downloading now but skipped by the next reload's restore. That is a full copy of a video on
 *   disk attached to nothing, and before the orphan sweep existed nothing could ever reclaim it.
 * - `savePath` comes from the OLD entry. Bytes already written stay where they are, so a re-add
 *   must never move a torrent to a fresh directory and strand the old one.
 * - `ephemeral` is an AND, so a deliberate add clears it for good and two player adds cannot put a
 *   torrent the user has on this device back into the reclaimable cache.
 * - `addedAt` keeps the earliest and `lastUsedAt` the latest, which is what each one means.
 * - the speed ceilings come from the OLD entry unless the add carries its own. Unlike a save
 *   location, a cap does not describe the copy on disk, it describes how hard the user is willing to
 *   let this torrent work their connection, and re-adding a torrent is no reason to quietly uncap
 *   it. An add that names a limit still wins, so the add dialog stays authoritative.
 */
/**
 * Whether an add of `adding` onto `was` leaves the torrent in the reclaimable cache.
 *
 * The AND from `mergeEntry`, pulled out and named so the ENGINE can apply the identical rule at the
 * same moment the list does. It could not before, and the two drifted apart: the add path decided
 * from the incoming flag alone, so opening a torrent the user already OWNS through a watch or
 * download link put its handle in `ephemeralHandles` while the list correctly kept
 * `ephemeral: false`. Nothing reconciled them, and `applyViewing` reads the engine's set, so it
 * idle-parked a torrent out of the user's own library as soon as the player closed. It stopped
 * seeding, the row went on looking finished and healthy, and no message anywhere said why.
 *
 * An entry that is not on this device has no copy here to keep: as the person's own, a link to one episode of it
 * would download the whole torrent for good.
 */
export const staysEphemeral = (was: Persisted | null | undefined, adding: boolean): boolean =>
  adding && (!was || was.ephemeral === true || was.started === false)

/**
 * The choice of files an add or a Download of `was` goes on with. A temporary torrent's is what its page asked for
 * (one episode of a pack), so it ends once the person takes the torrent themselves; their own stays.
 */
export const keptChoice = (was: Persisted | null | undefined, ephemeral: boolean): number[] | undefined =>
  was?.ephemeral === true && !ephemeral ? undefined : was?.wantedFiles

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
      // An add carries no metadata: it is written before the swarm has said anything. Letting the
      // spread through would erase what a previous session, or another device, already learned, and
      // the erased version is what the next cloud write uploads.
      name: next.name ?? was.name,
      size: next.size ?? was.size,
      files: next.files ?? was.files,
      format: next.format ?? was.format,
      pieceLength: next.pieceLength ?? was.pieceLength,
      downloadLimit: next.downloadLimit ?? was.downloadLimit,
      uploadLimit: next.uploadLimit ?? was.uploadLimit,
      switches: next.switches ?? was.switches,
      // Same reason as the metadata above, and the same trap: an add carries no run time, so letting
      // the spread through would reset a torrent's accumulated hours every time it was re-added.
      activeSeconds: next.activeSeconds ?? was.activeSeconds,
      seedingSeconds: next.seedingSeconds ?? was.seedingSeconds,
      // and the byte counters with them, for exactly the same reason: an add carries none, so the
      // spread would put `undefined` over a torrent's whole upload history every time it was re-added
      downloaded: next.downloaded ?? was.downloaded,
      uploaded: next.uploaded ?? was.uploaded,
      wasted: next.wasted ?? was.wasted,
      /*
       * And the three DECISIONS, which is the same trap wearing different clothes.
       *
       * An add carries no file selection, no first-and-last flag and no save location, because none
       * of them is knowable before the metadata is. So a re-add of a torrent that is in the library
       * but not in the session, which is what opening a link for a synced or evicted torrent does,
       * spread `undefined` over all three: the torrent went back to wanting every file, in the
       * default place, with nothing on screen to say so. The engine kept the selection for that one
       * session, since `add-magnet` seeds `planByHandle` from the entry BEFORE this runs, so the
       * loss only appeared on the next load, one step further from the thing that caused it.
       *
       * An explicit value still wins, which is what makes a deliberate change land: `set-plan`
       * writes through `patchList` and states all of them.
       */
      saveTo: next.saveTo ?? was.saveTo,
      wantedFiles: next.wantedFiles ?? keptChoice(was, next.ephemeral === true),
      firstLast: next.firstLast ?? was.firstLast,
      /*
       * And `created`, which is the same trap once more and the one with teeth.
       *
       * It is written by exactly one add, the copy path's, and carried by no other. So every
       * ORDINARY re-add of that torrent spread `undefined` over it: a relocate, opening its own share
       * link, a restore that re-adds from the list. The flag is what keeps the auto-save mirror off
       * a torrent whose bytes are already the person's own files, so losing it means the whole pick
       * is written to their save folder as a third copy, minutes later, with nothing on screen
       * connecting the two.
       */
      created: next.created ?? was.created,
      // Monotonic: once a torrent is known to be private, a later add or merge never clears it.
      ...(priv ? { private: true } : {}),
    }
    : (priv ? { ...rest, private: true } : rest)
}

/**
 * How many file entries travel with a torrent in the library list.
 *
 * The list is mirrored to the cloud as one json document, so an unbounded per-torrent array makes
 * the whole backup hostage to the largest torrent in it. A hundred is comfortably more than a
 * season pack and small enough that fifty of them stay well inside a sensible blob.
 */
export const SYNCED_FILE_CAP = 100

/**
 * The metadata fields of an incoming entry, and nothing else.
 *
 * This is json that has been round-tripped through cloud storage, so it is shaped by whatever wrote
 * it last, which may be a newer or older ripple. Each field is checked rather than trusted: a `size`
 * that is a string would render as `NaN B`, and a `files` array with no bound would let one entry
 * decide how much memory the list costs. The same cap is applied on the way in as on the way out,
 * because the writer's promise is not a property of the reader's input.
 */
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

/**
 * Where the library list lives in this browser.
 *
 * Shared rather than private to the worker because the PAGE reads it too, at mount, to find out
 * which thumbnails it can show before the engine exists. That read costs a fraction of a
 * millisecond and the engine takes seconds, so binding the two together made every reload look like
 * the pictures had been lost.
 */
export const LIST_KEY = 'ripple:torrents'

/**
 * A torrent someone removed from the library, kept so the removal reaches every copy of the list.
 *
 * The cloud backup is merged rather than overwritten, and an entry only the cloud has is kept, which
 * is exactly what a removed entry looks like. With nothing recording the removal, the next write put
 * the entry back and the next load restored it as a row with no files. An entry survives a removal
 * only when it was added after it, so adding a torrent again needs no removal deleted.
 */
export type Removal = { infoHash: string, removedAt: number }

/** Where this browser keeps the removals it made or learned. */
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
 * An import with every removal applied to both sides of it.
 *
 * A removed incoming entry is skipped. A local entry is dropped only when this browser is not running
 * it (`started === false`), so a removal on one device never stops a download on another. A local
 * row also stays when an incoming copy was added after the removal, since the torrent is back.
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

/**
 * Where a torrent's resume blob lives, shared because two realms read it.
 *
 * The worker writes it, and the page reads it to rebuild a .torrent: `lt_torrent_save_resume_data`
 * asks libtorrent with `save_info_dict`, so the blob carries the whole info dictionary, which is the
 * only copy of the metadata that exists anywhere outside the engine's own memory. Two spellings of
 * this prefix would mean the page looking somewhere the worker never writes, and finding nothing
 * looks exactly like a torrent with no metadata yet.
 */
export const resumeKey = (infoHash: string) => 'ripple:resume:' + infoHash

/**
 * Where a torrent's `.torrent` lives: the file it was added from, byte for byte, else one the worker
 * rebuilt from its resume data once a magnet add's metadata landed, or the account's copy. The engine
 * adds from it on a restore, a move and a Download; the page reads it for the magnet a torrent is
 * copied and shared as, for Save .torrent, and to sync it.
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
