// A browser set to keep no data for Ripple: the page says so, whichever part of the browser refuses first.
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import { destroyTorrentClient } from '../../src/torrent/client'
import { pages } from '../../src/router'

vi.mock('@fkn/lib', async (importOriginal) => ({ ...(await importOriginal<typeof import('@fkn/lib')>()), relayWorker: async () => {} }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

/** The engine where the private file system is refused: it says so, and nothing after it. */
class Engine extends EventTarget {
  constructor () {
    super()
    setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'storage-unavailable' } })))
  }
  postMessage () {}
  terminate () {}
}

// React reports the error of its first try to draw a page on the window, where the runner would count it as ours
const heard = () => {}
beforeEach(() => {
  vi.stubGlobal('Worker', Engine)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  window.addEventListener('error', heard)
})
afterEach(() => {
  destroyTorrentClient()
  window.removeEventListener('error', heard)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const open = (path: string) =>
  render(<IntlRoot><RouterProvider router={createMemoryRouter(pages, { initialEntries: [path] })}/></IntlRoot>)
const refuseChannels = (error: Error) => vi.stubGlobal('BroadcastChannel', class { constructor () { throw error } })
const NOTICE = 'Ripple can\'t run in this window'

// Firefox 151 with site data blocked: the constructor throws exactly this
it.each(['/', '/settings'])('says so at %s where every kind of storage is refused', async (path) => {
  refuseChannels(new DOMException('The operation is insecure.', 'SecurityError'))
  const page = await open(path)
  await expect.element(page.getByRole('alert')).toHaveTextContent(NOTICE)
  await expect.element(page.getByText('Unexpected Application Error!')).not.toBeInTheDocument()
})

it('leaves any other error to the router', async () => {
  refuseChannels(new Error('some fault of ours'))
  const page = await open('/')
  await expect.element(page.getByText('Unexpected Application Error!')).toBeVisible()
  await expect.element(page.getByText(NOTICE)).not.toBeInTheDocument()
})

// Chromium 149 with site data blocked: request() rejects with exactly this, and BroadcastChannel works.
// Last, as this page starts its work, and would end it on the channel refused to the test after it.
it('says so where the lock of the engine is refused', async () => {
  vi.spyOn(navigator.locks, 'request').mockRejectedValue(new DOMException('The request was denied.', 'SecurityError'))
  await expect.element((await open('/')).getByRole('alert')).toHaveTextContent(NOTICE)
})
