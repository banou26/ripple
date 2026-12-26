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
import { LIST_KEY, REMOVED_KEY, filledMetadata, mergeRemovals, survivesRemovals } from './library'
import { magnetInfoHash } from './magnet'
import { forgetSyncedThumbnails, resetThumbnailSync, syncThumbnails } from './thumbnail-sync'
import { followAccount, forgetSyncedTorrentFiles, syncTorrentFiles, syncedWithAccount } from './torrent-file-sync'
import { mergeTotals } from './uptime'

export const BACKUP_PATH = 'ripple/torrents.json'
/**
 * Not inside the list: an older ripple rewrites the list without the fields it does not know, and takes an object it
 * does not recognise for no backup at all.
 */
export const REMOVALS_PATH = 'ripple/removed.json'
/** Apart from the list for the same reason. One file for all, so the storage shows neither names nor a count. */
export const GROUPS_PATH = 'ripple/groups.json'
const WRITE_DEBOUNCE = 3_000
// how old the last pass has to be before coming back to the page starts another
const LOOK_AGAIN = 60_000
// The last delay repeats. Never give up: writes stay disarmed until a restore succeeds, and nothing else arms them.
const RESTORE_BACKOFF = [5_000, 10_000, 20_000, 40_000, 60_000]
const BROKER_TIMEOUT = 10_000

export type SyncStatus = 'off' | 'syncing' | 'synced' | 'error'

export type SyncReason =
  /** The resting state, not a failure. */
  | 'signed-out'
  /** Signed in, and `available()` said no, which is mostly transient. */
  | 'no-storage-grant'
  /** `available()` did not answer within the bound. */
  | 'broker-timeout'
  /** Signed in, and the account did not name itself, so a merge could hand one library to another. */
  | 'account-unknown'
  /** The storage scope is locked and the unlock did not take. */
  | 'locked'
  /** The backup exists and could not be read, which is never a reason to overwrite it. */
  | 'read-failed'
  /** The read got no answer within the bound: usually a busy broker, not the storage. */
  | 'read-timeout'
  /** The account may have changed and that could not be settled, so the local list is held. */
  | 'switch-unverified'
  /** The library was read, and writing it back failed. */
  | 'write-failed'

export interface SyncState {
  status: SyncStatus
  reason: SyncReason | null
}

export { isAbsent }

/**
 * `cloud.fs.available()` is no capability check: it resolves a token through the broker, so a signed-in account whose
 * broker is slow answers the same `false` as nobody signed in. Only the first retries, since `account.onChange` covers
 * a later sign-in and never fires for the other.
 */
export const classifyAvailability = (
  available: boolean | null,
  signedIn: boolean,
): { connected: boolean, status: SyncStatus, reason: SyncReason | null, retry: boolean } => {
  if (available === null) return { connected: false, status: 'error', reason: 'broker-timeout', retry: true }
  if (available) return { connected: true, status: 'syncing', reason: null, retry: false }
  if (signedIn) return { connected: false, status: 'error', reason: 'no-storage-grant', retry: true }
  return { connected: false, status: 'off', reason: 'signed-out', retry: false }
}

// useTorrents waits on this before it offers the sample
let settle: () => void
export const cloudRestoreSettled = new Promise<void>((resolve) => { settle = resolve })

