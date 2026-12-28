import type { NavigateFunction } from 'react-router-dom'

import type { Persisted, TorrentClient, TorrentSnapshot } from '../../src/torrent/client'

import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter, useNavigate } from 'react-router-dom'

/** The runner puts every test in a frame, which the hook reads as fkn.app's. */
const framed = { value: false }
vi.mock('../../src/utils/framed', () => ({ isFramed: () => framed.value }))

/** The client this page made, which none has until a page asks for one. */
const running = { client: null as TorrentClient | null }
vi.mock('../../src/torrent/client', async (actual) => ({ ...await actual<object>(), runningTorrentClient: () => running.client }))

/** Whether the page is reloading itself, which a real reload would end the test with. */
const reload = { going: false }
vi.mock('../../src/utils/reload', () => ({ reloadingPage: () => reload.going }))

const background = vi.hoisted(() => vi.fn(() => ({ status: 'ok', operations: ['backgroundRun'] })))
vi.mock('@fkn/lib/extension', async (actual) => ({ ...await actual<object>(), readExtensionHandshake: background }))

const { useLeavePrompt } = await import('../../src/router/leave-prompt')

/** A client that replays what it last said to each new listener, as the real one does. */
const engine = ({ owns = true }: { owns?: boolean } = {}) => {
  const heard = {
    state: new Set<(s: TorrentSnapshot[]) => void>(), list: new Set<(l: Persisted[]) => void>(), owns: new Set<(o: boolean) => void>(),
    error: new Set<(e: { message: string, fatal: boolean }) => void>(),
  }
  const last = { state: null as TorrentSnapshot[] | null, list: null as Persisted[] | null, owns, error: null as { message: string, fatal: boolean } | null }
  const on = <T, >(set: Set<(value: T) => void>, latest: () => T | null) => (cb: (value: T) => void) => {
    set.add(cb)
    const value = latest()
    if (value !== null) cb(value)
    return () => { set.delete(cb) }
  }
  const client = {
    onState: on(heard.state, () => last.state),
    onList: on(heard.list, () => last.list),
    onOwnership: on(heard.owns, () => last.owns),
    onWorkerError: on(heard.error, () => last.error),
  } as unknown as TorrentClient
  return {
    client,
    state: (...rows: TorrentSnapshot[]) => { last.state = rows; for (const cb of heard.state) cb(rows) },
    list: (...entries: Persisted[]) => { last.list = entries; for (const cb of heard.list) cb(entries) },
    owns: (owned: boolean) => { last.owns = owned; for (const cb of heard.owns) cb(owned) },
    stops: () => { last.error = { message: 'gone', fatal: true }; for (const cb of heard.error) cb(last.error) },
  }
}

const hash = (name: string) => name.repeat(40)
// libtorrent's state_t: 1 checking, 2 metadata, 3 downloading, 4 finished, 5 seeding
const snap = (name: string, status: object | null = {}, over: object = {}): TorrentSnapshot => ({
  handle: 1, magnet: `magnet:?xt=urn:btih:${hash(name)}`, files: null, status: status && { state: 3, paused: false, autoManaged: true, ...status },
  bitfield: null, recovery: null, userPaused: false, displayDownloadRate: 0, ...over,
} as unknown as TorrentSnapshot)
const entry = (name: string, over: Partial<Persisted> = {}): Persisted => ({ infoHash: hash(name), magnet: `magnet:?xt=urn:btih:${hash(name)}`, name, ...over } as Persisted)

const go = { to: null as NavigateFunction | null }
const Probe = () => {
  useLeavePrompt()
  const navigate = useNavigate()
  useEffect(() => { go.to = navigate }, [navigate])
  return null
}
const page = () => render(<MemoryRouter><Probe/></MemoryRouter>)

let add: ReturnType<typeof vi.spyOn>
let remove: ReturnType<typeof vi.spyOn>

/** The beforeunload listeners the hook holds now. */
const holding = () => {
  const of = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.filter(([type]) => type === 'beforeunload').map(([, listener]) => listener)
  const removed = of(remove)
  return of(add).filter((listener) => !removed.includes(listener)) as ((event: Event) => void)[]
}

