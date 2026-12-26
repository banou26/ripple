import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Persisted } from '../../src/torrent/library'

/** A torrent's synced picture goes with the removal record that syncs. */

const store = new Map<string, unknown>()
const cloudText = new Map<string, string>()
const forgotten: string[][] = []
const forgottenFiles: string[][] = []
const written: string[] = []
let removalsUnreadable = false
let backupUnreadable = false
let groupsUnreadable = false
/** run once the account's list has been read, before anything is written */
let meanwhile = () => {}
let afterRemoval = () => {}

vi.mock('idb-keyval', () => ({
  get: async (k: string) => store.get(k),
  set: async (k: string, v: unknown) => { store.set(k, v) },
  update: async (k: string, fn: (v: unknown) => unknown) => {
    const next = fn(store.get(k))
    store.set(k, next)
    return next
  },
}))

vi.mock('@fkn/lib', () => ({ account: {} }))
vi.mock('@fkn/lib/cloud/fs', () => ({
  promises: {
    readFile: async (path: string) => {
      if (path === 'ripple/removed.json') meanwhile()
      if (path === 'ripple/removed.json' && removalsUnreadable) throw new Error('broker said no')
      if (path === 'ripple/torrents.json' && backupUnreadable) throw new Error('broker said no')
      if (path === 'ripple/groups.json' && groupsUnreadable) throw new Error('broker said no')
      const hit = cloudText.get(path)
      if (hit === undefined) throw Object.assign(new Error('Not found'), { code: 'FKN_STORAGE_NOT_FOUND' })
      return hit
    },
    writeFile: async (path: string, data: string) => {
      written.push(path)
      cloudText.set(path, data)
      if (path === 'ripple/removed.json') afterRemoval()
    },
  },
}))

vi.mock('../../src/torrent/client', () => ({ getTorrentClient: () => ({}) }))

vi.mock('../../src/torrent/thumbnail-sync', () => ({
  forgetSyncedThumbnails: async (hashes: string[]) => { forgotten.push(hashes) },
  resetThumbnailSync: () => {},
  syncThumbnails: async () => {},
}))

vi.mock('../../src/torrent/torrent-file-sync', () => ({
  followAccount: () => {},
  forgetSyncedTorrentFiles: async (hashes: string[]) => { forgottenFiles.push(hashes) },
  syncTorrentFiles: async () => {},
}))

const { BACKUP_PATH, GROUPS_PATH, REMOVALS_PATH, publishBackupPass, publishLibrary } = await import('../../src/torrent/use-cloud-backup')
const { LIST_ORDER_PATH } = await import('../../src/torrent/list-order')

const HASH = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const REMOTE = 'c'.repeat(40)
const entry = (infoHash: string, addedAt = 1_000): Persisted =>
  ({ infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt })

beforeEach(() => {
  store.clear(); cloudText.clear(); forgotten.length = 0; forgottenFiles.length = 0; written.length = 0
  removalsUnreadable = false
  backupUnreadable = false
  groupsUnreadable = false
  meanwhile = () => {}
  afterRemoval = () => {}
})