// The broker sends only an Error's message across, never a `code`: @fkn/lib sets the code in this realm.
const isLocked = (err: unknown): boolean => (err as { code?: string })?.code === 'FKN_E2E_LOCKED'
/**
 * No backup, said for certain: anything less must not lead to overwriting one. The message is matched too, since an
 * older data plane sends no code, and absence comes as `Not found` or as `storage: read failed (404)`.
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
 * `[]` when there are none, null when they could not be read, which is no reason to overwrite them. A file that does not
 * parse counts as empty, since rewriting it is the only repair.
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

// only what holds on every device: `started`, `paused`, `ephemeral` and `lastUsedAt` say what this browser holds
const portableOf = (e: Persisted) => ({
  infoHash: e.infoHash, magnet: e.magnet, savePath: e.savePath, addedAt: e.addedAt,
  name: e.name, size: e.size, files: e.files,
  activeSeconds: e.activeSeconds, seedingSeconds: e.seedingSeconds,
  downloaded: e.downloaded, uploaded: e.uploaded, wasted: e.wasted,
  ...(e.private === true ? { private: true } : {}),
})

/**
 * The list a write publishes. An entry only the cloud has stays, since this device may not have restored it yet; the
 * removals tell it from one removed here. An entry on both sides takes the later add, which a removal is compared with.
 * The sample stays out until someone claims it, or it would be a row with no files on every other device.
 */
export const backupOf = (local: Persisted[], cloud: Persisted[] | null, removals: readonly Removal[]) => {
  const mine = local.filter((e) => !(e.ephemeral === true && e.infoHash === DEMO_INFO_HASH))
  const theirs = new Map((cloud ?? []).map((e) => [e.infoHash, e]))
  // in the account's order and with its path, or two open devices would rewrite the file in turns
  return [...new Map([...theirs, ...mine.map((e) => [e.infoHash, e] as const)])].map(([infoHash, e]) => {
    const other = theirs.get(infoHash) ?? e
    return {
      ...portableOf(e), ...filledMetadata(e, other), savePath: other.savePath, ...mergeTotals(e, other), addedAt: Math.max(e.addedAt ?? 0, other.addedAt ?? 0),
      ...(e.private === true || other.private === true ? { private: true } : {}),
    }
  }).filter(survivesRemovals(removals))
}

/** `readOk` is true for a backup known to be absent. */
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
 * Read, merge, then write: a blind write would erase what other devices counted since this one last read. The storage
 * has no compare-and-swap, but totals merge by maximum, so what a race loses comes back with that device's next write.
 * An unreadable list still publishes this device's own, with `readOk: false` so that nothing is pruned on it.
 */
