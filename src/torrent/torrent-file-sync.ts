import { get, set, update } from 'idb-keyval'

import * as cloudFs from '@fkn/lib/cloud/fs'

import type { SaveResult } from './torrent-export'

import { torrentKey } from './library'
import { opaqueName } from './thumbnail-sync'
import { saveTorrentFile } from './torrent-export'

// A name is a keyed hash over a prefix of its own, so a torrent's file cannot be paired with its picture. A private
// torrent's file goes whole, tracker addresses included: it is sealed in the browser.

const DIR = 'ripple/torrent-files'
export const torrentFilePath = (name: string) => `${DIR}/${name}.torrent`

const PUSHED_KEY = 'ripple:torrent-file-pushed'
const PER_PASS = 6
/** How long a Download, a move or Save .torrent waits for the account's file before going on without it. */
const PULL_TIMEOUT_MS = 10_000

let sameAccount: (() => boolean) | null = null

/**
 * Hands over the library sync's test of whether the account whose backup it read is still signed in. Asked right before
 * each read and write, with no await between: the storage layer pins a call to the account of that moment, so a pass that
 * outlives an account switch carries nothing into the other account.
 */
export const followAccount = (check: (() => boolean) | null) => { sameAccount = check }
const followThisAccount = () => {
  const started = sameAccount
  return () => started === sameAccount && started?.() === true
}

const nameOf = (infoHash: string) => opaqueName('torrent:' + infoHash)

const bytesOf = (data: string | Uint8Array) =>
  typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)

const keptHere = async (infoHash: string): Promise<Uint8Array | null> => {
  const bytes = await get<Uint8Array>(torrentKey(infoHash)).catch(() => undefined)
  return bytes?.byteLength ? bytes : null
}

const pushedSet = async (): Promise<Set<string>> =>
  new Set((await get<string[]>(PUSHED_KEY).catch(() => undefined)) ?? [])

const savePushed = (pushed: Set<string>) => set(PUSHED_KEY, [...pushed]).catch(() => {})

/**
 * A file the account holds is never written over: it may be the one the torrent was added from, where this device's was
 * rebuilt from a magnet without its trackers. A failed listing sends nothing.
 */
export const syncTorrentFiles = async (infoHashes: string[]): Promise<void> => {
  const following = followThisAccount()
  if (!infoHashes.length || !following()) return
  let names: Map<string, string>
  try {
    names = new Map(await Promise.all(infoHashes.map(async (h) => [h, await nameOf(h)] as const)))
  } catch {
    return
  }

  // a name whose torrent left the library is dropped, so adding it again uploads it again
  const current = new Set(names.values())
  const stored = await pushedSet()
  const pushed = new Set([...stored].filter((name) => current.has(name)))
  if (!following()) return
  if (pushed.size !== stored.size) await savePushed(pushed)

  const unsent: [string, Uint8Array][] = []
  for (const [infoHash, name] of names) {
    if (unsent.length === PER_PASS) break
    const bytes = pushed.has(name) ? null : await keptHere(infoHash)
    if (bytes) unsent.push([name, bytes])
  }
  if (!unsent.length || !following()) return

  let listed: string[]
  try {
    listed = await cloudFs.promises.readdir(DIR)
  } catch (err) {
    if (!cloudFs.isNotFound(err)) return
    listed = []
  }
  const held = new Set(listed)
  for (const [name, bytes] of unsent) {
    if (held.has(`${name}.torrent`)) { pushed.add(name); continue }
    if (!following()) break
    try {
      await cloudFs.promises.writeFile(torrentFilePath(name), bytes, { contentType: 'application/x-bittorrent' })
      pushed.add(name)
    } catch {}
  }
  if (following()) await savePushed(pushed)
}

/** Never over a file kept here, and never rejects: with no account, no file or no answer in time it does nothing. */
export const keepSyncedTorrentFile = async (infoHash: string): Promise<void> => {
  const following = followThisAccount()
  if (!following()) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (await keptHere(infoHash) || !following()) return
    // one bound for the whole wait on the account: the naming key is a read from it too, the first after each restore
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), PULL_TIMEOUT_MS) })
    const inTime = <T>(work: Promise<T>) => Promise.race([work, late])
    const name = await inTime(nameOf(infoHash))
    if (!following()) return
    const bytes = bytesOf(await inTime(cloudFs.promises.readFile(torrentFilePath(name))))
    if (!bytes.byteLength || !following()) return
    await update<Uint8Array>(torrentKey(infoHash), (prev) => (prev?.byteLength ? prev : bytes))
    const pushed = await pushedSet()
    pushed.add(name)
    await savePushed(pushed)
  } catch {} finally {
    clearTimeout(timer)
  }
}

/**
 * A yes proves these torrents were synced with the account now signed in, whose random key made the names. A no proves
 * nothing. Rejects when the key or this device's record cannot be read.
 */
export const syncedWithAccount = async (infoHashes: string[]): Promise<boolean> => {
  const pushed = new Set(await get<string[]>(PUSHED_KEY))
  if (!pushed.size) return false
  const names = await Promise.all(infoHashes.map(nameOf))
  return names.some((name) => pushed.has(name))
}

export const saveSyncedTorrentFile = async (torrent: Parameters<typeof saveTorrentFile>[0]): Promise<SaveResult> => {
  await keepSyncedTorrentFile(torrent.infoHash)
  return saveTorrentFile(torrent)
}

export const forgetSyncedTorrentFiles = async (infoHashes: string[]): Promise<void> => {
  const following = followThisAccount()
  if (!infoHashes.length || !following()) return
  const pushed = await pushedSet()
  for (const infoHash of infoHashes) {
    if (!following()) return
    const name = await nameOf(infoHash)
    if (!following()) return
    await cloudFs.promises.unlink(torrentFilePath(name)).catch(() => {})
    pushed.delete(name)
  }
  if (following()) await savePushed(pushed)
}
