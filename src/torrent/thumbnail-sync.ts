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

let nameKey: Promise<CryptoKey> | undefined
let legacyCleared = false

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
const loadNameKey = async (): Promise<CryptoKey> => {
  let bytes = await readNameKey()
  if (!bytes) {
    const made = crypto.getRandomValues(new Uint8Array(KEY_BYTES))
    await cloudFs.promises.writeFile(NAME_KEY_PATH, made, { contentType: 'application/octet-stream' })
    bytes = await readNameKey() ?? made
  }
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
}

const keyFor = (): Promise<CryptoKey> => {
  nameKey ??= loadNameKey().catch((err) => { nameKey = undefined; throw err })
  return nameKey
}

const nameOf = async (key: CryptoKey, infoHash: string) =>
  hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(infoHash)))

/** A name for another synced file, under the pictures' naming key. Rejects when the key cannot be read or made. */
export const opaqueName = async (text: string): Promise<string> => nameOf(await keyFor(), text)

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

const push = async (infoHash: string, name: string): Promise<boolean> => {
  const blob = await localBlob(infoHash)
  if (!blob || !blob.size) return false
  const bytes = new Uint8Array(await blob.arrayBuffer())
  await cloudFs.promises.writeFile(thumbPath(name), bytes, { contentType: thumbnailType(bytes) })
  await rememberPushed(name)
  return true
}

const pull = async (infoHash: string, name: string, kept: ReadonlySet<string>): Promise<boolean> => {
  const bytes = bytesOf(await cloudFs.promises.readFile(thumbPath(name)))
  if (!bytes.byteLength || !kept.has(infoHash) || thumbnailFor(infoHash)) return false
  await set(thumbnailKey(infoHash), new Blob([bytes], { type: thumbnailType(bytes) }))
  await rememberPushed(name)
  return true
}

/** Moves pictures stored under their info hash to their opaque name, and deletes those of torrents not in the library. */
const clearLegacy = async (library: ReadonlySet<string>) => {
  const files = await cloudFs.promises.readdir(LEGACY_DIR)
  for (const file of files.slice(0, PER_PASS)) {
    const path = `${LEGACY_DIR}/${file}`
    const infoHash = file.replace(/\.webp$/, '')
    try {
      if (library.has(infoHash)) {
        const bytes = bytesOf(await cloudFs.promises.readFile(path))
        const name = await nameOf(await keyFor(), infoHash)
        await cloudFs.promises.writeFile(thumbPath(name), bytes, { contentType: thumbnailType(bytes) })
        await rememberPushed(name)
      }
      await cloudFs.promises.unlink(path)
    } catch {}
  }
  if (files.length <= PER_PASS) legacyCleared = true
}

/**
 * A few at a time, both ways. A picture under its opaque name is deleted only by `forgetSyncedThumbnails`: that this
 * device has none does not say that nobody should.
 */
export const syncThumbnails = (infoHashes: string[]): Promise<void> => withThumbnailBatch(infoHashes, syncBatch)

const syncBatch = async (kept: ReadonlySet<string>) => {
  if (!legacyCleared) await clearLegacy(kept).catch(() => {})
  if (!kept.size) return
  const key = await keyFor().catch(() => null)
  if (!key) return
  const names = new Map(await Promise.all([...kept].map(async (h) => [h, await nameOf(key, h)] as const)))

  // a name whose torrent left the library is dropped, so adding it again uploads it again
  const current = new Set(names.values())
  const stored = await pushedSet()
  const pushed = new Set([...stored].filter((name) => current.has(name)))
  if (pushed.size !== stored.size) await savePushed(pushed)

  const toPush: [string, string][] = []
  const lacking: [string, string][] = []
  for (const [infoHash, name] of names) {
    if (!thumbnailFor(infoHash)) lacking.push([infoHash, name])
    else if (!pushed.has(name)) toPush.push([infoHash, name])
  }

  // listed and not asked for one by one: most torrents have no picture, and asking for those used up every pass
  const held = new Set(lacking.length ? await cloudFs.promises.readdir(THUMB_DIR).catch(() => []) : [])
  const toPull = lacking.filter(([, name]) => held.has(`${name}.webp`))

  const pulled: string[] = []
  for (const [infoHash, name] of toPull.slice(0, PER_PASS)) {
    if (kept.has(infoHash) && await pull(infoHash, name, kept).catch(() => false)) pulled.push(infoHash)
  }
  if (pulled.length) await loadCachedThumbnails(pulled.filter((hash) => kept.has(hash))).catch(() => {})

  for (const [infoHash, name] of toPush.slice(0, PER_PASS)) {
    if (kept.has(infoHash)) await push(infoHash, name).catch(() => {})
  }
}

export const forgetSyncedThumbnails = async (infoHashes: string[]): Promise<void> => {
  if (!infoHashes.length) return
  const key = await keyFor()
  const pushed = await pushedSet()
  for (const infoHash of infoHashes) {
    const name = await nameOf(key, infoHash)
    await cloudFs.promises.unlink(thumbPath(name)).catch(() => {})
    pushed.delete(name)
  }
  await savePushed(pushed)
}

/** For the account now signed in, whose key and old names have to be read again. */
export const resetThumbnailSync = () => {
  nameKey = undefined
  legacyCleared = false
}
