import { get, set } from 'idb-keyval'

import * as cloudFs from '@fkn/lib/cloud/fs'

import { isUnreadable } from './cloud-errors'
import { thumbnailKey } from './library'
import { thumbnailType } from './thumbnail'
import { loadCachedThumbnails, thumbnailFor, withThumbnailBatch } from './thumbnail-store'

// One object per torrent and not a field on the library list: that is one json document rewritten on every change, and
// each picture would add about 8 kB to it. A file's contents are sealed but its name is not, so a picture is named by an
// HMAC of its info hash.

/** The account's naming key: 32 random bytes, made by the first device that needs it. */
export const NAME_KEY_PATH = 'ripple/thumbnail-key'
/** Where pictures were stored under their info hash, before names were opaque. */
export const LEGACY_DIR = 'ripple/thumbs'

const THUMB_DIR = 'ripple/thumbnails'
export const thumbPath = (name: string) => `${THUMB_DIR}/${name}.webp`

const PUSHED_KEY = 'ripple:thumb-pushed'
/** Objects one pass may touch: each is a round trip through the broker that the rest of the app needs too. */
const PER_PASS = 6
const KEY_BYTES = 32

// A restore replaces the whole account. Late reads keep their own cache and cannot start another write.
type PictureAccount = { key?: Promise<CryptoKey>, legacyCleared?: boolean }
let current: PictureAccount = {}

const bytesOf = (data: string | Uint8Array) =>
  typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

const readNameKey = async (): Promise<Uint8Array<ArrayBuffer> | null> => {
  try {
    const bytes = bytesOf(await cloudFs.promises.readFile(NAME_KEY_PATH))
    return bytes.byteLength === KEY_BYTES ? bytes : null
  } catch (err) {
    if (cloudFs.isNotFound(err) || isUnreadable(err)) return null
    throw err
  }
}

/**
 * A key is made only when the store has none or cannot read it any more, since a new one puts every stored picture out of
 * reach. Two devices making one at once may each keep their own: the store has no compare-and-swap.
 */
const loadNameKey = async (account: PictureAccount): Promise<CryptoKey> => {
  let bytes = await readNameKey()
  if (!bytes) {
    if (account !== current) throw new Error('Account changed')
    const made = crypto.getRandomValues(new Uint8Array(KEY_BYTES))
    await cloudFs.promises.writeFile(NAME_KEY_PATH, made, { contentType: 'application/octet-stream' })
    if (account !== current) throw new Error('Account changed')
    bytes = await readNameKey() ?? made
  }
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
}

const keyFor = (account: PictureAccount): Promise<CryptoKey> => {
  account.key ??= loadNameKey(account).catch((err) => { account.key = undefined; throw err })
  return account.key
}

const nameOf = async (key: CryptoKey, infoHash: string) =>
  hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(infoHash)))

/** A name for another synced file, under the pictures' naming key. Rejects when the key cannot be read or made. */
export const opaqueName = async (text: string): Promise<string> => nameOf(await keyFor(current), text)

const pushedSet = async (): Promise<Set<string>> =>
  new Set((await get<string[]>(PUSHED_KEY).catch(() => undefined)) ?? [])

const savePushed = (pushed: Set<string>) => set(PUSHED_KEY, [...pushed]).catch(() => {})

const rememberPushed = async (name: string) => {
  const pushed = await pushedSet()
  pushed.add(name)
  await savePushed(pushed)
}

const localBlob = async (infoHash: string): Promise<Blob | undefined> =>
  get<Blob>(thumbnailKey(infoHash)).catch(() => undefined)

const push = async (infoHash: string, name: string, live: (hash: string) => boolean) => {
  const blob = await localBlob(infoHash)
  if (!blob?.size) return
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (!live(infoHash)) return
  await cloudFs.promises.writeFile(thumbPath(name), bytes, { contentType: thumbnailType(bytes) })
  if (live(infoHash)) await rememberPushed(name)
}

