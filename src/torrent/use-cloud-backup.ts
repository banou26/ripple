import type { Persisted, TorrentClient } from './client'
import type { Removal } from './library'

import { useEffect, useState } from 'react'
import { get } from 'idb-keyval'

import { account } from '@fkn/lib'
import * as cloudFs from '@fkn/lib/cloud/fs'

import { getTorrentClient } from './client'
import { isUnreadable } from './cloud-errors'
import { DEMO_MAGNET, DEMO_SEEDED_KEY, SYNC_ACCOUNT_ID_KEY, SYNC_ACCOUNT_KEY } from './constants'
import { elect } from './engine-election'
import { hasWebLocks } from './engine-protocol'
import { accountTag, subscribeGroups, takeGroups, type TorrentGroup } from './groups'
import {
  GROUP_APPEARANCE_PATH, type GroupAppearance, currentGroupAppearances, groupImageKey,
  subscribeGroupAppearance, takeGroupAppearance,
} from './group-appearance'
import { EMPTY_LIST_ORDER, LIST_ORDER_PATH, subscribeListOrder, takeListOrder } from './list-order'
import { LIST_KEY, REMOVED_KEY, mergeRemovals, survivesRemovals } from './library'
import { magnetInfoHash } from './magnet'
import { forgetSyncedThumbnails, resetThumbnailSync, syncThumbnails } from './thumbnail-sync'
import { followAccount, forgetSyncedTorrentFiles, syncTorrentFiles, syncedWithAccount } from './torrent-file-sync'
import { mergeTotals } from './uptime'

export const BACKUP_PATH = 'ripple/torrents.json'
/**
 * The removals, in a file of their own rather than inside the list, because a ripple from before
 * them rewrites the list: through a projection that drops any field it does not know, and over an
 * object it does not recognise as if there were no backup at all, taking every other device's
 * entries with it.
 */
export const REMOVALS_PATH = 'ripple/removed.json'
/**
 * The groups, in a file of their own for the same reason. One file for all of them, under a fixed name, so the
 * storage shows neither their names nor how many there are.
 */
export const GROUPS_PATH = 'ripple/groups.json'
const WRITE_DEBOUNCE = 3_000
// how long after a pass coming back to the page starts another
const LOOK_AGAIN = 60_000
// Restores retry forever on this (the last delay repeats); never add a give-up. Giving up used to leave writes disarmed for the life of the page, so a library
// edited after a passing broker glitch never reached the cloud again and nothing re-armed it
const RESTORE_BACKOFF = [5_000, 10_000, 20_000, 40_000, 60_000]
const BROKER_TIMEOUT = 10_000

export type SyncStatus = 'off' | 'syncing' | 'synced' | 'error'

/**
 * Which of the several ways this can go is the one that went, because from outside they are
 * identical and none of them says what to do about it.
 *
 * Every terminal state here used to render as one of two things: the words "Sync failed", or
 * nothing at all. Six distinct causes shared the first and two shared the second, so a report of
 * "my library says sync failed" narrowed it down to six code paths and a report of silence
 * narrowed it down to nothing whatsoever, since silence is also what a user who never signed in
 * correctly sees.
 */
export type SyncReason =
  /** No account, so there is nowhere to sync to and nothing is wrong. */
  | 'signed-out'
  /** Signed in, but no storage grant came back. Transient far more often than not: see `restore`. */
  | 'no-storage-grant'
  /** The broker did not answer at all within the bound. */
  | 'broker-timeout'
  /** Signed in, and the account did not name itself, so a merge could hand one library to another. */
  | 'account-unknown'
  /** The storage scope is locked and the unlock did not take. */
  | 'locked'
  /** The backup exists and could not be read, which is never a reason to overwrite it. */
  | 'read-failed'
  /**
   * The broker did not answer the read inside the bound. Separated from `read-failed` because the
   * two want opposite responses: a real read error is about storage, while this is usually the
   * broker being starved by whatever else the tab is doing, and the retry underneath will clear it.
   */
  | 'read-timeout'
  /** The account changed and the new one's backup could not be read, so the local list is held. */
  | 'switch-unverified'
  /** The library was read, and writing it back did not land. */
  | 'write-failed'