beforeEach(() => {
  background.mockReset()
  framed.value = false
  running.client = null
  reload.going = false
  add = vi.spyOn(window, 'addEventListener')
  remove = vi.spyOn(window, 'removeEventListener')
})

afterEach(() => { vi.restoreAllMocks() })

describe('the prompt before the tab closes', () => {
  it('asks while a torrent the person added downloads, and lets go of its listener once none does', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a'), snap('b', { state: 5 }))
    await page()
    await expect.poll(holding).toHaveLength(1)
    const leaving = new Event('beforeunload', { cancelable: true })
    holding()[0]!(leaving)
    expect(leaving.defaultPrevented, 'the browser is asked to confirm').toBe(true)

    tab.state(snap('a', { state: 5 }))
    await expect.poll(holding).toHaveLength(0)
    tab.state(snap('a', {}, { recovery: { reason: 'stalled', attempt: 1, retryAt: 0 } }))
    await expect.poll(holding, { message: 'a download waiting out a retry still downloads' }).toHaveLength(1)
    tab.state(snap('a', { state: 5 }))
    await expect.poll(holding).toHaveLength(0)
    tab.state(snap('a', null))
    await expect.poll(holding, { message: 'a magnet still finding its files downloads' }).toHaveLength(1)
  })

  it('does not ask for seeding, stopped or checking torrents', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a', { state: 5 }), snap('b', { state: 5, paused: true }), snap('c', { paused: true }, { userPaused: true }), snap('d', { state: 1 }))
    await page()
    expect(holding()).toHaveLength(0)
  })

  it('asks while a torrent the person added waits its turn in the queue', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a', { paused: true }), snap('b', { state: 5 }))
    await page()
    await expect.poll(holding, { message: 'one past the limit on active downloads' }).toHaveLength(1)
    const leaving = new Event('beforeunload', { cancelable: true })
    holding()[0]!(leaving)
    expect(leaving.defaultPrevented, 'the browser is asked to confirm').toBe(true)

    tab.state(snap('b', { state: 5 }))
    await expect.poll(holding).toHaveLength(0)
    tab.state(snap('a', { state: 2, paused: true }), snap('b', { state: 5 }))
    await expect.poll(holding, { message: 'a new magnet before the queue starts it' }).toHaveLength(1)
    tab.state(snap('b', { state: 5 }))
    await expect.poll(holding).toHaveLength(0)
    tab.state(snap('a', { paused: true, autoManaged: false }, { waitsForWifi: true }))
    await expect.poll(holding, { message: 'one that goes on by itself on Wi-Fi' }).toHaveLength(1)
  })

  it('does not ask for a queued torrent the person stopped, whether or not the engine has applied it yet', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a', { paused: true, autoManaged: false }, { userPaused: true }))
    await page()
    expect(holding(), 'stopped, the engine took it out of the queue').toHaveLength(0)
    tab.state(snap('a', { paused: true }))
    await expect.poll(holding).toHaveLength(1)
    tab.state(snap('a', { paused: true }, { userPaused: true }))
    await expect.poll(holding, { message: 'stopped, the queue still holding it' }).toHaveLength(0)
  })

  it('does not ask for a finished torrent the queue holds', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a', { paused: true }))
    await page()
    await expect.poll(holding).toHaveLength(1)
    tab.state(snap('a', { state: 5, paused: true }), snap('b', { state: 4, paused: true }))
    await expect.poll(holding).toHaveLength(0)
  })

  it('does not ask for a queued temporary torrent', async () => {
    const tab = engine()
    running.client = tab.client
    tab.list(entry('a', { ephemeral: true }))
    tab.state(snap('a', { paused: true }))
    await page()
    expect(holding()).toHaveLength(0)
    tab.list(entry('a'))
    await expect.poll(holding, { message: 'once added for good, it counts' }).toHaveLength(1)
  })

  it('does not ask for a temporary torrent, which the person did not add', async () => {
    const tab = engine()
    running.client = tab.client
    tab.list(entry('a', { ephemeral: true }), entry('b'))
    tab.state(snap('a'), snap('b', { state: 5 }))
    await page()
    tab.owns(true)
    expect(holding()).toHaveLength(0)
    tab.list(entry('a'), entry('b'))
    await expect.poll(holding, { message: 'once added for good, it counts' }).toHaveLength(1)
  })

  it('tells FKN on Android about temporary downloads without asking on a real close', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16)')
    const tab = engine()
    running.client = tab.client
    // The worker can report a temporary download before the library entry arrives.
    tab.state(snap('a', {}, { ephemeral: true }))
    await page()
    const busy = () => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    await expect.poll(busy).toBe(true)
    const confirmsClose = () => {
      const preventDefault = vi.fn()
      holding()[0]?.({ isTrusted: true, preventDefault } as unknown as Event)
      return preventDefault.mock.calls.length > 0
    }
    expect(confirmsClose()).toBe(false)
    tab.list(entry('a', { ephemeral: true }))
    tab.state(snap('a'), snap('b'))
    await expect.poll(confirmsClose, { message: 'a regular download still needs confirmation' }).toBe(true)
    tab.state(snap('a'))
    await expect.poll(confirmsClose).toBe(false)
    reload.going = true
    expect(busy()).toBe(false)
    reload.going = false

    tab.state(snap('a', { paused: true, autoManaged: false }))
    await expect.poll(busy, { message: 'the player left this temporary download parked' }).toBe(false)
    tab.state(snap('a', { paused: true, autoManaged: false }, { waitsForWifi: true }))
    await expect.poll(busy).toBe(true)
    tab.state(snap('a', {}, { userPaused: true }))
    await expect.poll(busy).toBe(false)
    tab.state(snap('a', { paused: true, autoManaged: true }))
    await expect.poll(busy, { message: 'the download will start when its turn comes' }).toBe(true)
    tab.state(snap('a', { state: 5 }))
    await expect.poll(holding).toHaveLength(0)
  })

  it('leaves a temporary download alone on Android without background support', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16)')
    background.mockReturnValue({ status: 'ok', operations: [] })
    const tab = engine()
    running.client = tab.client
    tab.list(entry('a', { ephemeral: true }))
    tab.state(snap('a'))
    await page()
    expect(holding()).toHaveLength(0)
    tab.state(snap('a'), snap('b'))
    await expect.poll(holding).toHaveLength(1)
  })

  it('asks only in the tab that runs the engine, whose closing stops it', async () => {
    const tab = engine({ owns: false })
    running.client = tab.client
    tab.state(snap('a'))
    await page()
    expect(holding()).toHaveLength(0)
    tab.owns(true)
    await expect.poll(holding, { message: 'this tab took the engine over' }).toHaveLength(1)
  })

  it('holds on whichever page made the client, once one has', async () => {
    const tab = engine()
    tab.state(snap('a'))
    await page()
    expect(holding(), 'no page asked for the engine yet').toHaveLength(0)
    running.client = tab.client
    go.to!('/watch')
    await expect.poll(holding).toHaveLength(1)
  })

  it('lets the page reload itself, which stops nothing for good', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a'))
    await page()
    await expect.poll(holding).toHaveLength(1)
    reload.going = true
    const reloading = new Event('beforeunload', { cancelable: true })
    holding()[0]!(reloading)
    expect(reloading.defaultPrevented).toBe(false)
  })

  it('lets go once the engine stops, until another starts downloading', async () => {
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a'))
    await page()
    await expect.poll(holding).toHaveLength(1)
    tab.stops()
    await expect.poll(holding).toHaveLength(0)
    tab.state(snap('a'))
    await expect.poll(holding, { message: 'the engine that took over downloads it again' }).toHaveLength(1)
  })

  it('does not ask inside a frame', async () => {
    framed.value = true
    const tab = engine()
    running.client = tab.client
    tab.state(snap('a'))
    await page()
    expect(holding()).toHaveLength(0)
  })
})

it('asks again when the background page goes away, including after a navigation', async () => {
  const { announceStandby } = await import('../../src/torrent/background')
  const tab = engine()
  running.client = tab.client
  tab.state(snap('a'))
  await page()
  await expect.poll(holding).toHaveLength(1)
  const stop = announceStandby()
  try {
    await expect.poll(holding).toHaveLength(0)
    go.to?.('/settings')
    await expect.poll(holding).toHaveLength(0)
  } finally {
    stop()
  }
  await expect.poll(holding).toHaveLength(1)
})
