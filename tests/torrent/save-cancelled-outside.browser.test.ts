import type { TorrentClient } from '../../src/torrent/client'

import { afterEach, expect, it } from 'vitest'

import { isSaveCancelled, saveTorrentEntriesAsZipToDisk, saveTorrentFileToDisk } from '../../src/torrent/save-file'
import { pageWorkRunning } from '../../src/utils/page-work'

/*
 * A save shows in the browser's own list of downloads, where a person can cancel it. The page hears of that from the
 * worker, and a save that waits for pieces, with the connection gone for hours, has no write to hear it by.
 */

/** A worker that answers `stream-open` the way sw.js does, and lets the test cancel the download as the browser would. */
const fakeWorker = () => {
  const browser = { cancel: () => {} }
  const worker = {
    postMessage: (data: { type: string }, transfer?: Transferable[]) => {
      if (data.type !== 'stream-open') return
      const port = transfer![0] as MessagePort
      browser.cancel = () => port.postMessage({ type: 'cancel' })
      port.onmessage = (event) => { if (event.data?.type === 'chunk') port.postMessage({ type: 'pull' }) }
      port.postMessage({ type: 'stream-ready' })
      port.postMessage({ type: 'pull' })
    },
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ active: worker }), controller: worker, addEventListener: () => {}, removeEventListener: () => {} },
  })
  return browser
}
afterEach(() => { delete (navigator as unknown as Record<string, unknown>).serviceWorker })

const FILE = { index: 0, path: 'Pack/a.bin', size: 4 }

it.each([
  ['file', (client: TorrentClient) => saveTorrentFileToDisk(client, 1, FILE.index, FILE.path, FILE.size)],
  ['zip', (client: TorrentClient) => saveTorrentEntriesAsZipToDisk(client, 1, 'Pack', [FILE])],
])('ends a %s that waits for its pieces once the browser\'s own list cancels it', async (_, save) => {
  const browser = fakeWorker()
  // its pieces never come
  let read: AbortSignal | undefined
  const client = {
    onEngineReset: () => () => {},
    onState: (listener: (torrents: unknown[]) => void) => { listener([{ handle: 1, magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`, files: {} }]); return () => {} },
    read: (...args: unknown[]) => { read = args[6] as AbortSignal; return new Promise(() => {}) },
  } as unknown as TorrentClient

  let ended = 'waits'
  void save(client).then(() => { ended = 'saved' }, (error: unknown) => { ended = isSaveCancelled(error) ? 'cancelled' : 'failed' })
  await expect.poll(() => read, { timeout: 5_000 }).toBeTruthy()
  expect(ended).toBe('waits')

  browser.cancel()
  await expect.poll(() => ended, { timeout: 3_000 }).toBe('cancelled')
  expect(read!.aborted, 'the engine goes on fetching for it').toBe(true)
  expect(await pageWorkRunning(), 'an update waits for it for ever').toBe(false)
}, 20_000)
