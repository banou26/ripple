import { describe, expect, it } from 'vitest'

import { SHARED_ROOT, SYNCED_FILE_CAP, applyRemovals, cacheSavePathFor, isCacheSavePath, mergeEntry, mergeRemovals, ownsItsDirectory, savePathFor, staysEphemeral, survivesRemovals, syncedMetadata } from '../../src/torrent/library'
import { DEMO_MAGNET } from '../../src/torrent/constants'
import { magnetInfoHash } from '../../src/torrent/magnet'
import type { Persisted } from '../../src/torrent/library'

const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10'

const entry = (over: Partial<Persisted> = {}): Persisted => ({
  infoHash: HASH,
  magnet: 'magnet:?xt=urn:btih:' + HASH,
  savePath: savePathFor(HASH),
  addedAt: 1_000,
  started: true,
  paused: false,
  ...over,
})

/** What every add path writes: this torrent is live here, now. */
const anAdd = (over: Partial<Persisted> = {}) =>
  entry({ addedAt: 5_000, lastUsedAt: 5_000, started: true, paused: false, ...over })

describe('savePathFor', () => {
  it('gives a torrent a directory of its own', () => {
    expect(savePathFor(HASH)).toBe('/dl/' + HASH)
    expect(ownsItsDirectory(savePathFor(HASH), HASH)).toBe(true)
  })

  it('falls back to the shared root when there is no infohash to name it with', () => {
    // a .torrent only reveals its hash after the add, so that path cannot be given its own directory
    expect(savePathFor(null)).toBe(SHARED_ROOT)
    expect(ownsItsDirectory(SHARED_ROOT, HASH)).toBe(false)
  })

  it('refuses a directory that belongs to a different torrent', () => {
    expect(ownsItsDirectory('/dl/' + 'b'.repeat(40), HASH)).toBe(false)
    expect(ownsItsDirectory('/cache/' + 'b'.repeat(40), HASH)).toBe(false)
    expect(ownsItsDirectory(undefined, HASH)).toBe(false)
  })

  it('gives a cache torrent its own directory under the cache root, which eviction may take', () => {
    expect(cacheSavePathFor(HASH)).toBe('/cache/' + HASH)
    expect(isCacheSavePath(cacheSavePathFor(HASH))).toBe(true)
    expect(isCacheSavePath(savePathFor(HASH))).toBe(false)
    expect(isCacheSavePath('/cached/' + HASH)).toBe(false)
    expect(ownsItsDirectory(cacheSavePathFor(HASH), HASH)).toBe(true)
  })
})

