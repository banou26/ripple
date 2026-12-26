import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { clear, set } from 'idb-keyval'

import type { Persisted } from '../../src/torrent/library'

import { fasterTime } from '../faster-time'

fasterTime()

/**
 * An FKN account can be renamed, and two can have the same name. FKN gives each an ID that tells them apart, except to a
 * browser that still runs an older fkn.app. A new name must not cost this device its downloads, while another account's
 * list must still be cleared before the next one's arrives, however often the page is closed on the way.
 */

const HASH = 'a'.repeat(40)
const download = (infoHash: string): Persisted => ({
  infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1_000,
})
const entry = download(HASH)

// the signed-in account's storage: another account is another Map
let cloud = new Map<string, string | Uint8Array>()
let accountName = 'someone'
let accountId: string | null = null
let keyReadFails = false
let engineStarts = true
let cleared = 0
let holdList: Promise<void> | undefined
const imports: string[][] = []
let accountChanged: (() => void) | undefined
const statuses: string[] = []
const listeners = new Set<(list: Persisted[], synced?: boolean) => void>()

const notFound = () => Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })

vi.mock('@fkn/lib', () => ({
  account: {
    info: async () => ({ id: accountId, name: accountName }),
    onChange: async (cb: () => void) => { accountChanged = cb; return () => {} },
  },
}))
vi.mock('@fkn/lib/cloud/fs', () => ({
  available: async () => true,
  unlock: async () => false,
  isNotFound: (err: { code?: string }) => err?.code === 'FKN_STORAGE_NOT_FOUND',
  promises: {
    readFile: async (path: string) => {
      if (path === 'ripple/thumbnail-key' && keyReadFails) throw new Error('storage: read failed (500)')
      const hit = cloud.get(path)
      if (hit === undefined) throw notFound()
      return hit
    },
    writeFile: async (path: string, data: string | Uint8Array) => {
      cloud.set(path, data)
      if (path === 'ripple/torrents.json' && holdList) {
        const hold = holdList
        holdList = undefined
        await hold
      }
    },
    unlink: async (path: string) => { cloud.delete(path) },
    readdir: async (dir: string) => [...cloud.keys()].filter((path) => path.startsWith(dir + '/')).map((path) => path.slice(dir.length + 1)),
  },
}))

const client = {
  onOwnership: (cb: (owned: boolean) => void) => { cb(true); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
  importList: (list: Persisted[]) => { imports.push(list.map((e) => e.infoHash)) },
  clearList: () => {
    cleared++
    if (engineStarts) setTimeout(() => { for (const listener of listeners) listener([], true) })
  },
}
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => client }))

const { useCloudBackup } = await import('../../src/torrent/use-cloud-backup')
const { LIST_KEY, torrentKey } = await import('../../src/torrent/library')
const { SYNC_ACCOUNT_ID_KEY, SYNC_ACCOUNT_KEY } = await import('../../src/torrent/constants')

const Harness = () => { statuses.push(useCloudBackup().status); return null }
const signedInAs = () => localStorage.getItem(SYNC_ACCOUNT_KEY)
const torrentFiles = () => [...cloud.keys()].filter((path) => path.startsWith('ripple/torrent-files/'))

beforeEach(async () => {
  await clear()
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'someone')
  cloud = new Map([['ripple/torrents.json', '[]']])
  accountName = 'someone'
  accountId = null
  keyReadFails = false
  engineStarts = true
  cleared = 0
  holdList = undefined
  imports.length = 0
  statuses.length = 0
  await set(LIST_KEY, [entry])
  await set(torrentKey(HASH), new Uint8Array([1, 2, 3]))
})
afterEach(() => { for (const key of [SYNC_ACCOUNT_KEY, SYNC_ACCOUNT_ID_KEY]) localStorage.removeItem(key) })

// one library sync, after which the account holds the list and the torrent's file
const syncOnce = async () => {
  const screen = await render(<Harness/>)
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('synced')
  for (const listener of listeners) listener([entry])
  await expect.poll(torrentFiles, { timeout: 15_000, message: 'the torrent\'s file never reached the account' }).toHaveLength(1)
  return screen
}

