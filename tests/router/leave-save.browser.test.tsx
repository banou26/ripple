import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'

/**
 * A film being saved sits in the browser's own list of downloads, and ends with the tab that sends it. So the browser
 * asks before the tab closes, whether the torrent is the person's own or only the page's.
 */
const HASH = 'a'.repeat(40)
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Film`
const MiB = 1 << 20
const SIZE = 4_000 * MiB

/** Whether the library has the torrent as the page's own, which it has unless the person added it. */
const listed = { ephemeral: true }

const methods: Record<string, unknown> = {
  newViewerId: () => 'page',
  onOwnership: (cb: (runs: boolean) => void) => { cb(true); return () => {} },
  onList: (cb: (list: Persisted[]) => void) => {
    cb([{ infoHash: HASH, magnet: MAGNET, savePath: '/cache/' + HASH, addedAt: 1, started: true, paused: false, ephemeral: listed.ephemeral }])
    return () => {}
  },
  onState: (cb: (rows: TorrentSnapshot[]) => void) => {
    cb([{
      handle: 1, magnet: MAGNET, bitfield: null, recovery: null, userPaused: false, displayDownloadRate: 1_000_000,
      status: { state: 3, paused: false, autoManaged: true, numPeers: 3, progress: 0.3, totalDone: 1_200 * MiB },
      files: { storageIndex: 1, pieceLength: MiB, numPieces: 4_000, totalSize: SIZE, contentSize: SIZE, files: [{ path: 'Film.mkv', offset: 0, size: SIZE, pad: false }] },
    } as unknown as TorrentSnapshot])
    return () => {}
  },
  // the swarm has not sent the next 8 MiB yet
  read: () => new Promise(() => {}),
}
const client = new Proxy({}, {
  get: (_, key: string) => methods[key] ??= key.startsWith('on') ? () => () => {} : () => Promise.resolve(),
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))
// the runner puts every test in a frame, whose closing is never asked about
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => null }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

const { useLeavePrompt } = await import('../../src/router/leave-prompt')
const { pageWorkRunning } = await import('../../src/utils/page-work')
const { default: Page } = await import('../../src/router/download')

/** As router/index.tsx holds the prompt around every page. */
const Pages = () => {
  useLeavePrompt()
  return <Page magnet={MAGNET} selection={{ kind: 'all' }} linked={{}} link="film"/>
}

/** A service worker that takes the save, as sw.js does, so the browser's list has it. */
const saving = { taken: 0 }
beforeEach(() => {
  saving.taken = 0
  const worker = {
    postMessage: (data: { type: string }, transfer?: Transferable[]) => {
      if (data.type !== 'stream-open') return
      const port = transfer![0] as MessagePort
      port.onmessage = () => {}
      port.postMessage({ type: 'stream-ready' })
      port.postMessage({ type: 'pull' })
      saving.taken++
    },
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ active: worker }), controller: worker, addEventListener: () => {}, removeEventListener: () => {} },
  })
})
afterEach(() => { delete (navigator as unknown as Record<string, unknown>).serviceWorker })

/** Whether the browser is asked to confirm the close. */
const asks = () => {
  const closing = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(closing)
  return closing.defaultPrevented
}

it.each([
  ['a torrent the person added', false],
  ['the film a link names', true],
])('asks before the tab closes while the browser is still saving %s', async (_, ephemeral) => {
  listed.ephemeral = ephemeral
  const screen = await render(<IntlRoot><MemoryRouter><Pages/></MemoryRouter></IntlRoot>)
  await screen.getByRole('button', { name: 'Download', exact: true }).click()
  await expect.element(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  await expect.poll(() => saving.taken).toBe(1)
  expect(await pageWorkRunning(), 'no save runs, so this proves nothing').toBe(true)

  expect(asks(), 'the tab closes at once, and the save with it').toBe(true)
})

it('asks no more once that save has ended', async () => {
  listed.ephemeral = true
  const screen = await render(<IntlRoot><MemoryRouter><Pages/></MemoryRouter></IntlRoot>)
  await screen.getByRole('button', { name: 'Download', exact: true }).click()
  await screen.getByRole('button', { name: 'Cancel' }).click()
  await expect.element(screen.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()
  expect(asks()).toBe(false)
})
