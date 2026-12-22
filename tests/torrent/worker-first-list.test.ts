// The library is sent before the engine has started, which takes as long as the relay does.
import { expect, it, vi } from 'vitest'

import { fakeDir, installWorkerGlobals } from '../utils/worker-rig'

const rig = installWorkerGlobals({
  estimate: async () => ({ usage: 0, quota: 10 * 1024 ** 3 }),
  root: fakeDir('', []),
})

vi.mock('@fkn/lib/net', () => ({}))
vi.mock('@fkn/lib/dgram', () => ({}))
vi.mock('libtorrent-wasm', () => ({
  // a relay that never answers
  createSession: () => new Promise(() => {}),
  PRIORITY: { skip: 0 },
  TORRENT_FLAG: { uploadMode: 1 },
}))
vi.mock('idb-keyval', () => ({
  get: async () => undefined,
  set: async () => {},
  del: async () => {},
  update: async () => {},
}))

it('says that a library is empty before the engine has started, so a first visit by a link is asked about it at once', async () => {
  await import('../../src/torrent/worker')
  await vi.waitFor(() => expect(rig.of('list').map((message) => message.list)).toEqual([[]]), { timeout: 2_000 })
  expect(rig.of('ready')).toEqual([])
})
