// A library page left open keeps to the account, whichever tab runs the engine.
import type { Persisted } from '../../src/torrent/library'

import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

const cloud = new Map<string, string>()

vi.mock('@fkn/lib', () => ({ account: { info: async () => ({ name: 'someone' }), onChange: async () => () => {} } }))
vi.mock('@fkn/lib/cloud/fs', () => ({
  available: async () => true,
  unlock: async () => false,
  promises: {
    readFile: async (path: string) => {
      const hit = cloud.get(path)
      if (hit === undefined) throw Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })
      return hit
    },
    writeFile: async (path: string, data: string) => { cloud.set(path, data) },
  },
}))

const listeners = new Set<(list: Persisted[]) => void>()
let rows: Persisted[] = []
const listChanged = () => { for (const cb of listeners) cb(rows) }
const client = {
  // another tab runs the engine, and shows a film
  onOwnership: (cb: (owned: boolean) => void) => { cb(false); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => { listeners.add(cb); cb(rows); return () => { listeners.delete(cb) } },
  importList: () => {},
  clearList: () => {},
}
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => client }))
vi.mock('../../src/torrent/thumbnail-sync', () => ({
  forgetSyncedThumbnails: async () => {}, resetThumbnailSync: () => {}, syncThumbnails: async () => {},
}))
vi.mock('../../src/torrent/torrent-file-sync', () => ({
  followAccount: () => {}, forgetSyncedTorrentFiles: async () => {}, syncTorrentFiles: async () => {}, syncedWithAccount: async () => true,
}))

const { BACKUP_PATH, useCloudBackup } = await import('../../src/torrent/use-cloud-backup')
const { SYNC_ACCOUNT_KEY } = await import('../../src/torrent/constants')

const [HERE, NEW] = ['a'.repeat(40), 'c'.repeat(40)]
const entry = (infoHash: string, over: Partial<Persisted> = {}): Persisted =>
  ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1_000, ...over })
const inAccount = () => (JSON.parse(cloud.get(BACKUP_PATH) ?? '[]') as Persisted[]).map((e) => e.infoHash)

const Tab = ({ name }: { name: string }) => <div data-testid={name}>{useCloudBackup().status}</div>

beforeEach(() => {
  cloud.clear()
  localStorage.setItem(SYNC_ACCOUNT_KEY, 'someone')
  rows = [entry(HERE)]
  cloud.set(BACKUP_PATH, JSON.stringify([entry(HERE)]))
})
afterAll(() => { localStorage.removeItem(SYNC_ACCOUNT_KEY) })

it('the tab that shows the library syncs it while another runs the engine, one tab at a time', async () => {
  const first = await render(<Tab name="first"/>)
  await expect.element(first.getByTestId('first'), { timeout: 15_000 }).toHaveTextContent('synced')
  rows = [entry(HERE), entry(NEW)]
  listChanged()
  await expect.poll(inAccount, { timeout: 15_000 }).toEqual([HERE, NEW])

  const second = await render(<Tab name="second"/>)
  await new Promise((resolve) => setTimeout(resolve, 500))
  await expect.element(second.getByTestId('second')).toHaveTextContent('off')
  await first.unmount()
  await expect.element(second.getByTestId('second'), { timeout: 15_000 }).toHaveTextContent('synced')
}, 60_000)