export interface SyncState {
  status: SyncStatus
  /** Null while syncing or synced, since neither needs explaining. */
  reason: SyncReason | null
}

/**
 * What a storage-availability answer means for a session that may or may not have an account.
 *
 * `cloud.fs.available()` reads like a static capability check and is not one: it resolves a connect
 * token through the broker and the SharedWorker behind it, and that pull has its own timeout, so a
 * signed-in account with a momentarily unreachable broker answers exactly the same `false` as a
 * user who is not signed in at all.
 *
 * Treating the two alike is what made this terminal. `false` parked the hook on 'off', which
 * schedules no retry and renders nothing, so a transient token pull at page load turned into a
 * library that was silently never backed up for the rest of the session. Nothing re-armed it:
 * `account.onChange` only fires on a change, and the account had not changed.
 *
 * Observed on the live site on 2026-08-16, signed in, Premium, with `account.info()` answering
 * normally and the sync stat absent from the page entirely.
 */
export { isAbsent }

export const classifyAvailability = (
  available: boolean | null,
  signedIn: boolean,
): { connected: boolean, status: SyncStatus, reason: SyncReason | null, retry: boolean } => {
  if (available === null) return { connected: false, status: 'error', reason: 'broker-timeout', retry: true }
  if (available) return { connected: true, status: 'syncing', reason: null, retry: false }
  // The asymmetry is deliberate. Parking is right for a signed-out user and `account.onChange`
  // covers them signing in, so retrying would only add noise. For a signed-in one there is no
  // second event coming, and the retry is a token lookup that costs no network when there is
  // nothing to look up.
  if (signedIn) return { connected: false, status: 'error', reason: 'no-storage-grant', retry: true }
  return { connected: false, status: 'off', reason: 'signed-out', retry: false }
}

// Resolves once the first cloud restore has settled; useTorrents waits on this before deciding to offer the sample
let settle: () => void
export const cloudRestoreSettled = new Promise<void>((resolve) => { settle = resolve })

// The broker reports each with a reserved marker. Only the MESSAGE crosses the osra boundary: it
// boxes an Error as name/message/stack/cause and strips every custom prop, `code` included. The code
// read below is minted in THIS realm by @fkn/lib's storage layer, which matches the broker's message
// and rethrows a typed error (see its storage.ts). So a code is still one thing to test rather than
// two sentences to parse, but it is a local translation, not something that arrived over the wire.
const isLocked = (err: unknown): boolean => (err as { code?: string })?.code === 'FKN_E2E_LOCKED'
/**
 * "There is no backup to read", however the storage layer says it.
 *
 * The CODE is the real answer. @fkn/lib 0.9.17 types absence as `FKN_STORAGE_NOT_FOUND`, which is
 * one thing to test rather than two sentences to parse, and it was added because parsing them is
 * exactly what went wrong here: absence arrives either as `Not found` (the api refusing to presign
 * a path with no committed row) or as `storage: read failed (404)` (the presign succeeding and the
 * object fetch coming back empty). Only the first was matched, so the second read as a transient
 * failure, retried on the backoff forever, and this device's library went un-backed-up for a day
 * reporting nothing but "Sync failed". Measured live on 2026-08-16.
 *
 * The message fallback stays because the code arrives from the fkn.app realm, which is a separate
 * deploy: this page can be running against a data plane older than the lib that types it. Dropping
 * the fallback the day the lib ships would reintroduce the same bug for exactly as long as the
 * other side lagged.
 *
 * Either way the answer must be DEFINITIVE. The rule this file is built on is that anything merely
 * inconclusive never overwrites a backup that may still be good, and an object the store says is
 * not there is not inconclusive.
 */
const isAbsent = (err: unknown, message: string): boolean =>
  (err as { code?: string } | null)?.code === 'FKN_STORAGE_NOT_FOUND'
  || /not found/i.test(message)
  || /\(404\)/.test(message)