const syncLibrary = async (local: Persisted[]): Promise<{ list: Persisted[], removals: Removal[], readOk: boolean }> => {
  // one read at a time, since each read of a locked scope raises the unlock card
  const { existing, readOk, text } = await readBackupStatus()
  const published = await readRemovals()
  const removals = mergeRemovals(await get<Removal[]>(REMOVED_KEY).catch(() => undefined), published)
  const list = backupOf(local, existing, removals)
  // the removals first: a list without an entry, and no removal saying why, is undone by any device still holding it
  const known = new Map(published?.map((r) => [r.infoHash, r.removedAt]))
  const fresh = published === null ? [] : removals.filter((r) => known.get(r.infoHash) !== r.removedAt)
  if (fresh.length) {
    await cloudFs.promises.writeFile(REMOVALS_PATH, JSON.stringify(removals), { contentType: 'application/json' })
    // with the removal's first publish, since no later write sees it as new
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

/** The merged groups, or null when the account's could not be read or `live` said no. */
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
  // one tab syncs, so there is one writer: the first to show the library, since the engine's tab may show a film
  const [elected, setElected] = useState(false)
  useEffect(() => {
    if (!hasWebLocks()) return
    const election = elect('ripple:library-sync')
    void election.elected.then(() => setElected(true), () => {})
    return election.abandon
  }, [])

  useEffect(() => {
    if (!elected) return
    const setStatus = (status: SyncStatus, reason: SyncReason | null = null, detail?: string) => {
      setState({ status, reason })
      if (reason) console.warn(`[ripple] library sync ${status}: ${reason}${detail ? ` (${detail})` : ''}`)
    }
    let cancelled = false
    let connected = false
    let restored = false
    let pending = false
    let latest: Persisted[] = []
    let timer: number | undefined
    let restoreTimer: number | undefined
    // only the newest restore may act: an older one would finish the job for the wrong account
    let generation = 0
    // checked at each write too, since the debounce can outlast an account switch
    let writesFor: string | null = null
    let promptedUnlock = false
    let passedAt = 0

    const kept = (key: string): string | null => { try { return localStorage.getItem(key) } catch { return null } }
    const currentAccount = () => kept(SYNC_ACCOUNT_KEY)

    const writeNow = async () => {
      pending = false
      window.clearTimeout(timer)
      // a switch during the list write nulls `writesFor`, and the groups must not then go to the new account
      const forAccount = writesFor
      const isLive = () => writesFor === forAccount
      passedAt = Date.now()
      const pass = await publishBackupPass(latest, forAccount, isLive)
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
        // Pictures and .torrent files go beside the list, and their failure is no failed backup. By the list as
        // published, so a torrent removed elsewhere, or the unclaimed sample, uploads none.
        const groupKeys = activeGroupImageKeys(appearances ?? currentGroupAppearances())
        void syncThumbnails([...published.map((e) => e.infoHash), ...groupKeys]).catch(() => {})
        void syncTorrentFiles(published.map((e) => e.infoHash)).catch(() => {})
      }
      catch (err) {
        if (cancelled) return
        // one retry only, or a lasting lock would raise the unlock card again and again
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
        // writeNow cleared `pending` before it threw, and nothing else retries this
        schedule()
      }
    }
    const schedule = () => { pending = true; window.clearTimeout(timer); timer = window.setTimeout(write, WRITE_DEBOUNCE) }
    const flush = () => {
      if (pending && connected && restored && writesFor === currentAccount()) writeNow().catch(() => {})
    }

    const offList = client.onList((list) => { latest = list; if (connected) schedule() })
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

      // a null name is an unknown account, not nobody: merging could hand one person's library to another
      if (name === null && currentAccount() !== null) { setStatus('error', 'account-unknown'); retryLater(attempt); return }

      setStatus('syncing')
      let text: string | null = null
      let missing = false
      let locked = false
      let timedOut = false
      let failure = ''
      try {
        const read = await bounded<string | null>(cloudFs.promises.readFile(BACKUP_PATH, 'utf8').then(String), null)
        // a timeout resolves to the fallback instead of throwing
        if (read === null) timedOut = true
        else text = read
      } catch (err) {
        failure = (err as { message?: string })?.message ?? String(err)
        // anything else is transient, and must never write over a backup that may still be good
        missing = isAbsent(err, failure) || isUnreadable(err)
        locked = isLocked(err)
      }
      if (stale()) return

      if (locked) {
        // the read itself raises the card, which is modal, so it is offered once per mount; the backoff goes on
        if (!promptedUnlock) {
          promptedUnlock = true
          try { await bounded(cloudFs.unlock(), false) } catch {}
          if (stale()) return
        }
        setStatus('error', 'locked')
        retryLater(attempt)
        return
      }

      // the list here is the last synced account's: dropped only once this account's backup has been read
      const previous = currentAccount()
      const previousId = kept(SYNC_ACCOUNT_ID_KEY)
      // without an id on both sides there are only the names
      const certain = !!who?.id && !!previousId
      let switched = certain ? who.id !== previousId : !!name && !!previous && previous !== name
      let verified = text !== null || missing
      // before the check below, which would otherwise find the last account's key still held
      resetThumbnailSync()
      // another name is another account or the same one renamed; a list synced with this account stays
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
        // the name is stored only once the list is gone: a page closed before that must find the switch still to do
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
      // the torrent files follow this account until the next restore begins
      if (text !== null || missing) followAccount(() => !stale())
      // a failure waits for the next write, which publishes the groups again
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
          // a backup, even an empty one, means a returning user, so no sample is offered
          try { localStorage.setItem(DEMO_SEEDED_KEY, '1') } catch {}
          // after the list, since a read of a locked scope raises the unlock card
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
        // a device that just took over a library has none of its files, so no other way to a picture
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
    // with nothing running here no list change arms a pass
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