describe('mergeEntry', () => {
  it('passes a first add through untouched', () => {
    const fresh = anAdd()
    expect(mergeEntry(null, fresh)).toEqual(fresh)
    expect(mergeEntry(undefined, fresh)).toEqual(fresh)
  })

  it('clears the tombstone an eviction left behind', () => {
    // The one that matters most. After an eviction the row says started:false, and re-watching adds
    // the torrent back. Keeping that flag leaves it live and downloading now, but skipped by the
    // next reload's restore: a full copy of a video on disk attached to nothing.
    const evicted = entry({ started: false, paused: false, ephemeral: true, lastUsedAt: 2_000 })
    expect(mergeEntry(evicted, anAdd({ ephemeral: true })).started).toBe(true)
  })

  it('takes started and paused from the add, never from history', () => {
    const stopped = entry({ started: false, paused: true })
    const merged = mergeEntry(stopped, anAdd())
    expect(merged.started).toBe(true)
    expect(merged.paused).toBe(false)
  })

  it('lets a deliberate add claim a torrent out of the cache for good', () => {
    const cached = entry({ ephemeral: true })
    expect(mergeEntry(cached, anAdd({ ephemeral: false })).ephemeral).toBe(false)
  })

  it('does not let the player put a claimed torrent back into the cache', () => {
    // /watch adds with ephemeral on every mount, including for a torrent the user added by hand
    const mine = entry({ ephemeral: false })
    expect(mergeEntry(mine, anAdd({ ephemeral: true })).ephemeral).toBe(false)
  })

  it('takes a torrent that is not on this device as the page\'s own, whoever had it in the list', () => {
    // as the person's own, one episode saved from a link would have the whole pack downloaded for good
    const synced = entry({ started: false, ephemeral: false })
    expect(mergeEntry(synced, anAdd({ ephemeral: true })).ephemeral).toBe(true)
    expect(mergeEntry(synced, anAdd()).ephemeral).toBe(false)
  })

  it('stays cache only while both sides agree', () => {
    const cached = entry({ ephemeral: true })
    expect(mergeEntry(cached, anAdd({ ephemeral: true })).ephemeral).toBe(true)
  })

  it('treats a missing ephemeral flag as a claimed torrent', () => {
    // every entry written before the cache tier existed reads this way, and none of them may be
    // auto-deleted
    expect(mergeEntry(entry({ ephemeral: undefined }), anAdd({ ephemeral: true })).ephemeral).toBe(false)
    expect(mergeEntry(entry({ ephemeral: true }), anAdd({ ephemeral: undefined })).ephemeral).toBe(false)
  })

  it.each([
    { was: 'temporary', by: 'the person', ephemeral: true, page: false, chosen: undefined },
    { was: 'temporary', by: 'a page', ephemeral: true, page: true, chosen: [2] },
    { was: 'their own', by: 'the person', ephemeral: false, page: false, chosen: [2] },
    { was: 'their own', by: 'a page', ephemeral: false, page: true, chosen: [2] },
  ])('goes on with $chosen of a $was torrent\'s chosen files, added by $by', ({ ephemeral, page, chosen }) => {
    expect(mergeEntry(entry({ ephemeral, wantedFiles: [2] }), anAdd({ ephemeral: page })).wantedFiles).toEqual(chosen)
  })

  it('never moves a torrent that already has bytes somewhere', () => {
    // a re-add into a fresh directory would strand everything already written in the old one
    const legacy = entry({ savePath: SHARED_ROOT })
    expect(mergeEntry(legacy, anAdd({ savePath: savePathFor(HASH) })).savePath).toBe(SHARED_ROOT)
  })

  it('adopts a save path when the old entry never had one', () => {
    const merged = mergeEntry(entry({ savePath: '' }), anAdd({ savePath: savePathFor(HASH) }))
    expect(merged.savePath).toBe(savePathFor(HASH))
  })

  it('keeps the earliest addedAt and the latest lastUsedAt', () => {
    const old = entry({ addedAt: 1_000, lastUsedAt: 9_000 })
    const merged = mergeEntry(old, anAdd({ addedAt: 5_000, lastUsedAt: 5_000 }))
    expect(merged.addedAt).toBe(1_000)
    expect(merged.lastUsedAt).toBe(9_000)
  })

  it('falls back to the add time when neither side recorded a use', () => {
    // the cache is ordered by this, and an undefined would sort as the oldest thing on disk
    const merged = mergeEntry(entry({ lastUsedAt: undefined }), anAdd({ lastUsedAt: undefined, addedAt: 5_000 }))
    expect(merged.lastUsedAt).toBe(5_000)
  })

  it('remembers what the torrent occupies when the add does not say', () => {
    // the orphan sweep reads this to tell a release folder from data nothing owns
    expect(mergeEntry(entry({ rootEntry: 'Sintel' }), anAdd()).rootEntry).toBe('Sintel')
    expect(mergeEntry(entry({ rootEntry: 'Sintel' }), anAdd({ rootEntry: 'Renamed' })).rootEntry).toBe('Renamed')
  })

  /**
   * The same rule for the three fields that travel between devices.
   *
   * An add is written before the swarm has said anything, so it never carries metadata. Letting it
   * through would erase what a previous session already learned, and since the erased list is what
   * the next cloud write uploads, the loss follows the account onto every other device: the second
   * device goes back to eight hex characters and a size of zero for a torrent it was showing
   * properly a moment earlier.
   */
  it('keeps the synced metadata through a re-add that carries none', () => {
    const known = entry({ name: 'Sintel', size: 129_300_000, files: [{ name: 'Sintel.mp4', size: 129_200_000 }] })
    const merged = mergeEntry(known, anAdd())
    expect(merged.name).toBe('Sintel')
    expect(merged.size).toBe(129_300_000)
    expect(merged.files).toEqual([{ name: 'Sintel.mp4', size: 129_200_000 }])
  })

  it('takes fresher metadata when the add has it, the way rootEntry does', () => {
    const known = entry({ name: 'old', size: 1, files: [{ name: 'old.mkv', size: 1 }] })
    const merged = mergeEntry(known, anAdd({ name: 'new', size: 2, files: [{ name: 'new.mkv', size: 2 }] }))
    expect(merged.name).toBe('new')
    expect(merged.size).toBe(2)
    expect(merged.files).toEqual([{ name: 'new.mkv', size: 2 }])
  })

  it('leaves them absent when neither side ever knew', () => {
    const merged = mergeEntry(entry(), anAdd())
    expect(merged.name).toBeUndefined()
    expect(merged.size).toBeUndefined()
    expect(merged.files).toBeUndefined()
  })

  /** a zero-byte torrent is a real thing, and `??` is what keeps it from reading as unknown */
  it('keeps a size of zero rather than treating it as nothing known', () => {
    expect(mergeEntry(entry({ size: 0 }), anAdd()).size).toBe(0)
  })
})