const bounded = <T>(work: Promise<T>, fallback: T, ms = BROKER_TIMEOUT): Promise<T> =>
  Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('broker timed out')), ms)),
  ]).catch((err) => {
    if ((err as Error)?.message === 'broker timed out') return fallback
    throw err
  })

// read from the store: a page whose engine is still starting has not been handed its list yet
const listIsThisAccounts = async (): Promise<boolean> =>
  syncedWithAccount((await get<Persisted[]>(LIST_KEY) ?? []).map((e) => e.infoHash))

/** Resolves at the engine's next empty list, its answer to a clear. The last list, given to a new listener, is not `synced`. */
const emptied = (client: TorrentClient): Promise<true> => new Promise((resolve) => {
  const off = client.onList((list, synced) => { if (synced && !list.length) { off(); resolve(true) } })
})

const signedIn = () => bounded(account.info(), null, 4_000).catch(() => null)

/**
 * The cloud's removals, `[]` when there are none yet, and null when they could not be read, which
 * is then no reason to overwrite them. A file that reads and does not parse is treated as empty,
 * since rewriting it with what this device knows is the only repair there is.
 */
const readRemovals = async (): Promise<Removal[] | null> => {
  let text: string | null
  try {
    text = await bounded<string | null>(cloudFs.promises.readFile(REMOVALS_PATH, 'utf8').then(String), null)
  } catch (err) {
    return isAbsent(err, (err as { message?: string })?.message ?? String(err)) ? [] : null
  }
  if (text === null) return null
  try { return mergeRemovals(JSON.parse(text)) } catch { return [] }
}

const DEMO_INFO_HASH = magnetInfoHash(DEMO_MAGNET)

/**
 * Sync only the device-portable identity, never device-local state: `started`, `paused`, and the
 * cache tier (`ephemeral`, `lastUsedAt`), which describe what THIS browser is holding.
 *
 * The metadata belongs on the portable side. It says what the torrent IS rather than what this
 * machine has done with it, and without it a second device signed into the same account can only
 * render eight characters of infohash and a size of zero, because all it has is the magnet.
 * `savePath` stays for historical reasons; it is a path, not a machine. The byte counters describe
 * what has HAPPENED to the torrent, and are merged by maximum on the way in and on the way out; see
 * `mergeTotals` in uptime.ts.
 */
const portableOf = (e: Persisted) => ({
  infoHash: e.infoHash, magnet: e.magnet, savePath: e.savePath, addedAt: e.addedAt,
  name: e.name, size: e.size, files: e.files,
  activeSeconds: e.activeSeconds, seedingSeconds: e.seedingSeconds,
  downloaded: e.downloaded, uploaded: e.uploaded, wasted: e.wasted,
  ...(e.private === true ? { private: true } : {}),
})

/**
 * The list a write publishes: this device's entries and the cloud's, less every removed one.
 *
 * An entry only the cloud has stays, because this device may not have restored it yet, and dropping
 * it would delete another machine's torrent as a side effect of a stats write. That same rule put
 * back every entry removed here, so the removals are what tell the two apart.
 *
 * An entry both sides hold is published with the LATER add, because a removal is compared with the
 * latest add: a torrent removed and then added again elsewhere is back, and this device's older copy
 * must not publish it as still removed.
 *
 * The first-run sample stays out until someone claims it. It is temporary, so it is no device's
 * library, and publishing it is how it became a row with no files on every other one.
 */
export const backupOf = (local: Persisted[], cloud: Persisted[] | null, removals: readonly Removal[]) => {
  const mine = local.filter((e) => !(e.ephemeral === true && e.infoHash === DEMO_INFO_HASH))
  const theirs = new Map((cloud ?? []).map((e) => [e.infoHash, e]))
  // in the account's order and with its path, or two devices left open would rewrite it in turns, each in its own way
  return [...new Map([...theirs, ...mine.map((e) => [e.infoHash, e] as const)])].map(([infoHash, e]) => {
    const other = theirs.get(infoHash) ?? e
    // projected rather than taken whole, so a foreign entry cannot smuggle a device-local field back in
    return {
      ...portableOf(e), savePath: other.savePath, ...mergeTotals(e, other), addedAt: Math.max(e.addedAt ?? 0, other.addedAt ?? 0),
      ...(e.private === true || other.private === true ? { private: true } : {}),
    }
  }).filter(survivesRemovals(removals))
}

