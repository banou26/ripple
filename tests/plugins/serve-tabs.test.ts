// Two Ripple tabs of one browser, each with the plugin connected, and the first running the engine. Each tab is a copy
// of the page's modules over one storage.
import type { EngineDouble } from './engine-double'

import { expect, it, vi } from 'vitest'

import { entry, memoryStore, snapshot } from './engine-double'

const URI = 'npm:@someone/cloud-files'
const A = 'a'.repeat(40)
const { store, module: storage } = memoryStore()
// @fkn/lib takes a runtime with a window for a page, so there is one only once it is loaded
const page = Object.assign(Object.create(globalThis), { addEventListener: () => {}, removeEventListener: () => {} })

const openTab = async (owns: boolean) => {
  vi.resetModules()
  delete (globalThis as { window?: unknown }).window
  const engine = {} as { double: EngineDouble }
  vi.doMock('idb-keyval', () => storage)
  vi.doMock('../../src/utils/framed', () => ({ isFramed: () => false }))
  vi.doMock('@fkn/lib/packages', () => import('./packages-double'))
  vi.doMock('../../src/torrent/client', async (importOriginal) => ({
    ...await importOriginal<object>(), getTorrentClient: () => engine.double.client, runningTorrentClient: () => engine.double.client,
  }))
  const { connectPlugin } = await import('../../src/plugins/host')
  const { fkn } = await import('./packages-double')
  const real = await vi.importActual<typeof import('../../src/torrent/client')>('../../src/torrent/client')
  Object.assign(globalThis, { window: page })
  engine.double = (await import('./engine-double')).engineDouble(real)
  const asked: string[] = []
  fkn.plugins.set(URI, {
    name: 'Cloud files', version: '1.0.0',
    payload: { asks: ['serve'], serve: async ({ infoHash }: { infoHash: string }) => { asked.push(infoHash); return null } },
  })
  fkn.installed.push({ uri: URI, name: 'Cloud files', version: '1.0.0', installedAt: 1 })
  engine.double.start([entry(A)], [], owns)
  engine.double.say({
    type: 'state',
    torrents: [{
      ...snapshot({ handle: 1, magnet: `magnet:?xt=urn:btih:${A}` }),
      files: { pieceLength: 16_384, numPieces: 1, totalSize: 300, contentSize: 300, storageIndex: 1, files: [{ path: 'a.bin', size: 300, offset: 0, pad: false }] },
      status: { state: 3, paused: false, errorCode: 0, flags: 0 },
    }],
  })
  await connectPlugin(URI)
  return { asked, ripple: await fkn.rippleOf(URI) }
}

it('asks the plugin again in the tab that runs the engine, whichever tab it calls serveChanged in', async () => {
  store.set('ripple:plugin-switches', { [URI]: { serve: true } })
  const first = await openTab(true)
  await vi.waitFor(() => expect(first.asked).toEqual([A]))
  // where a person signed in to the plugin, for instance
  const second = await openTab(false)
  await second.ripple.serveChanged()
  await vi.waitFor(() => expect(first.asked).toEqual([A, A]))
  await first.ripple.serveChanged()
  await vi.waitFor(() => expect(first.asked).toEqual([A, A, A]))
  expect(second.asked).toEqual([])
})
