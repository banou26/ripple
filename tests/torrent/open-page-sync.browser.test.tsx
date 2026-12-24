// A library page left open keeps to the account, whichever tab runs the engine.
import type { Persisted, Removal } from '../../src/torrent/library'

import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { fasterWaits } from '../faster-waits'

fasterWaits()

const cloud = new Map<string, string>()
let listReads = 0

vi.mock('@fkn/lib', () => ({ account: { info: async () => ({ name: 'someone' }), onChange: async () => () => {} } }))
vi.mock('@fkn/lib/cloud/fs', () => ({
  available: async () => true,
  unlock: async () => false,
  promises: {
    readFile: async (path: string) => {
      if (path === 'ripple/torrents.json') listReads++
      const hit = cloud.get(path)
      if (hit === undefined) throw Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })
      return hit
    },
    writeFile: async (path: string, data: string) => { cloud.set(path, data) },
  },
}))

const listeners = new Set<(list: Persisted[]) => void>()
let rows: Persisted[] = []
const imported: { list: string[], removed: string[] }[] = []
const listChanged = () => { for (const cb of listeners) cb(rows) }
const client = {
  // another tab runs the engine, and shows a film
  onOwnership: (cb: (owned: boolean) => void) => { cb(false); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => { listeners.add(cb); cb(rows); return () => { listeners.delete(cb) } },
  importList: (list: Persisted[], removed: Removal[]) => {
    imported.push({ list: list.map((e) => e.infoHash), removed: removed.map((r) => r.infoHash) })
  },
  clearList: () => {},
}
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => client }))
vi.mock('../../src/torrent/thumbnail-sync', () => ({
  forgetSyncedThumbnails: async () => {}, resetThumbnailSync: () => {}, syncThumbnails: async () => {},
}))
vi.mock('../../src/torrent/torrent-file-sync', () => ({
  followAccount: () => {}, forgetSyncedTorrentFiles: async () => {}, syncTorrentFiles: async () => {}, syncedWithAccount: async () => true,
}))

const { BACKUP_PATH, REMOVALS_PATH, useCloudBackup } = await import('../../src/torrent/use-cloud-backup')
const { SYNC_ACCOUNT_KEY } = await import('../../src/torrent/constants')

const [HERE, GONE, NEW] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)]
const entry = (infoHash: string, over: Partial<Persisted> = {}): Persisted =>
  ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1_000, ...over })
const inAccount = () => (JSON.parse(cloud.get(BACKUP_PATH) ?? '[]') as Persisted[]).map((e) => e.infoHash)

const Tab = ({ name }: { name: string }) => <div data-testid={name}>{useCloudBackup().status}</div>

beforeEach(() => {
  cloud.clear()
  listReads = 0
  imported.length = 0
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'someone')
  rows = [entry(HERE)]
  cloud.set(BACKUP_PATH, JSON.stringify([entry(HERE)]))
})
afterEach(() => { vi.useRealTimers() })
afterAll(() => { localStorage.removeItem(SYNC_ACCOUNT_KEY) })

it('the tab that shows the library syncs it while another runs the engine, one tab at a time', async () => {
  const first = await render(<Tab name="first"/>)
  await expect.element(first.getByTestId('first'), { timeout: 15_000 }).toHaveTextContent('synced')
  rows = [entry(HERE), entry(NEW)]
  listChanged()
  await expect.poll(inAccount, { timeout: 15_000 }).toEqual([HERE, NEW])

  const second = await render(<Tab name="second"/>)
  await new Promise((resolve) => setTimeout(resolve, 3_000))
  await expect.element(second.getByTestId('second')).toHaveTextContent('off')
  await first.unmount()
  await expect.element(second.getByTestId('second'), { timeout: 15_000 }).toHaveTextContent('synced')
}, 60_000)

it('takes what another device added and removed, at its next pass', async () => {
  rows = [entry(HERE), entry(GONE, { started: false })]
  cloud.set(BACKUP_PATH, JSON.stringify([entry(HERE), entry(GONE)]))
  const tab = await render(<Tab name="tab"/>)
  // the restore's own import, then the pass it arms
  await expect.poll(() => imported.length, { timeout: 15_000 }).toBe(2)

  cloud.set(REMOVALS_PATH, JSON.stringify([{ infoHash: GONE, removedAt: 2_000 }]))
  cloud.set(BACKUP_PATH, JSON.stringify([entry(HERE), entry(NEW)]))
  listChanged()
  await expect.poll(() => imported.length, { timeout: 15_000 }).toBe(3)
  expect(imported.at(-1)).toEqual({ list: [HERE, NEW], removed: [GONE] })
  await tab.unmount()
}, 60_000)

it('asks the account again when the person comes back to the page, at most once a minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const tab = await render(<Tab name="tab"/>)
  await expect.poll(() => listReads, { timeout: 15_000 }).toBe(2)

  window.dispatchEvent(new Event('focus'))
  await new Promise((resolve) => setTimeout(resolve, 4_000))
  expect(listReads).toBe(2)

  vi.setSystemTime(Date.now() + 61_000)
  window.dispatchEvent(new Event('focus'))
  await expect.poll(() => listReads, { timeout: 15_000 }).toBe(3)
  vi.setSystemTime(Date.now() + 61_000)
  document.dispatchEvent(new Event('visibilitychange'))
  await expect.poll(() => listReads, { timeout: 15_000 }).toBe(4)
  await tab.unmount()
}, 60_000)