/**
 * The metadata that travels between devices.
 *
 * A second device signed into the same account restores the library from one json blob and has the
 * magnet and nothing else, so these three fields are the only thing standing between a real row and
 * eight characters of infohash with a size of zero. That blob has been round-tripped through cloud
 * storage and written by whatever version of ripple touched it last, so nothing in it is trusted.
 */
describe('the metadata carried between devices', () => {
  it('takes a well formed entry whole', () => {
    expect(syncedMetadata({ name: 'Sintel', size: 129_300_000, files: [{ name: 'Sintel.mp4', size: 129_200_000 }] }))
      .toEqual({ name: 'Sintel', size: 129_300_000, files: [{ name: 'Sintel.mp4', size: 129_200_000 }] })
  })

  it('leaves every field undefined when the entry carries none', () => {
    expect(syncedMetadata({ infoHash: 'a', magnet: 'm' })).toEqual({ name: undefined, size: undefined, files: undefined })
  })

  /** a string size would render as `NaN B`, which looks like a bug in the size formatter */
  it('refuses a size that is not a usable number', () => {
    for (const size of ['129300000', NaN, Infinity, -1, null, {}] as unknown[]) {
      expect(syncedMetadata({ size: size as number }).size, String(size)).toBeUndefined()
    }
  })

  it('refuses an empty or non-string name rather than rendering nothing', () => {
    for (const name of ['', 0, null, {}, []] as unknown[]) {
      expect(syncedMetadata({ name: name as string }).name, JSON.stringify(name)).toBeUndefined()
    }
  })

  it('drops malformed file entries and keeps the rest', () => {
    const files = [
      { name: 'good.mkv', size: 10 },
      { name: 'no size' },
      { size: 5 },
      null,
      'nope',
      { name: 'bad size', size: 'big' },
      { name: 'bad number', size: 3, index: -1 },
      { name: 'no number', size: 3, index: '2' },
      { name: 'also good.srt', size: 2, index: 7 },
    ] as unknown as { name: string, size: number }[]
    expect(syncedMetadata({ files })).toMatchObject({
      files: [{ name: 'good.mkv', size: 10 }, { name: 'also good.srt', size: 2, index: 7 }],
    })
  })

  /**
   * Capped on the way IN as well as on the way out. The writer's promise is not a property of the
   * reader's input: the blob may have been written by an older ripple, or by a newer one with a
   * larger cap, and one torrent must not decide how much memory the whole list costs.
   */
  it('caps the file list on read, not only on write', () => {
    const files = Array.from({ length: SYNCED_FILE_CAP + 250 }, (_, i) => ({ name: `f${i}`, size: 1 }))
    expect(syncedMetadata({ files }).files).toHaveLength(SYNCED_FILE_CAP)
  })

  it('refuses a files value that is not an array', () => {
    for (const files of ['[]', 3, {}, null] as unknown[]) {
      expect(syncedMetadata({ files: files as { name: string, size: number }[] }).files, String(files)).toBeUndefined()
    }
  })
})

/**
 * The rule the ENGINE has to apply, and the reason it is a named export rather than an expression
 * inside mergeEntry.
 *
 * The list side above was already correct, and tested, and it did not help: the engine's add path
 * decided from the incoming flag alone, so opening a torrent the user owns through a watch link put
 * its handle in `ephemeralHandles` while the list kept `ephemeral: false`. `applyViewing` reads the
 * engine's set, so it idle-parked a torrent out of the user's own library the moment the player
 * closed. It stopped seeding and the row went on saying it was finished and fine.
 *
 * So the property worth pinning is not the rule on its own, it is that ONE rule serves both.
 */
