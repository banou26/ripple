import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { clear, set } from 'idb-keyval'

import type { Persisted } from '../../src/torrent/library'

/**
 * An FKN account can be renamed, and its name is all the page is told about it. A new name must not cost this device its
 * downloads, while another account's list must still be cleared before the next one's arrives, however often the page
 * is closed on the way.
 */

const HASH = 'a'.repeat(40)
const entry: Persisted = { infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/dl/' + HASH, addedAt: 1_000 }

// the signed-in account's storage: another account is another Map
let cloud = new Map<string, string | Uint8Array>()
let accountName = 'someone'
let keyReadFails = false
let engineStarts = true
let cleared = 0
let accountChanged: (() => void) | undefined
const statuses: string[] = []
const listeners = new Set<(list: Persisted[], synced?: boolean) => void>()

const notFound = () => Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })

vi.mock('@fkn/lib', () => ({
  account: {
    info: async () => ({ name: accountName }),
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
    writeFile: async (path: string, data: string | Uint8Array) => { cloud.set(path, data) },
    unlink: async (path: string) => { cloud.delete(path) },
    readdir: async (dir: string) => [...cloud.keys()].filter((path) => path.startsWith(dir + '/')).map((path) => path.slice(dir.length + 1)),
  },
}))

const client = {
  onOwnership: (cb: (owned: boolean) => void) => { cb(true); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
  importList: () => {},
  clearList: () => {
    cleared++
    if (engineStarts) setTimeout(() => { for (const listener of listeners) listener([], true) })
  },
}
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => client }))

const { useCloudBackup } = await import('../../src/torrent/use-cloud-backup')
const { LIST_KEY, torrentKey } = await import('../../src/torrent/library')
const { SYNC_ACCOUNT_KEY } = await import('../../src/torrent/constants')

const Harness = () => { statuses.push(useCloudBackup().status); return null }
const signedInAs = () => localStorage.getItem(SYNC_ACCOUNT_KEY)
const torrentFiles = () => [...cloud.keys()].filter((path) => path.startsWith('ripple/torrent-files/'))

beforeEach(async () => {
  await clear()
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'someone')
  cloud = new Map([['ripple/torrents.json', '[]']])
  accountName = 'someone'
  keyReadFails = false
  engineStarts = true
  cleared = 0
  statuses.length = 0
  await set(LIST_KEY, [entry])
  await set(torrentKey(HASH), new Uint8Array([1, 2, 3]))
})
afterEach(() => { localStorage.removeItem(SYNC_ACCOUNT_KEY) })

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
  await new Promise((resolve) => setTimeout(resolve, 500))
  await before.unmount()
  expect(signedInAs(), 'the last account\'s list already counted as the new one\'s').toBe('someone')

  engineStarts = true
  await render(<Harness/>)
  await expect.poll(signedInAs, { timeout: 15_000 }).toBe('someone else')
  expect(cleared).toBe(2)
}, 60_000)