describe('publishing the library', () => {
  it('deletes the picture and the .torrent of a torrent whose removal it publishes first', async () => {
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    cloudText.set(BACKUP_PATH, JSON.stringify([entry(HASH), entry(OTHER)]))
    await publishLibrary([entry(OTHER)])
    expect(JSON.parse(cloudText.get(REMOVALS_PATH)!)).toEqual([{ infoHash: HASH, removedAt: 2_000 }])
    expect(forgotten.flat()).toEqual([HASH])
    expect(forgottenFiles.flat()).toEqual([HASH])
  })

  it('stops before sending a list or removals to a different account during a read', async () => {
    let live = true
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    const next = JSON.stringify([entry(REMOTE)])
    meanwhile = () => {
      live = false
      cloudText.set(BACKUP_PATH, next)
    }
    await publishBackupPass([entry(OTHER)], 'first', () => live)
    expect(live).toBe(false)
    expect(written).toEqual([])
    expect(cloudText.get(BACKUP_PATH)).toBe(next)
    expect(forgotten.flat()).toEqual([])
    expect(forgottenFiles.flat()).toEqual([])
  })

  it('leaves the new account alone if the switch happens while sending removals', async () => {
    let live = true
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    afterRemoval = () => { live = false }
    await publishBackupPass([entry(OTHER)], 'first', () => live)
    expect(written).toEqual([REMOVALS_PATH])
    expect(forgotten.flat()).toEqual([])
    expect(forgottenFiles.flat()).toEqual([])
  })

  it('keeps the .torrent of a torrent added again after its removal', async () => {
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    await publishLibrary([entry(HASH, 3_000)])
    expect(forgottenFiles.flat()).toEqual([])
  })

  it('leaves alone a removal the account already has', async () => {
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    cloudText.set(REMOVALS_PATH, JSON.stringify([{ infoHash: HASH, removedAt: 2_000 }]))
    await publishLibrary([entry(OTHER)])
    expect(forgotten.flat()).toEqual([])
  })

  it('keeps the picture of a torrent added again after its removal', async () => {
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    await publishLibrary([entry(HASH, 3_000)])
    expect(forgotten.flat()).toEqual([])
  })

  it('deletes nothing when the account\'s removals could not be read', async () => {
    removalsUnreadable = true
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    await publishLibrary([])
    expect(forgotten.flat()).toEqual([])
  })

  describe('when the account already has all of it, as on most visits', () => {
    const library = [entry(HASH), { ...entry(OTHER), uploaded: 5 }]
    beforeEach(async () => {
      await publishLibrary(library)
      // the second gives the entries their totals of 0
      await publishLibrary(library)
      written.length = 0
    })

    it('writes nothing, until a figure moves', async () => {
      expect((await publishLibrary(library)).map((e) => e.infoHash)).toEqual([HASH, OTHER])
      expect(written).toEqual([])
      await publishLibrary([library[0]!, { ...library[1]!, uploaded: 6 }])
      expect(written).toEqual([BACKUP_PATH])
    })

    it('leaves in the account a torrent another device adds meanwhile', async () => {
      meanwhile = () => { cloudText.set(BACKUP_PATH, JSON.stringify([entry(HASH), entry(OTHER), entry(REMOTE)])) }
      await publishLibrary(library)
      expect(JSON.parse(cloudText.get(BACKUP_PATH)!)).toHaveLength(3)
    })
  })

  it('answers with the list it wrote, which the pictures follow', async () => {
    store.set('ripple:removed', [{ infoHash: HASH, removedAt: 2_000 }])
    const published = await publishLibrary([entry(HASH), entry(OTHER)])
    expect(published.map((e) => e.infoHash)).toEqual([OTHER])
    expect(JSON.parse(cloudText.get(BACKUP_PATH)!)).toEqual(published)
  })

  it('does not prune remote-only torrents from custom list order when the cloud library read fails', async () => {
    backupUnreadable = true
    const group = {
      id: 'g1',
      name: 'Shows',
      namedAt: 50,
      members: [{ infoHash: HASH, at: 50 }, { infoHash: REMOTE, at: 50 }],
    }
    const order = {
      updatedAt: 100,
      top: ['g:g1', `t:${REMOTE}`, `t:${HASH}`],
      groups: { g1: { updatedAt: 80, members: [REMOTE, HASH] } },
    }
    cloudText.set(GROUPS_PATH, JSON.stringify([group]))
    cloudText.set(LIST_ORDER_PATH, JSON.stringify(order))

    await publishBackupPass([entry(HASH)], null)

    expect(JSON.parse(cloudText.get(LIST_ORDER_PATH)!)).toEqual(order)
  })

  it('does not prune remote-only groups or torrents from custom list order when the cloud groups read fails', async () => {
    groupsUnreadable = true
    const order = {
      updatedAt: 100,
      top: ['g:g-remote', `t:${HASH}`],
      groups: { 'g-remote': { updatedAt: 80, members: [HASH, REMOTE] } },
    }
    cloudText.set(BACKUP_PATH, JSON.stringify([entry(HASH)]))
    cloudText.set(LIST_ORDER_PATH, JSON.stringify(order))

    await publishBackupPass([entry(HASH)], null)

    expect(JSON.parse(cloudText.get(LIST_ORDER_PATH)!)).toEqual(order)
  })

  it('prunes stale torrents and deleted groups from custom list order when both cloud reads succeed', async () => {
    const activeGroup = {
      id: 'g1',
      name: 'Shows',
      namedAt: 50,
      members: [{ infoHash: HASH, at: 50 }],
    }
    const deletedGroup = { id: 'g-dead', name: '', namedAt: 0, members: [], deletedAt: 70 }
    const order = {
      updatedAt: 100,
      top: ['g:g-dead', 'g:g1', `t:${REMOTE}`, `t:${HASH}`],
      groups: {
        g1: { updatedAt: 80, members: [REMOTE, HASH] },
        'g-dead': { updatedAt: 80, members: [HASH] },
      },
    }
    cloudText.set(BACKUP_PATH, JSON.stringify([entry(HASH)]))
    cloudText.set(GROUPS_PATH, JSON.stringify([activeGroup, deletedGroup]))
    cloudText.set(LIST_ORDER_PATH, JSON.stringify(order))

    await publishBackupPass([entry(HASH)], null)

    const written = JSON.parse(cloudText.get(LIST_ORDER_PATH)!)
    expect(written).toEqual({
      updatedAt: 100,
      top: ['g:g1', `t:${HASH}`],
      groups: { g1: { updatedAt: 80, members: [HASH] } },
    })
  })
})
