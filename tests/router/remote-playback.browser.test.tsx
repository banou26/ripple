import type { PlayerTorrent } from '../../src/torrent/use-player-torrent'

import './local-player'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

const FILE = { path: 'Film/Clip.mkv', size: 1_000_000, offset: 0 }

const torrent = (): PlayerTorrent => ({
  snapshot: {
    handle: 1,
    magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    files: { storageIndex: 0, pieceLength: 1 << 20, numPieces: 1, totalSize: FILE.size, files: [FILE] },
    status: { numPeers: 2, numSeeds: 1, uploadRate: 0 },
    bitfield: null,
    recovery: null,
    userPaused: false,
    displayDownloadRate: 0,
  },
  engineError: null,
  fileIndex: 0,
  read: async () => new Uint8Array(0),
  readQuiet: async () => new Uint8Array(0),
} as unknown as PlayerTorrent)

vi.mock('../../src/torrent/use-player-torrent', () => ({
  usePlayerTorrent: () => torrent(),
}))
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('../../src/torrent/use-reachability', () => ({ useReachability: () => null, useEngineTransport: () => null }))
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => null }))

type FakeRemote = EventTarget & {
  state: 'disconnected' | 'connecting' | 'connected'
  watchAvailability: ReturnType<typeof vi.fn>
  cancelWatchAvailability: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  fireAvailability: (available: boolean) => void
  setState: (next: 'disconnected' | 'connecting' | 'connected') => void
}

const createFakeRemote = (opts: { watchError?: string, promptError?: string } = {}): FakeRemote => {
  const listeners: ((available: boolean) => void)[] = []
  let nextId = 41
  const target = new EventTarget() as FakeRemote
  target.state = 'disconnected'
  target.watchAvailability = vi.fn(async (cb: (available: boolean) => void) => {
    if (opts.watchError) throw new DOMException('unsupported', opts.watchError)
    listeners.push(cb)
    return ++nextId
  })
  target.cancelWatchAvailability = vi.fn(async () => {})
  target.prompt = vi.fn(async () => {
    if (opts.promptError) throw new DOMException('failed', opts.promptError)
  })
  target.fireAvailability = (available: boolean) => {
    for (const cb of listeners) cb(available)
  }
  target.setState = (next) => {
    target.state = next
    target.dispatchEvent(new Event(next === 'connected' ? 'connect' : next === 'connecting' ? 'connecting' : 'disconnect'))
  }
  return target
}

const containers: HTMLElement[] = []
const mount = async () => {
  const { default: Embed } = await import('../../src/router/embed')
  const { IntlRoot } = await import('../../src/i18n')
  const container = document.createElement('div')
  container.style.cssText = 'width: 1280px; height: 720px;'
  document.body.append(container)
  containers.push(container)
  return render(
    <IntlRoot>
      <MemoryRouter initialEntries={['/watch?magnet=bWFnbmV0Og==']}>
        <Embed />
      </MemoryRouter>
    </IntlRoot>,
    { container },
  )
}

const originalRemote = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'remote')
const originalDisable = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'disableRemotePlayback')