/**
 * The cloud's current list, or null when it cannot be read.
 *
 * Deliberately much simpler than `restore` below, which has to tell an absent backup from an
 * unreadable one from a starved broker because it DECIDES something on the answer. This one only
 * feeds the merge, where every one of those cases has the same correct response: publish this
 * device's own view, which still moves every number forwards.
 */
const readBackupStatus = async (): Promise<{ existing: Persisted[] | null, readOk: boolean, text?: string }> => {
  try {
    const text = await bounded<string | null>(cloudFs.promises.readFile(BACKUP_PATH, 'utf8').then(String), null)
    if (text === null) return { existing: null, readOk: false }
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed)
      ? { existing: parsed as Persisted[], readOk: true, text }
      : { existing: null, readOk: false }
  } catch (err) {
    const message = (err as { message?: string })?.message ?? String(err)
    return { existing: null, readOk: isAbsent(err, message) }
  }
}

/**
 * Writes this device's library to the account: the removals, then the list.
 *
 * READ, MERGE, THEN WRITE. The blind overwrite this replaces is what made syncing a counter
 * impossible.
 *
 * Without the read a long-lived tab holds another device's totals as of its last pass, and erases
 * everything that device has counted since every time it writes. There is no compare-and-swap in the
 * storage layer, so this is still a race, but a maximum is self-healing where a blind write is not:
 * the window is one round trip, and anything lost to it is republished in full by the next write,
 * because each device always holds its own true totals locally.
 *
 * A failure to read is not a failure to write. The catch falls back to publishing this device's
 * own view, which is the old behaviour and still moves every number forwards, while reporting
 * `readOk: false` so order pruning waits until a clean cloud read succeeds.
 */
const syncLibrary = async (local: Persisted[]): Promise<{ list: Persisted[], removals: Removal[], readOk: boolean }> => {
  // one read at a time, since each read of a locked scope raises the unlock card
  const { existing, readOk, text } = await readBackupStatus()
  const published = await readRemovals()
  const removals = mergeRemovals(await get<Removal[]>(REMOVED_KEY).catch(() => undefined), published)
  const list = backupOf(local, existing, removals)
  // the removals first: a list written without an entry, and no removal saying why, is undone by
  // the next write of any device still holding it
  const known = new Map(published?.map((r) => [r.infoHash, r.removedAt]))
  const fresh = published === null ? [] : removals.filter((r) => known.get(r.infoHash) !== r.removedAt)
  if (fresh.length) {
    await cloudFs.promises.writeFile(REMOVALS_PATH, JSON.stringify(removals), { contentType: 'application/json' })
    // tied to the removal's first publish, since no later write sees it as new
    const kept = new Set(list.map((e) => e.infoHash))
    const gone = fresh.map((r) => r.infoHash).filter((h) => !kept.has(h))
    void forgetSyncedThumbnails(gone).catch(() => {})
    void forgetSyncedTorrentFiles(gone).catch(() => {})
  }
  const next = JSON.stringify(list)
  if (next !== text) await cloudFs.promises.writeFile(BACKUP_PATH, next, { contentType: 'application/json' })
  return { list, removals, readOk }
}

export const publishLibrary = async (local: Persisted[]) => (await syncLibrary(local)).list

const readAccountJson = async (path: string, emptyFallback: string): Promise<string | null> => {
  try {
    return await bounded<string | null>(cloudFs.promises.readFile(path, 'utf8').then(String), null)
  } catch (err) {
    return isAbsent(err, (err as { message?: string })?.message ?? String(err)) ? emptyFallback : null
  }
}

const parsedJson = <T>(text: string, fallback: T): unknown => { try { return JSON.parse(text) } catch { return fallback } }