it('keeps this device\'s torrents when the account is renamed, and clears them for another account', async () => {
  await syncOnce()

  accountName = 'someone new'
  accountChanged!()
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone new')
  expect(cleared, 'a new name on the same account cleared the list and deleted its files').toBe(0)

  // THE CONTROL: another account, with a list and a key of its own
  cloud = new Map<string, string | Uint8Array>([['ripple/torrents.json', JSON.stringify([entry])], ['ripple/thumbnail-key', new Uint8Array(32).fill(7)]])
  accountName = 'someone else'
  accountChanged!()
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone else')
  expect(cleared, 'another account\'s list was merged with this one').toBe(1)
}, 60_000)

it('keeps the torrents of an account renamed while Ripple was closed, before the engine has posted its list', async () => {
  const before = await syncOnce()
  await before.unmount()

  accountName = 'someone new'
  statuses.length = 0
  await render(<Harness/>)
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone new')
  expect(cleared).toBe(0)
}, 60_000)

it('clears nothing while the account\'s key cannot be read, and decides once it can', async () => {
  await syncOnce()

  keyReadFails = true
  accountName = 'someone new'
  accountChanged!()
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('error')
  expect(cleared).toBe(0)
  expect(signedInAs(), 'the new name was kept before the account was known').toBe('someone')

  keyReadFails = false
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone new')
  expect(cleared).toBe(0)
}, 60_000)

it('clears the list at the next visit when Ripple was closed before its engine did', async () => {
  const before = await syncOnce()

  engineStarts = false
  cloud = new Map([['ripple/torrents.json', '[]']])
  accountName = 'someone else'
  accountChanged!()
  await expect.poll(() => cleared, { timeout: 15_000 }).toBe(1)
  await new Promise((resolve) => setTimeout(resolve, 3_000))
  await before.unmount()
  expect(signedInAs(), 'the last account\'s list already counted as the new one\'s').toBe('someone')

  engineStarts = true
  await render(<Harness/>)
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone else')
  expect(cleared).toBe(2)
}, 60_000)

const signInAs = async (id: string | null, name: string) => {
  accountId = id
  accountName = name
  statuses.length = 0
  accountChanged!()
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('synced')
}

it('tells two accounts with the same name apart', async () => {
  accountId = 'first'
  await syncOnce()
  expect(cleared, 'a browser that kept the name alone was taken for another account\'s').toBe(0)

  const first = cloud
  cloud = new Map([['ripple/torrents.json', '[]']])
  await signInAs('second', 'someone')
  expect(cleared, 'the first account\'s torrents went into the second one\'s list').toBe(1)

  // its connect token was renewed, and an answer without the ID says nothing of another account
  await signInAs('second', 'someone')
  await signInAs(null, 'someone')
  expect(cleared).toBe(1)

  // back to the first, whose storage has a file of a torrent the second one lists too
  cloud = first
  await signInAs('first', 'someone')
  expect(cleared, 'the second account\'s list was taken for the first one\'s').toBe(2)
}, 60_000)

it('discards a late save after a second account with the same name has fully opened', async () => {
  accountId = 'first'
  await render(<Harness/>)
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('synced')
  const held = Promise.withResolvers<void>()
  holdList = held.promise
  for (const listener of listeners) listener([entry])
  await expect.poll(() => holdList === undefined, { timeout: 15_000 }).toBe(true)

  cloud = new Map([['ripple/torrents.json', '[]']])
  await signInAs('second', 'someone')
  expect(cleared).toBe(1)
  const next = 'b'.repeat(40)
  held.resolve()
  for (const listener of listeners) listener([download(next)])
  await expect.poll(() => imports.flat(), { timeout: 15_000 }).toContain(next)
  expect(imports.flat()).not.toContain(HASH)
  expect(torrentFiles()).toEqual([])
  expect(JSON.parse(String(cloud.get('ripple/torrents.json')))).toMatchObject([{ infoHash: next }])
}, 60_000)

it('knows a renamed account by its ID, also when no torrent\'s file ever reached it', async () => {
  accountId = 'first'
  await set(torrentKey(HASH), undefined)
  await render(<Harness/>)
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('synced')

  await signInAs('first', 'someone new')
  expect(signedInAs()).toBe('someone new')
  expect(cleared).toBe(0)
}, 60_000)

it('forgets the ID with the account it belonged to', async () => {
  accountId = 'first'
  await syncOnce()

  // another account, in a browser that does not say its ID
  cloud = new Map([['ripple/torrents.json', '[]']])
  await signInAs(null, 'someone else')
  expect(cleared).toBe(1)
  await signInAs('second', 'someone else')
  expect(cleared, 'the account\'s own list was cleared once its ID was known').toBe(1)
}, 60_000)
