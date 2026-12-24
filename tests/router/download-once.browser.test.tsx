import type { ComponentProps } from 'react'

import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { fasterWaits } from '../faster-waits'

fasterWaits()

/**
 * A link opened as its own page starts its save by itself, once per tab: Ripple's update reloads a page left open, and
 * a browser restores its tabs, with nobody there.
 *
 * A new document of the same tab is a second instance of the page's module here: whatever the module kept in memory is
 * gone, and what the tab keeps (session storage) stays.
 */
const HASH = 'a'.repeat(40)
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Pack`
const MiB = 1 << 20

/** Each save the page started, and whether the next one runs until it is cancelled. */
const saves = { started: [] as string[], runs: false }
vi.mock('../../src/torrent/save-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/save-file')>()),
  saveTorrentFileToDisk: (_client: unknown, _handle: number, _index: number, path: string, _size: number, _progress: unknown, { signal }: { signal: AbortSignal }) => {
    saves.started.push(path)
    return saves.runs
      ? new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      : Promise.resolve()
  },
}))

const reloads = { count: 0 }
vi.mock('../../src/utils/reload', () => ({ reloadPage: () => { reloads.count++ }, reloadingPage: () => false }))
// the runner puts every test in a frame, and the page a link opens is not in one
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('@fkn/lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fkn/lib')>()), shell: { onUpdateTaken: () => () => {}, setIdle: () => {} },
}))
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => null }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

const methods: Record<string, unknown> = {
  newViewerId: () => 'page',
  onList: (cb: (list: Persisted[]) => void) => {
    cb([{ infoHash: HASH, magnet: MAGNET, savePath: '/cache/' + HASH, addedAt: 1, started: true, paused: false, ephemeral: true }])
    return () => {}
  },
  onState: (cb: (rows: TorrentSnapshot[]) => void) => {
    cb([{
      handle: 1, magnet: MAGNET, status: { numPeers: 3 }, bitfield: null, recovery: null, userPaused: false, displayDownloadRate: 0,
      files: {
        storageIndex: 1, pieceLength: MiB, numPieces: 30, totalSize: 30 * MiB, contentSize: 30 * MiB,
        files: [1, 2, 3].map((n) => ({ path: `Pack/E0${n}.mkv`, offset: (n - 1) * 10 * MiB, size: 10 * MiB, pad: false })),
      },
    } as unknown as TorrentSnapshot])
    return () => {}
  },
}
const client = new Proxy({}, {
  get: (_, key: string) => methods[key] ??= key.startsWith('on') ? () => () => {} : () => Promise.resolve(),
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))

const { useRippleUpdate } = await import('../../src/utils/use-ripple-update')
const { default: Page } = await import('../../src/router/download')
// @ts-expect-error the same file as a module of its own, as the next document runs it
const { default: NextPage } = await import('../../src/router/download?next') as { default: typeof Page }

/** The page's service worker: it controls the page, and `installs` has a newer one waiting beside it. */
const serviceWorker = () => {
  const heard = { container: new Set<() => void>(), found: new Set<() => void>() }
  const registration = {
    waiting: null as unknown, installing: null as unknown, update: async () => {},
    addEventListener: (_: string, cb: () => void) => { heard.found.add(cb) },
  }
  const container = {
    controller: {}, ready: Promise.resolve(registration), getRegistration: async () => registration,
    addEventListener: (_: string, cb: () => void) => { heard.container.add(cb) },
    removeEventListener: (_: string, cb: () => void) => { heard.container.delete(cb) },
  }
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
  return {
    installs: () => {
      let installed = () => {}
      const worker = {
        addEventListener: (_: string, cb: () => void) => { installed = cb },
        // it takes over once the page asks it to
        postMessage: () => { registration.waiting = null; for (const cb of [...heard.container]) cb() },
      }
      registration.installing = worker
      for (const cb of heard.found) cb()
      registration.installing = null
      registration.waiting = worker
      installed()
    },
  }
}

/** The gate as mount.tsx holds it around every page, past the ten seconds that count as the same page load. */
const TIMING = { adoptWindowMs: 0, takeWaitMs: 300, recheckMs: 20 }
const Tab = ({ page: Shown, ...props }: { page: typeof Page } & ComponentProps<typeof Page>) => {
  useRippleUpdate(TIMING)
  return <Shown {...props}/>
}

const open = (page: typeof Page, link: string) => render(
  <IntlRoot><MemoryRouter>
    <Tab page={page} magnet={MAGNET} selection={{ kind: 'single', index: 2 }} linked={{}} link={link}/>
  </MemoryRouter></IntlRoot>,
)

const address = location.pathname + location.search + location.hash
const selfOf = Object.getOwnPropertyDescriptor(window, 'self')!
beforeAll(() => {
  history.replaceState(null, '', '/download#m=abc')
  Object.defineProperty(window, 'self', { configurable: true, value: window.top })
})
afterAll(() => {
  history.replaceState(null, '', address)
  Object.defineProperty(window, 'self', selfOf)
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
})
beforeEach(() => {
  saves.started = []
  saves.runs = false
  reloads.count = 0
})
afterEach(() => { sessionStorage.clear() })

// the page waits 2 s before it starts a save by itself
const longEnough = () => new Promise((resolve) => setTimeout(resolve, 3_500))

it('saves the file of a link once, and not again on the way back from the library', async () => {
  serviceWorker()
  const first = await open(Page, 'back')
  await expect.poll(() => saves.started, { timeout: 5_000 }).toEqual(['Pack/E03.mkv'])
  await expect.element(first.getByText('Saved E03.mkv')).toBeInTheDocument()

  await first.unmount()
  await open(Page, 'back')
  await longEnough()
  expect(saves.started).toEqual(['Pack/E03.mkv'])
}, 20_000)

it.each([
  ['a finished save', false],
  ['a save the person cancelled', true],
])('does not save it again when Ripple updates itself in the open tab, after %s', async (which, cancelled) => {
  saves.runs = cancelled
  const worker = serviceWorker()
  const first = await open(Page, which)
  await expect.poll(() => saves.started, { timeout: 5_000 }).toEqual(['Pack/E03.mkv'])
  if (cancelled) await first.getByRole('button', { name: 'Cancel' }).click()
  await expect.element(first.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()

  // a new version goes live, and nobody touches the page
  worker.installs()
  await expect.poll(() => reloads.count, { message: 'the page never reloaded, which proves nothing' }).toBe(1)
  await first.unmount()
  serviceWorker()
  await open(NextPage, which)
  await longEnough()
  expect(saves.started, 'the same file was saved again by itself').toEqual(['Pack/E03.mkv'])
}, 20_000)