const syncSynced = async <T>(
  path: string,
  emptyFallback: string,
  fallbackValue: T,
  account: string | null,
  fresh: boolean,
  live: () => boolean,
  take: (tag: string | null, incoming: unknown, fresh: boolean) => Promise<T>,
): Promise<{ result: T, readOk: boolean } | null> => {
  const text = await readAccountJson(path, emptyFallback)
  const tag = await accountTag(account)
  if (!live()) return null
  const result = await take(tag, text === null ? fallbackValue : parsedJson(text, fallbackValue), fresh)
  const merged = JSON.stringify(result)
  if (text !== null && merged !== text) {
    await cloudFs.promises.writeFile(path, merged, { contentType: 'application/json' })
  }
  return { result, readOk: text !== null }
}

const publishSynced = async <T>(
  path: string,
  emptyFallback: string,
  fallbackValue: T,
  account: string | null,
  fresh: boolean,
  live: () => boolean,
  take: (tag: string | null, incoming: unknown, fresh: boolean) => Promise<T>,
): Promise<T | null> => (await syncSynced(path, emptyFallback, fallbackValue, account, fresh, live, take))?.result ?? null

const activeGroupImageKeys = (items: readonly GroupAppearance[]): string[] =>
  items.flatMap((item) => (item.icon.kind === 'image' ? [groupImageKey(item.id, item.icon.hash)] : []))

/**
 * Merges the account's groups into this browser's copy, returns them when the cloud read succeeded (or
 * null if unreadable/stale), and writes back when this browser knew something it did not.
 */
export const publishGroups = async (
  account: string | null,
  fresh = false,
  live = () => true,
): Promise<TorrentGroup[] | null> => {
  const synced = await syncSynced(GROUPS_PATH, '[]', [] as TorrentGroup[], account, fresh, live, takeGroups)
  return synced?.readOk ? synced.result : null
}

export const publishGroupAppearance = async (account: string | null, fresh = false, live = () => true): Promise<GroupAppearance[] | null> =>
  publishSynced(GROUP_APPEARANCE_PATH, '[]', [] as GroupAppearance[], account, fresh, live, takeGroupAppearance)

export const publishListOrder = async (
  account: string | null,
  fresh = false,
  live = () => true,
  prune?: { hashes: ReadonlySet<string>, groupIds: ReadonlySet<string> },
) => {
  await publishSynced(
    LIST_ORDER_PATH,
    JSON.stringify(EMPTY_LIST_ORDER),
    EMPTY_LIST_ORDER,
    account,
    fresh,
    live,
    (tag, incoming, isFresh) => takeListOrder(tag, incoming, isFresh, prune),
  )
}

const pruneArg = (groupsList: TorrentGroup[] | null, hashes: ReadonlySet<string> | null) =>
  groupsList && hashes
    ? { hashes, groupIds: new Set(groupsList.filter((g) => g.deletedAt === undefined).map((g) => g.id)) }
    : undefined

export const publishBackupPass = async (
  local: Persisted[],
  forAccount: string | null,
  isLive = () => true,
) => {
  const { list: published, removals, readOk } = await syncLibrary(local)
  const syncedGroups = await publishGroups(forAccount, false, isLive)
  const appearances = await publishGroupAppearance(forAccount, false, isLive)
  const liveHashes = readOk ? new Set(published.map((e) => e.infoHash)) : null
  await publishListOrder(forAccount, false, isLive, pruneArg(syncedGroups, liveHashes))
  return { published, removals, appearances }
}