describe('staysEphemeral', () => {
  it('agrees with mergeEntry on every combination, which is the whole point of it existing', () => {
    for (const was of [undefined, null, entry({ ephemeral: true }), entry({ ephemeral: false }), entry({ ephemeral: undefined })]) {
      for (const adding of [true, false]) {
        const merged = mergeEntry(was, anAdd({ ephemeral: adding })).ephemeral === true
        expect(staysEphemeral(was, adding), `was=${JSON.stringify(was?.ephemeral)} adding=${adding}`).toBe(merged)
      }
    }
  })

  /** the bug, stated directly: a watch link on a torrent you own must not make it cache */
  it('keeps a torrent the user owns out of the cache when a page opens it', () => {
    expect(staysEphemeral(entry({ ephemeral: false }), true)).toBe(false)
    expect(staysEphemeral(entry({ ephemeral: undefined }), true)).toBe(false)
  })

  it('leaves a torrent nothing knows about as whatever the add says', () => {
    expect(staysEphemeral(undefined, true)).toBe(true)
    expect(staysEphemeral(undefined, false)).toBe(false)
  })

  it('keeps cache as cache while both sides agree', () => {
    expect(staysEphemeral(entry({ ephemeral: true }), true)).toBe(true)
    expect(staysEphemeral(entry({ ephemeral: true }), false)).toBe(false)
  })
})

/**
 * Run time survives a re-add.
 *
 * `mergeEntry` spreads the incoming entry, and an add carries no run time at all, so without a rule
 * here every re-add would silently reset a torrent's accumulated hours to nothing. Exactly the trap
 * the metadata fields above are guarded against, on a field added later.
 */
