import { userEvent } from '@vitest/browser/context'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'

const mocks = vi.hoisted(() => ({
  storage: { usedBytes: 1_000_000_000, limitBytes: 10_000_000_000 } as { usedBytes: number, limitBytes: number } | null,
  persist: {
    persisted: false,
    permission: 'prompt',
    attempted: false,
    granted: null,
    quotaBefore: null,
    quotaAfter: null,
    refreshKey: 0,
    request: vi.fn(async () => {}),
  } as {
    persisted: boolean
    permission: PermissionState
    attempted: boolean
    granted: boolean | null
    quotaBefore: number | null
    quotaAfter: number | null
    refreshKey: number
    request: ReturnType<typeof vi.fn<() => Promise<void>>>
  },
  folder: {
    supported: true,
    folder: null,
    permitted: false,
    folders: [],
    waiting: false,
    asks: [],
    pick: vi.fn(async () => true),
    allow: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  } as {
    supported: boolean
    folder: { name: string } | null
    permitted: boolean
    folders: FileSystemDirectoryHandle[]
    waiting: boolean
    asks: never[]
    pick: ReturnType<typeof vi.fn<() => Promise<boolean>>>
    allow: ReturnType<typeof vi.fn<() => Promise<void>>>
    clear: ReturnType<typeof vi.fn<() => Promise<void>>>
  },
  reachable: {
    listening: {},
    listenFailed: [],
    inbound: 0,
    inboundByTransport: {},
    lastInbound: null,
    port: 41000,
    portOpen: true,
    listeners: [
      { transport: 'udp', port: 41000, up: true, healing: false, attempts: 0 },
      { transport: 'tcp', port: 41000, up: true, healing: false, attempts: 0 },
    ],
  } as import('../../src/torrent/client').Reachability | null,
  transport: 'relay' as import('../../src/torrent/vpn-config').EngineTransport | null,
  account: { ready: true, info: null } as { ready: boolean, info: { id: string, email?: string } | null },
  measure: vi.fn(),
  connect: vi.fn(async () => {}),
}))

vi.mock('@fkn/lib', () => ({ connect: mocks.connect }))
vi.mock('../../src/torrent/use-storage-usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/use-storage-usage')>()),
  useStorageUsage: () => mocks.storage,
}))
vi.mock('../../src/torrent/use-persistent-storage', () => ({ usePersistentStorage: () => mocks.persist }))
vi.mock('../../src/torrent/use-folder', () => ({ useFolder: () => mocks.folder }))
vi.mock('../../src/torrent/use-reachability', () => ({
  useReachability: () => mocks.reachable,
  useEngineTransport: () => mocks.transport,
}))
vi.mock('../../src/torrent/use-account', () => ({ useAccount: () => mocks.account }))
vi.mock('../../src/torrent/setup-check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/setup-check')>()),
  measureConnectionSpeed: (...args: unknown[]) => mocks.measure(...args),
}))

const { SetupCheckOffer } = await import('../../src/components/setup-check-offer')
const { SetupCheckDialog } = await import('../../src/components/setup-check-dialog')

beforeEach(() => {
  mocks.storage = { usedBytes: 1_000_000_000, limitBytes: 10_000_000_000 }
  mocks.persist = {
    persisted: false,
    permission: 'prompt',
    attempted: false,
    granted: null,
    quotaBefore: null,
    quotaAfter: null,
    refreshKey: 0,
    request: vi.fn(async () => {}),
  }
  mocks.folder = {
    supported: true,
    folder: null,
    permitted: false,
    folders: [],
    waiting: false,
    asks: [],
    pick: vi.fn(async () => true),
    allow: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
  }
  mocks.reachable = {
    listening: {},
    listenFailed: [],
    inbound: 0,
    inboundByTransport: {},
    lastInbound: null,
    port: 41000,
    portOpen: true,
    listeners: [
      { transport: 'udp', port: 41000, up: true, healing: false, attempts: 0 },
      { transport: 'tcp', port: 41000, up: true, healing: false, attempts: 0 },
    ],
  }
  mocks.transport = 'relay'
  mocks.account = { ready: true, info: null }
  mocks.measure.mockReset()
  mocks.connect.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

it('renders the compact first-run offer without .sample or .torrent classes', async () => {
  const onRun = vi.fn()
  const onDismiss = vi.fn()
  const { container } = await render(<IntlRoot><SetupCheckOffer onRun={onRun} onDismiss={onDismiss}/></IntlRoot>)
  expect(container.querySelector('.setup-check')).not.toBeNull()
  expect(container.querySelector('.sample')).toBeNull()
  expect(container.querySelector('.torrent')).toBeNull()
  expect(container.querySelector('.storage-warning')).toBeNull()

  await userEvent.click(container.querySelectorAll('button')[0]!)
  await userEvent.click(container.querySelectorAll('button')[1]!)
  expect(onRun).toHaveBeenCalledTimes(1)
  expect(onDismiss).toHaveBeenCalledTimes(1)
})

it('renders storage, inbound, and speed rows and reruns when requested', async () => {
  mocks.measure
    .mockResolvedValueOnce({ status: 'ok', bytesPerSecond: 12_500_000, latencyMs: 38, bytes: 2_000_000 })
    .mockResolvedValueOnce({ status: 'offline' })
  const onClose = vi.fn()
  const screen = await render(<IntlRoot><SetupCheckDialog onClose={onClose}/></IntlRoot>)

  await expect.element(screen.getByRole('heading', { name: 'System check' })).toBeVisible()
  await expect.poll(() => document.body.textContent).toContain(':41000 · TCP + UDP')
  await expect.poll(() => document.body.textContent).toContain('38 ms')

  await userEvent.click(screen.getByRole('button', { name: 'Ask for more room' }))
  expect(mocks.persist.request).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getByRole('button', { name: 'Choose folder' }))
  expect(mocks.folder.pick).toHaveBeenCalledTimes(1)

  await userEvent.click(screen.getByRole('button', { name: 'Run again' }))
  await expect.poll(() => document.body.textContent).toContain('Offline')
  expect(mocks.measure).toHaveBeenCalledTimes(2)

  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  await screen.unmount()
})

it('offers Sign in to FKN when TCP inbound is account-gated and handles unavailable speed probe', async () => {
  mocks.reachable = {
    listening: {},
    listenFailed: [],
    inbound: 0,
    inboundByTransport: {},
    lastInbound: null,
    port: 41000,
    portOpen: true,
    listeners: [{ transport: 'udp', port: 41000, up: true, healing: false, attempts: 0, authRequired: true }],
  }
  mocks.measure.mockResolvedValueOnce({ status: 'error' })
  const screen = await render(<IntlRoot><SetupCheckDialog onClose={() => {}}/></IntlRoot>)

  await expect.poll(() => document.body.textContent).toContain(':41000 · UDP only')
  await expect.poll(() => document.body.textContent).toContain('Unavailable')
  await userEvent.click(screen.getByRole('button', { name: 'Sign in to FKN' }))
  expect(mocks.connect).toHaveBeenCalledTimes(1)
  await screen.unmount()
})
