import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import type { Persisted } from '../../src/torrent/library'

import { fasterWaits } from '../faster-waits'

fasterWaits()

/**
 * The .torrent files follow the account whose backup the library sync read: a write uploads those of the list it
 * published, and an account change stops them at once, before the next account's backup has been read.
 */

const HASH = 'a'.repeat(40)
const entry = (infoHash: string): Persisted => ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1_000 })

const cloudText = new Map<string, string>([['ripple/torrents.json', JSON.stringify([])]])
const listeners = new Set<(list: Persisted[], synced?: boolean) => void>()
const checks: (() => boolean)[] = []
const synced: string[][] = []
let accountName = 'someone'
let backupFails = 1
const statuses: string[] = []
let accountChanged: (() => void) | undefined

vi.mock('@fkn/lib', () => ({
  account: {
    info: async () => ({ name: accountName }),
    onChange: async (cb: () => void) => { accountChanged = cb; return () => {} },
  },
}))
vi.mock('@fkn/lib/cloud/fs', () => ({
  available: async () => true,
  unlock: async () => false,
  promises: {
    readFile: async (path: string) => {
      if (path === 'ripple/torrents.json' && backupFails > 0) { backupFails--; throw new Error('broker said no') }
      const hit = cloudText.get(path)
      if (hit === undefined) throw Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })
      return hit
    },
    writeFile: async (path: string, data: string) => { cloudText.set(path, data) },
  },
}))

const client = {
  onOwnership: (cb: (owned: boolean) => void) => { cb(true); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } },
  importList: () => {},
  clearList: () => { setTimeout(() => { for (const listener of listeners) listener([], true) }) },
}
vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => client }))

vi.mock('../../src/torrent/thumbnail-sync', () => ({
  forgetSyncedThumbnails: async () => {},
  resetThumbnailSync: () => {},
  syncThumbnails: async () => {},
}))

vi.mock('../../src/torrent/torrent-file-sync', () => ({
  followAccount: (check: (() => boolean) | null) => { if (check) checks.push(check) },
  forgetSyncedTorrentFiles: async () => {},
  syncTorrentFiles: async (hashes: string[]) => { synced.push(hashes) },
  syncedWithAccount: async () => false,
}))

const { useCloudBackup } = await import('../../src/torrent/use-cloud-backup')

const Harness = () => { statuses.push(useCloudBackup().status); return null }

it('follows the account whose backup was read, uploads the published list\'s files, and stops at an account change', async () => {
  render(<Harness/>)
  // a backup read that failed follows nothing, so a Download does not wait on a broker that just failed
  await expect.poll(() => statuses.at(-1), { timeout: 15_000 }).toBe('error')
  expect(checks, 'followed the account after its backup read failed').toEqual([])
  // THE CONTROL: the retry reads it
  await expect.poll(() => checks.length, { timeout: 15_000, message: 'the restore handed over no account to follow' }).toBe(1)
  const first = checks[0]!
  expect(first()).toBe(true)

  for (const listener of listeners) listener([entry(HASH)])
  await expect.poll(() => synced, { timeout: 15_000 }).toEqual([[HASH]])

  accountName = 'someone else'
  accountChanged?.()
  expect(first(), 'the files still followed the last account after it changed').toBe(false)
  // THE CONTROL: the next account's backup is read, and that account is followed in its turn
  await expect.poll(() => checks.length, { timeout: 15_000 }).toBe(2)
  expect(checks[1]!()).toBe(true)
  expect(first()).toBe(false)
}, 40_000)