export const useCloudBackup = (): SyncState => {
  const client = getTorrentClient()
  const [state, setState] = useState<SyncState>({ status: 'off', reason: 'signed-out' })
  // One tab syncs, so there is one writer: the first to show the library, since the engine's tab may show a film
  const [elected, setElected] = useState(false)
  useEffect(() => {
    if (!hasWebLocks()) return
    const election = elect('ripple:library-sync')
    void election.elected.then(() => setElected(true), () => {})
    return election.abandon
  }, [])

  useEffect(() => {
    if (!elected) return
    // every call site names a status and, when it is not a healthy one, why. The log line is what
    // makes the next report of this answerable from a console rather than from six candidate paths.
    const setStatus = (status: SyncStatus, reason: SyncReason | null = null, detail?: string) => {
      setState({ status, reason })
      // The reason names WHICH path; `detail` carries what the layer underneath actually said,
      // because the reason alone leaves a second round of this question to answer. Measured on the
      // live site on 2026-08-16: `read-failed` located the path in one reload and still could not
      // say whether storage had refused the read or simply not answered in time.
      if (reason) console.warn(`[ripple] library sync ${status}: ${reason}${detail ? ` (${detail})` : ''}`)
    }
    let cancelled = false
    let connected = false
    let restored = false
    let pending = false
    let latest: Persisted[] = []
    let timer: number | undefined
    let restoreTimer: number | undefined
    // Only the newest restore pass is allowed to act: a stale one resumes against shared state and finishes the job for the wrong account
    let generation = 0
    // Which account the armed writes belong to: the 3s debounce fires after the pass that armed it, so the write itself has to re-check, not just the restore,
    // or a debounced write lands in the wrong account's backup after a switch
    let writesFor: string | null = null
    let promptedUnlock = false
    let passedAt = 0

    const kept = (key: string): string | null => { try { return localStorage.getItem(key) } catch { return null } }
    const currentAccount = () => kept(SYNC_ACCOUNT_KEY)

    const writeNow = async () => {
      pending = false
      window.clearTimeout(timer)
      // a switch during the list write nulls `writesFor`, and the groups step must not then go to the new account
      const forAccount = writesFor
      const isLive = () => writesFor === forAccount
      passedAt = Date.now()
      const pass = await publishBackupPass(latest, forAccount, isLive)
      // what other devices added and removed since, which a page left open has no other way to learn
      if (isLive()) client.importList(pass.published, pass.removals)
      return pass
    }
    const write = async () => {
      if (cancelled || !connected || !restored) return
      if (writesFor !== currentAccount()) return
      setStatus('syncing')
      try {
        const { published, appearances } = await writeNow()
        if (!cancelled) setStatus('synced')
        /*
         * Pictures and .torrent files ride alongside the list, not inside it.
         *
         * Done here because this is the point at which the cloud is known to be reachable and the
         * list is known to agree on both sides. It is bounded per pass and every failure is
         * swallowed, so it can never turn a good backup into a reported one: a missing thumbnail is
         * a smaller problem than anything worth risking to avoid it. Both follow the list as
         * published, so a torrent removed elsewhere, or the unclaimed demo, uploads none.
         */
        const groupKeys = activeGroupImageKeys(appearances ?? currentGroupAppearances())
        void syncThumbnails([...published.map((e) => e.infoHash), ...groupKeys]).catch(() => {})
        void syncTorrentFiles(published.map((e) => e.infoHash)).catch(() => {})
      }
      catch (err) {
        if (cancelled) return
        // One retry only, so a persistent lock cannot loop the modal unlock card in front of the user every minute
        if (isLocked(err)) {
          let unlocked = false
          try { unlocked = await cloudFs.unlock() } catch {}
          if (cancelled) return
          if (unlocked) {
            try { await writeNow(); if (!cancelled) setStatus('synced'); return } catch {}
            if (cancelled) return
          }
        }
        setStatus('error', 'write-failed')
        // Re-arm, because writeNow cleared `pending` before it threw and this is the only terminal
        // branch with no retry: without it the queued snapshot waits for the next list change or the
        // next mount. @fkn/lib 0.9.22 made this branch newly reachable, by rejecting a call the
        // broker was replaced under instead of leaving it pending forever.
        schedule()
      }
    }
    const schedule = () => { pending = true; window.clearTimeout(timer); timer = window.setTimeout(write, WRITE_DEBOUNCE) }
    const flush = () => {
      if (pending && connected && restored && writesFor === currentAccount()) writeNow().catch(() => {})
    }

    const offList = client.onList((list) => { latest = list; if (connected) schedule() })
    // a group, icon, or custom-order edit, in this tab or another, arms the same write
    const offGroups = subscribeGroups(() => { if (connected) schedule() })
    const offAppearance = subscribeGroupAppearance(() => { if (connected) schedule() })
    const offOrder = subscribeListOrder(() => { if (connected) schedule() })

    const retryLater = (attempt: number) => {
      window.clearTimeout(restoreTimer)
      const delay = RESTORE_BACKOFF[Math.min(attempt, RESTORE_BACKOFF.length - 1)] ?? 60_000
      restoreTimer = window.setTimeout(() => restore(attempt + 1), delay)
    }

    const restore = async (attempt = 0) => {
      const gen = ++generation
      const stale = () => cancelled || gen !== generation
      restored = false
      pending = false
      writesFor = null
      window.clearTimeout(timer)
      window.clearTimeout(restoreTimer)
      let available: boolean | null = null
      try { available = await bounded<boolean | null>(cloudFs.available().then(Boolean), null) } catch {}
      if (stale()) return

      // asked BEFORE the availability is judged, because a `false` means opposite things depending
      // on the answer: no account is the correct resting state, an account is a grant that should
      // be there and is not
      const who = await signedIn()
      const name = who?.name ?? null
      if (stale()) return

      const verdict = classifyAvailability(available, name !== null)
      connected = verdict.connected
      if (!connected) {
        setStatus(verdict.status, verdict.reason)
        if (verdict.retry) retryLater(attempt)
        return
      }

      // A null name is "we do not know who this is", not "nobody": merging the local list into that account's backup would hand one user's library to another
      if (name === null && currentAccount() !== null) { setStatus('error', 'account-unknown'); retryLater(attempt); return }

      setStatus('syncing')
      let text: string | null = null
      let missing = false
      let locked = false
      let timedOut = false
      let failure = ''
      try {
        const read = await bounded<string | null>(cloudFs.promises.readFile(BACKUP_PATH, 'utf8').then(String), null)
        // `bounded` reports its own timeout by resolving to the fallback rather than throwing, so
        // this is the ONLY place the two can still be told apart. Folding it into the catch below
        // as a synthetic error is what made a starved broker indistinguishable from storage
        // refusing the read.
        if (read === null) timedOut = true
        else text = read
      } catch (err) {
        failure = (err as { message?: string })?.message ?? String(err)
        // Anything other than a definitive absence or unreadable bytes is transient and must never seed over a backup that may still be good
        missing = isAbsent(err, failure) || isUnreadable(err)
        locked = isLocked(err)
      }
      if (stale()) return

      if (locked) {
        // The card is modal inside the broker's own frame and the read itself is what raises it, so offer it once per mount and never again; the backoff keeps
        // running underneath, so a scope unlocked by other means still recovers
        if (!promptedUnlock) {
          promptedUnlock = true
          try { await bounded(cloudFs.unlock(), false) } catch {}
          if (stale()) return
        }
        setStatus('error', 'locked')
        retryLater(attempt)
        return
      }

      // The list on this device belongs to whichever account was last synced, so drop it only once this account's backup has actually been read
      const previous = currentAccount()
      const previousId = kept(SYNC_ACCOUNT_ID_KEY)
      // FKN's ID tells for certain. Where it is missing, now or then, there are only the names
      const certain = !!who?.id && !!previousId
      let switched = certain ? who.id !== previousId : !!name && !!previous && previous !== name
      let verified = text !== null || missing
      // before the check below, which would otherwise find the last account's key still held
      resetThumbnailSync()
      // another name is another account or the same one renamed, and a list synced with this account stays
      if (switched && verified && !certain) {
        const same = await bounded<boolean | null>(listIsThisAccounts(), null).catch(() => null)
        if (stale()) return
        verified = same !== null
        switched = !same
      }
      if (switched && !verified) {
        setStatus('error', 'switch-unverified')
        retryLater(attempt)
        return
      }
      if (switched) {
        client.clearList()
        latest = []
        // the name goes down only once the list is gone: a page closed before that must find the switch still to do
        const cleared = await bounded<boolean>(emptied(client), false)
        if (stale()) return
        if (!cleared) { setStatus('error', 'switch-unverified'); retryLater(attempt); return }
      }
      try {
        if (name) localStorage.setItem(SYNC_ACCOUNT_KEY, name)
        if (who?.id) localStorage.setItem(SYNC_ACCOUNT_ID_KEY, who.id)
        else if (switched) localStorage.removeItem(SYNC_ACCOUNT_ID_KEY)
      } catch {}
      writesFor = name
      // this pass's account, read or known empty: the torrent files follow it until the next restore begins
      if (text !== null || missing) followAccount(() => !stale())
      // after the list, like the removals; a failure waits for the next write, which publishes the groups again
      const restoreGroups = async (liveHashes: ReadonlySet<string> | null): Promise<{ ok: boolean, appearances: GroupAppearance[] }> => {
        const isLive = () => !stale()
        let syncedGroups: TorrentGroup[] | null = null
        let appearances: GroupAppearance[] = []
        try { syncedGroups = await publishGroups(name, switched, isLive) } catch {}
        try { appearances = await publishGroupAppearance(name, switched, isLive) ?? [] } catch {}
        try { await publishListOrder(name, switched, isLive, pruneArg(syncedGroups, liveHashes)) } catch {}
        return { ok: !stale(), appearances }
      }

      if (text !== null) {
        let list: unknown
        try { list = JSON.parse(text) } catch {}
        let liveHashes: Set<string> | null = null
        if (Array.isArray(list)) {
          // A restorable backup - even an empty one - means a returning user, so no sample is offered
          try { localStorage.setItem(DEMO_SEEDED_KEY, '1') } catch {}
          // read only once the list has, since a read of a locked scope is what raises the unlock
          // card. A failed read imports no removals: rows removed elsewhere wait for a later mount.
          const removed = await readRemovals() ?? []
          if (stale()) return
          if (list.length || removed.length) client.importList(list, removed)
          const survived = (list as Persisted[]).filter(survivesRemovals(removed)).map((e) => e.infoHash).filter(Boolean)
          liveHashes = new Set([...latest.map((e) => e.infoHash), ...survived])
        }
        const groupSync = await restoreGroups(liveHashes)
        if (!groupSync.ok) return
        restored = true
        setStatus('synced')
        // the case this exists for: a device that just adopted a library it has no files for, and
        // therefore no way to picture any of it
        const torrentHashes = Array.isArray(list) ? list.map((e: Persisted) => e.infoHash).filter(Boolean) : []
        const allThumbKeys = [...torrentHashes, ...activeGroupImageKeys(groupSync.appearances)]
        if (allThumbKeys.length) {
          void syncThumbnails(allThumbKeys).catch(() => {})
        }
        if (latest.length) schedule()
      } else if (missing) {
        const groupSync = await restoreGroups(new Set(latest.map((e) => e.infoHash)))
        if (!groupSync.ok) return
        const groupThumbKeys = activeGroupImageKeys(groupSync.appearances)
        if (groupThumbKeys.length) {
          void syncThumbnails(groupThumbKeys).catch(() => {})
        }
        restored = true
        setStatus('synced')
        if (latest.length) schedule()
      } else {
        setStatus('error', timedOut ? 'read-timeout' : 'read-failed', timedOut ? undefined : failure)
        retryLater(attempt)
      }
    }

    let offAccount: (() => void) | undefined
    account.onChange(() => { if (!cancelled) restore() })
      .then((off) => { if (cancelled) off(); else offAccount = off })
      .catch(() => {})
    restore().finally(() => settle())

    const onOnline = () => { if (!cancelled && !restored) restore() }
    // with nothing running here no list change arms a pass, so a person coming back to the page does
    const onLook = () => {
      if (restored && document.visibilityState === 'visible' && Date.now() - passedAt > LOOK_AGAIN) schedule()
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('pagehide', flush)
    window.addEventListener('focus', onLook)
    document.addEventListener('visibilitychange', onLook)

    return () => {
      flush()
      window.removeEventListener('online', onOnline)
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('focus', onLook)
      document.removeEventListener('visibilitychange', onLook)
      cancelled = true
      window.clearTimeout(timer)
      window.clearTimeout(restoreTimer)
      offList()
      offGroups()
      offAppearance()
      offOrder()
      offAccount?.()
    }
  }, [client, elected])

  return state
}