const pull = async (infoHash: string, name: string, live: (hash: string) => boolean): Promise<boolean> => {
  const bytes = bytesOf(await cloudFs.promises.readFile(thumbPath(name)))
  if (!bytes.byteLength || !live(infoHash) || thumbnailFor(infoHash)) return false
  await set(thumbnailKey(infoHash), new Blob([bytes], { type: thumbnailType(bytes) }))
  if (!live(infoHash)) return false
  await rememberPushed(name)
  return true
}

/** Moves pictures stored under their info hash to their opaque name, and deletes those of torrents not in the library. */
const clearLegacy = async (library: ReadonlySet<string>, account: PictureAccount) => {
  const files = await cloudFs.promises.readdir(LEGACY_DIR)
  for (const file of files.slice(0, PER_PASS)) {
    if (account !== current) return
    const path = `${LEGACY_DIR}/${file}`
    const infoHash = file.replace(/\.webp$/, '')
    try {
      if (library.has(infoHash)) {
        const bytes = bytesOf(await cloudFs.promises.readFile(path))
        if (account !== current) return
        const name = await nameOf(await keyFor(account), infoHash)
        if (account !== current) return
        await cloudFs.promises.writeFile(thumbPath(name), bytes, { contentType: thumbnailType(bytes) })
        if (account !== current) return
        await rememberPushed(name)
      }
      if (account !== current) return
      await cloudFs.promises.unlink(path)
    } catch {}
  }
  if (files.length <= PER_PASS) account.legacyCleared = true
}

/**
 * A few at a time, both ways. A picture under its opaque name is deleted only by `forgetSyncedThumbnails`: that this
 * device has none does not say that nobody should.
 */
export const syncThumbnails = (infoHashes: string[]): Promise<void> => withThumbnailBatch(infoHashes, syncBatch)

const syncBatch = async (kept: ReadonlySet<string>) => {
  const account = current
  if (!account.legacyCleared) await clearLegacy(kept, account).catch(() => {})
  if (!kept.size || account !== current) return
  const key = await keyFor(account).catch(() => null)
  if (!key || account !== current) return
  const names = new Map(await Promise.all([...kept].map(async (h) => [h, await nameOf(key, h)] as const)))

  // a name whose torrent left the library is dropped, so adding it again uploads it again
  const inLibrary = new Set(names.values())
  const stored = await pushedSet()
  if (account !== current) return
  const pushed = new Set([...stored].filter((name) => inLibrary.has(name)))
  if (pushed.size !== stored.size) await savePushed(pushed)

  const toPush: [string, string][] = []
  const lacking: [string, string][] = []
  for (const [infoHash, name] of names) {
    if (!thumbnailFor(infoHash)) lacking.push([infoHash, name])
    else if (!pushed.has(name)) toPush.push([infoHash, name])
  }

  // listed and not asked for one by one: most torrents have no picture, and asking for those used up every pass
  if (account !== current) return
  const held = new Set(lacking.length ? await cloudFs.promises.readdir(THUMB_DIR).catch(() => []) : [])
  const toPull = lacking.filter(([, name]) => held.has(`${name}.webp`))

  const live = (hash: string) => account === current && kept.has(hash)
  const pulled: string[] = []
  for (const [infoHash, name] of toPull.slice(0, PER_PASS)) {
    if (live(infoHash) && await pull(infoHash, name, live).catch(() => false)) pulled.push(infoHash)
  }
  if (pulled.length) await loadCachedThumbnails(pulled.filter(live)).catch(() => {})

  for (const [infoHash, name] of toPush.slice(0, PER_PASS)) {
    if (live(infoHash)) await push(infoHash, name, live).catch(() => {})
  }
}

export const forgetSyncedThumbnails = async (infoHashes: string[]): Promise<void> => {
  if (!infoHashes.length) return
  const account = current
  const key = await keyFor(account)
  const pushed = await pushedSet()
  for (const infoHash of infoHashes) {
    const name = await nameOf(key, infoHash)
    if (account !== current) return
    await cloudFs.promises.unlink(thumbPath(name)).catch(() => {})
    pushed.delete(name)
  }
  if (account === current) await savePushed(pushed)
}

/** For the account now signed in, whose key and old names have to be read again. */
export const resetThumbnailSync = () => {
  current = {}
}