describe('remote playback casting', () => {
  beforeEach(() => {
    localStorage.setItem('ripple:player', 'local')
  })

  afterEach(() => {
    while (containers.length) containers.pop()!.remove()
    localStorage.removeItem('ripple:player')
    if (originalRemote) Object.defineProperty(HTMLVideoElement.prototype, 'remote', originalRemote)
    else Reflect.deleteProperty(HTMLVideoElement.prototype, 'remote')
    if (originalDisable) Object.defineProperty(HTMLVideoElement.prototype, 'disableRemotePlayback', originalDisable)
    else Reflect.deleteProperty(HTMLVideoElement.prototype, 'disableRemotePlayback')
  })

  it('stays hidden when remote playback is absent or disabled on ManagedMediaSource', async () => {
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => undefined })
    const first = await mount()
    await new Promise((r) => setTimeout(r, 30))
    expect(first.container.querySelector('[data-testid="remote-playback"]')).toBeNull()
    first.unmount()

    const fake = createFakeRemote()
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => fake })
    Object.defineProperty(HTMLVideoElement.prototype, 'disableRemotePlayback', { configurable: true, get: () => true })
    const second = await mount()
    fake.fireAvailability(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(second.container.querySelector('[data-testid="remote-playback"]')).toBeNull()
    // @videojs/core attaches its own watchAvailability listener without checking disableRemotePlayback;
    // our hook must not add a second one when disabled.
    expect(fake.watchAvailability.mock.calls.length).toBeLessThanOrEqual(1)
    second.unmount()
  })

  it('shows when available, prompts on click, reflects state, and cancels availability watch on unmount', async () => {
    const fake = createFakeRemote()
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => fake })
    Object.defineProperty(HTMLVideoElement.prototype, 'disableRemotePlayback', { configurable: true, get: () => false })
    const screen = await mount()
    // @videojs/core registers one listener and useRemotePlayback registers its own.
    await expect.poll(() => fake.watchAvailability.mock.calls.length).toBe(2)
    expect(screen.container.querySelector('[data-testid="remote-playback"]')).toBeNull()

    fake.fireAvailability(true)
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).not.toBeNull()
    const button = screen.container.querySelector<HTMLButtonElement>('[data-testid="remote-playback"]')!
    expect(button.getAttribute('data-state')).toBe('disconnected')
    expect(button.getAttribute('aria-pressed')).toBe('false')

    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    const stopPropagation = vi.spyOn(space, 'stopPropagation')
    button.dispatchEvent(space)
    expect(stopPropagation).toHaveBeenCalled()

    button.click()
    expect(fake.prompt).toHaveBeenCalledTimes(1)

    fake.setState('connecting')
    await expect.poll(() => button.getAttribute('data-state')).toBe('connecting')
    expect(button.getAttribute('aria-label')).toBe('Connecting…')

    fake.setState('connected')
    await expect.poll(() => button.getAttribute('data-state')).toBe('connected')
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(button.getAttribute('aria-label')).toBe('Casting')

    fake.setState('disconnected')
    fake.fireAvailability(false)
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).toBeNull()

    screen.unmount()
    await expect.poll(() => fake.cancelWatchAvailability.mock.calls.some((args) => args.length === 1 && typeof args[0] === 'number')).toBe(true)
  })

  it('falls back to visible on NotSupportedError from watchAvailability and hides on NotSupportedError or InvalidStateError from prompt', async () => {
    const fake = createFakeRemote({ watchError: 'NotSupportedError', promptError: 'NotSupportedError' })
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => fake })
    Object.defineProperty(HTMLVideoElement.prototype, 'disableRemotePlayback', { configurable: true, get: () => false })
    const screen = await mount()
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).not.toBeNull()

    screen.container.querySelector<HTMLButtonElement>('[data-testid="remote-playback"]')!.click()
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).toBeNull()
    screen.unmount()

    const invalid = createFakeRemote({ watchError: 'NotSupportedError', promptError: 'InvalidStateError' })
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => invalid })
    const screen2 = await mount()
    await expect.poll(() => screen2.container.querySelector('[data-testid="remote-playback"]')).not.toBeNull()
    screen2.container.querySelector<HTMLButtonElement>('[data-testid="remote-playback"]')!.click()
    await expect.poll(() => screen2.container.querySelector('[data-testid="remote-playback"]')).toBeNull()
    screen2.unmount()
  })

  it('hides dynamically if disableRemotePlayback flips to true after becoming available', async () => {
    let disabled = false
    const fake = createFakeRemote()
    Object.defineProperty(HTMLVideoElement.prototype, 'remote', { configurable: true, get: () => fake })
    Object.defineProperty(HTMLVideoElement.prototype, 'disableRemotePlayback', { configurable: true, get: () => disabled })
    const screen = await mount()
    await expect.poll(() => fake.watchAvailability.mock.calls.length).toBe(2)
    fake.fireAvailability(true)
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).not.toBeNull()
    disabled = true
    fake.fireAvailability(true)
    await expect.poll(() => screen.container.querySelector('[data-testid="remote-playback"]')).toBeNull()
    screen.unmount()
  })
})
