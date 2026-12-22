// Two Ripple tabs in a window where the browser refuses storage, as a private Firefox window does.
import type { TorrentClient } from '../../src/torrent/client'

import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import { destroyTorrentClient } from '../../src/torrent/client'
import { default as Home } from '../../src/router/home'

vi.mock('@fkn/lib', async (importOriginal) => ({ ...(await importOriginal<typeof import('@fkn/lib')>()), relayWorker: async () => {} }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

type Client = { getTorrentClient: () => TorrentClient, destroyTorrentClient: () => void }
// the client module a second time, with its own state: what another tab runs. The lock and the channels between the two
// are the browser's own
const firstTab = await import('../../src/torrent/client?tab=first' as '../../src/torrent/client') as Client

/** An engine that finds storage refused: it says so, and nothing after it. */
class Engine extends EventTarget {
  static started: Engine[] = []
  constructor () { super(); Engine.started.push(this) }
  postMessage () {}
  terminate () {}
  refuse () { this.dispatchEvent(new MessageEvent('message', { data: { type: 'storage-unavailable' } })) }
}

// a lock is let go of as its page closes, which no page here does: each test asks under names of its own
const request = navigator.locks.request.bind(navigator.locks) as (name: string, ...rest: unknown[]) => Promise<unknown>
let test = 0

beforeEach(() => {
  Engine.started = []
  vi.stubGlobal('Worker', Engine)
  const own = `second tab ${++test}: `
  vi.spyOn(navigator.locks, 'request').mockImplementation(((name: string, ...rest: unknown[]) => request(own + name, ...rest)) as never)
})
afterEach(() => { destroyTorrentClient(); firstTab.destroyTorrentClient(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** The first tab, its engine started and silent so far. Counts the notices that tab is given. */
const openFirstTab = async () => {
  const told = vi.fn()
  firstTab.getTorrentClient().onStorageUnavailable(told)
  await expect.poll(() => Engine.started.length).toBe(1)
  return told
}
const openSecondTab = () => render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
const NOTICE = 'Ripple can\'t run in this window'

it.each(['before', 'after'])('says why Ripple cannot run in a second tab opened %s the first one learned it', async (opened) => {
  const told = await openFirstTab()
  const second = opened === 'before' ? await openSecondTab() : null
  Engine.started[0]!.refuse()
  await vi.waitFor(() => expect(told).toHaveBeenCalledOnce())
  await expect.element((second ?? await openSecondTab()).getByText(NOTICE)).toBeVisible()
  // one engine for both tabs: the second did not start its own to find out
  expect(Engine.started).toHaveLength(1)
})
