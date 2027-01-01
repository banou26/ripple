import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { userEvent } from '@vitest/browser/context'

import { IntlRoot } from '../../src/i18n'

const engine = vi.hoisted(() => ({
  double: undefined as unknown as import('../plugins/engine-double').EngineDouble,
  fresh: () => {},
}))

vi.mock('idb-keyval', async () => (await import('../plugins/engine-double')).memoryStore().module)
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  const { engineDouble } = await import('../plugins/engine-double')
  engine.fresh = () => { engine.double = engineDouble(real) }
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => engine.double.client }
})
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

const { default: Home } = await import('../../src/router/home')
const { LaunchBridge } = await import('../../src/router/index')
const { resetLaunchQueueForTests } = await import('../../src/router/launch-queue')

const torrentBytes = async () => new Uint8Array(await (await fetch(new URL('../../src/assets/sintel.torrent', import.meta.url))).arrayBuffer())
const dialog = () => document.querySelector<HTMLElement>('[aria-labelledby="add-torrent-title"]')

const PathBadge = () => {
  const { pathname } = useLocation()
  return <output data-testid="path">{pathname}</output>
}

const WatchStub = () => (
  <div>
    <h1>Watch</h1>
    <Link to="/">Back</Link>
  </div>
)

const SettingsStub = () => (
  <div>
    <h1>Settings</h1>
    <Link to="/">Back</Link>
  </div>
)

const mount = (initial: string) => render(
  <IntlRoot>
    <MemoryRouter initialEntries={[initial]}>
      <LaunchBridge/>
      <PathBadge/>
      <Link to="/watch">Go watch</Link>
      <Link to="/settings">Go settings</Link>
      <Routes>
        <Route path="/" element={<Home/>}/>
        <Route path="/watch" element={<WatchStub/>}/>
        <Route path="/settings" element={<SettingsStub/>}/>
      </Routes>
    </MemoryRouter>
  </IntlRoot>,
)

let launch: ((params: LaunchParams) => void | Promise<void>) | undefined

beforeEach(() => {
  engine.fresh()
  launch = undefined
  localStorage.setItem('ripple:add-dialog', '1')
  Object.defineProperty(window, 'launchQueue', {
    configurable: true,
    value: {
      setConsumer: (consumer: typeof launch) => { launch = consumer },
    },
  })
})

afterEach(() => {
  resetLaunchQueueForTests()
  localStorage.clear()
  delete (window as { launchQueue?: unknown }).launchQueue
})

it('navigates back to the library and opens the add dialog when a file arrives on /watch after Home unmounted', async () => {
  const screen = await mount('/')
  engine.double.start([])
  await expect.poll(() => launch).toBeDefined()

  await userEvent.click(screen.getByRole('link', { name: 'Go watch' }))
  await expect.poll(() => screen.getByTestId('path').element().textContent).toBe('/watch')

  const bytes = await torrentBytes()
  await launch!({
    targetURL: `${location.origin}/watch`,
    files: [{ getFile: async () => new File([bytes], 'sintel.torrent') } as FileSystemFileHandle],
  })

  await expect.poll(() => screen.getByTestId('path').element().textContent).toBe('/')
  await expect.poll(dialog).not.toBeNull()
  expect(dialog()!.textContent).toContain('Sintel')
  await screen.unmount()
})

it('keeps a file that arrives when Ripple opened directly at /watch before Home ever mounted', async () => {
  const screen = await mount('/watch')
  await expect.poll(() => launch).toBeDefined()

  const bytes = await torrentBytes()
  await launch!({
    targetURL: `${location.origin}/watch`,
    files: [{ getFile: async () => new File([bytes], 'sintel.torrent') } as FileSystemFileHandle],
  })

  await expect.poll(() => screen.getByTestId('path').element().textContent).toBe('/')
  engine.double.start([])
  await expect.poll(dialog).not.toBeNull()
  expect(dialog()!.textContent).toContain('Sintel')
  await screen.unmount()
})

it('navigates back to the library and opens the add dialog when a file arrives on /settings', async () => {
  const screen = await mount('/settings')
  await expect.poll(() => launch).toBeDefined()

  const bytes = await torrentBytes()
  await launch!({
    targetURL: `${location.origin}/settings`,
    files: [{ getFile: async () => new File([bytes], 'sintel.torrent') } as FileSystemFileHandle],
  })

  await expect.poll(() => screen.getByTestId('path').element().textContent).toBe('/')
  engine.double.start([])
  await expect.poll(dialog).not.toBeNull()
  expect(dialog()!.textContent).toContain('Sintel')
  await screen.unmount()
})

it('stays on /watch for a plain non-actionable launch', async () => {
  const screen = await mount('/watch')
  await expect.poll(() => launch).toBeDefined()

  await launch!({ targetURL: `${location.origin}/`, files: [] })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(screen.getByTestId('path').element().textContent).toBe('/watch')
  expect(dialog()).toBeNull()
  await screen.unmount()
})