describe('accumulated run time', () => {
  const stored = (over: Partial<Persisted> = {}): Persisted =>
    ({ infoHash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', savePath: '/dl/abc', addedAt: 1, ...over })

  it('keeps what was stored when an add carries none', () => {
    const merged = mergeEntry(stored({ activeSeconds: 900, seedingSeconds: 300 }), stored())
    expect(merged.activeSeconds).toBe(900)
    expect(merged.seedingSeconds).toBe(300)
  })

  it('takes the incoming value when there is one, which is how it is ever written', () => {
    const merged = mergeEntry(stored({ activeSeconds: 900 }), stored({ activeSeconds: 960 }))
    expect(merged.activeSeconds).toBe(960)
  })

  it('is absent for a torrent that has never run', () => {
    expect(mergeEntry(stored(), stored()).activeSeconds).toBeUndefined()
  })

  /*
   * The byte counters take the same guard as the seconds, and the trap is the same one.
   *
   * An add carries no counters at all, so without naming them here the spread puts `undefined` over
   * a torrent's whole upload history every time it is re-added, and the erased version is what the
   * next cloud write publishes. That is a silent loss of the exact thing this feature exists to keep.
   */
  it('keeps the byte counters an add does not carry', () => {
    const merged = mergeEntry(stored({ downloaded: 3_000, uploaded: 9_000, wasted: 12 }), stored())
    expect(merged.downloaded).toBe(3_000)
    expect(merged.uploaded).toBe(9_000)
    expect(merged.wasted).toBe(12)
  })

  it('takes an incoming byte counter, which is how the persist loop writes one', () => {
    const merged = mergeEntry(stored({ uploaded: 9_000 }), stored({ uploaded: 9_500 }))
    expect(merged.uploaded).toBe(9_500)
  })
})

/**
 * The three DECISIONS survive a re-add, which is the same trap as the counters above.
 *
 * An add carries no file selection, no first-and-last flag and no save location, because none of
 * them is knowable before the metadata is. Opening a link for a torrent that is in the library but
 * NOT in the session, which is what a synced or evicted torrent is, re-adds it, and the spread put
 * `undefined` over all three: back to every file, in the default place, with nothing on screen
 * saying so. The engine keeps the selection for that one session, because add-magnet seeds its plan
 * from the entry before this runs, so the loss only showed up on the NEXT load.
 */
describe('a re-add does not undo what was decided', () => {
  const stored = (over: Partial<Persisted> = {}): Persisted =>
    ({ infoHash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', savePath: '/dl/abc', addedAt: 1, ...over })

  it('keeps a file selection and the switches an add does not carry', () => {
    const merged = mergeEntry(stored({ wantedFiles: [2, 5], firstLast: true, saveTo: 'folder', switches: 512 }), stored())
    expect(merged.wantedFiles).toEqual([2, 5])
    expect(merged.firstLast).toBe(true)
    expect(merged.saveTo).toBe('folder')
    expect(merged.switches).toBe(512)
  })

  it('takes an incoming selection, which is how set-plan ever changes one', () => {
    const merged = mergeEntry(stored({ wantedFiles: [2, 5], firstLast: true }), stored({ wantedFiles: [0], firstLast: false }))
    expect(merged.wantedFiles).toEqual([0])
    // false is a decision and not an absence, so it has to win over a stored true
    expect(merged.firstLast).toBe(false)
  })

  it('stays absent for a torrent that has never chosen anything, which means all of it', () => {
    const merged = mergeEntry(stored(), stored())
    expect(merged.wantedFiles).toBeUndefined()
    expect(merged.firstLast).toBeUndefined()
    expect(merged.saveTo).toBeUndefined()
  })
})

/*
 * A torrent marked TEMPORARY has to be one the budget pass can actually reclaim.
 *
 * These two rules are written in different files and only agree by construction: `worker.ts` roots a
 * `.torrent` add at the SHARED_ROOT, because an infohash only appears after the add, while
 * `collectCandidates` refuses any candidate failing `ownsItsDirectory`, which demands exactly
 * `/dl/<infoHash>`. So marking a shared-root add `ephemeral: true` produces a row labelled temporary
 * that nothing can ever take back: the label promises what the pass cannot deliver. That shipped for
 * the demo torrent and is the reason this test exists.
 */
describe('a temporary torrent owns the directory it can be reclaimed from', () => {
  it('refuses the shared root, which is where a .torrent add lands by default, even with no infohash', () => {
    expect(ownsItsDirectory(SHARED_ROOT, 'aabbccddeeff00112233445566778899aabbccdd')).toBe(false)
    expect(ownsItsDirectory(SHARED_ROOT, '')).toBe(false)
    expect(ownsItsDirectory(SHARED_ROOT, undefined)).toBe(false)
  })

  it('accepts the per-torrent directory the demo is now given', () => {
    const infoHash = magnetInfoHash(DEMO_MAGNET)!
    expect(infoHash, 'the demo magnet must carry a readable infohash').toMatch(/^[0-9a-f]{40}$/)
    expect(ownsItsDirectory(savePathFor(infoHash), infoHash)).toBe(true)
  })
})

/**
 * `created` has to survive a re-add, and it did not.
 *
 * The flag is written by exactly ONE add, the copy path's, and carried by no other. Every ordinary
 * re-add of that torrent therefore spread `undefined` over it: a relocate, opening its own share
 * link, a restore that re-adds from the list. `mergeEntry` already carries twelve other fields
 * across for precisely this reason and this one was missed, which is invisible until the auto-save
 * mirror wakes up and writes the person's entire pick into their save folder as a third copy.
 *
 * Found by an audit that went looking for what the mirror's fix RESTS on rather than for the fix.
 */
describe('a created torrent stays created across a re-add', () => {
  const entry = (over: Partial<Persisted> = {}): Persisted =>
    ({ infoHash: 'a'.repeat(40), magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), savePath: '/dl/x', addedAt: 1, ...over })

  it('keeps the flag when the re-add says nothing about it', () => {
    // an add carries no `created`: only the copy path ever states it
    expect(mergeEntry(entry({ created: true }), entry({ addedAt: 2 })).created).toBe(true)
  })

  it('keeps it across the re-add a relocate performs, which also restates saveTo', () => {
    const moved = mergeEntry(entry({ created: true, saveTo: 'browser' }), entry({ saveTo: 'folder', addedAt: 2 }))
    expect(moved.created, 'moving a created torrent does not stop it being one').toBe(true)
    expect(moved.saveTo, 'and the deliberate change still lands').toBe('folder')
  })

  it('leaves an ordinary torrent alone, so the carry-forward cannot invent one', () => {
    expect(mergeEntry(entry(), entry({ addedAt: 2 })).created).toBeUndefined()
    expect(mergeEntry(null, entry()).created).toBeUndefined()
  })
})

/**
 * A removal has to travel, because the backup is merged and a merge only ever adds.
 *
 * Found 2026-09-12 with ripple on two origins sharing one library: Sintel, removed on either, was
 * back as "Files aren't on this device" after every reload, because the next write read it from the
 * cloud and put it back.
 */
describe('removals', () => {
  const OTHER = 'b'.repeat(40)
  /** What an import from another device creates: in the list, not running here. */
  const ghost = (over: Partial<Persisted> = {}) => entry({ started: false, ...over })

  it('keeps the latest removal of each torrent, whichever source it came from', () => {
    const merged = mergeRemovals(
      [{ infoHash: HASH, removedAt: 3_000 }],
      [{ infoHash: HASH, removedAt: 7_000 }, { infoHash: OTHER, removedAt: 2_000 }],
      [{ infoHash: HASH, removedAt: 5_000 }],
    )
    expect(merged).toEqual([{ infoHash: HASH, removedAt: 7_000 }, { infoHash: OTHER, removedAt: 2_000 }])
  })

  it('refuses a malformed removal rather than trusting the cloud', () => {
    const junk = [null, 'x', { infoHash: '', removedAt: 1 }, { infoHash: HASH }, { infoHash: HASH, removedAt: Number.NaN }, { removedAt: 1 }]
    expect(mergeRemovals(junk, undefined, { not: 'an array' })).toEqual([])
  })

  it('lets only an add newer than the latest removal survive it', () => {
    const survives = survivesRemovals([{ infoHash: HASH, removedAt: 5_000 }])
    expect(survives(entry({ addedAt: 4_000 }))).toBe(false)
    expect(survives(entry({ addedAt: 5_000 }))).toBe(false)
    expect(survives(entry({ addedAt: 6_000 }))).toBe(true)
    expect(survives(entry({ infoHash: OTHER }))).toBe(true)
  })

  it('skips an incoming entry that was removed after it was added', () => {
    const { incoming } = applyRemovals([], [ghost({ addedAt: 1_000 })], [{ infoHash: HASH, removedAt: 2_000 }])
    expect(incoming).toEqual([])
  })

  it('takes an incoming entry that was added again after its removal', () => {
    const back = ghost({ addedAt: 3_000 })
    expect(applyRemovals([], [back], [{ infoHash: HASH, removedAt: 2_000 }]).incoming).toEqual([back])
  })

  /** THE REGRESSION'S OTHER HALF: the row another device removed goes here too. */
  it('drops a row with nothing running here once another device removed it', () => {
    const { list } = applyRemovals([ghost({ addedAt: 1_000 })], [], [{ infoHash: HASH, removedAt: 2_000 }])
    expect(list).toEqual([])
  })

  it('never drops a torrent this browser is running, whoever removed it', () => {
    const running = entry({ addedAt: 1_000, started: true })
    const legacy = entry({ addedAt: 1_000, started: undefined })
    const { list } = applyRemovals([running, legacy], [], [{ infoHash: HASH, removedAt: 2_000 }])
    expect(list).toEqual([running, legacy])
  })

  it('keeps the row when another device has added the torrent back since', () => {
    const mine = ghost({ addedAt: 1_000 })
    const { list } = applyRemovals([mine], [ghost({ addedAt: 3_000 })], [{ infoHash: HASH, removedAt: 2_000 }])
    expect(list).toEqual([mine])
  })

  it('preserves private: true monotonically across mergeEntry and strips non-true keys', () => {
    expect(mergeEntry(entry({ private: true }), entry({ private: undefined })).private).toBe(true)
    expect(mergeEntry(entry({ private: undefined }), entry({ private: true })).private).toBe(true)
    expect(mergeEntry(entry({ private: true }), entry({ private: false })).private).toBe(true)
    const mergedUndef = mergeEntry(entry(), entry({ private: undefined }))
    const mergedFalse = mergeEntry(entry(), entry({ private: false }))
    const initialUndef = mergeEntry(null, entry({ private: undefined }))
    const initialFalse = mergeEntry(null, entry({ private: false }))
    expect(Object.hasOwn(mergedUndef, 'private')).toBe(false)
    expect(Object.hasOwn(mergedFalse, 'private')).toBe(false)
    expect(Object.hasOwn(initialUndef, 'private')).toBe(false)
    expect(Object.hasOwn(initialFalse, 'private')).toBe(false)
  })

  it('leaves everything alone when nothing was removed', () => {
    const mine = ghost()
    const theirs = ghost({ infoHash: OTHER, magnet: 'magnet:?xt=urn:btih:' + OTHER })
    expect(applyRemovals([mine], [theirs], [])).toEqual({ list: [mine], incoming: [theirs] })
  })
})
