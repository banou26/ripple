/**
 * What Settings says after "Open torrents with Ripple". The browser tells a page nothing about the question it may put:
 * Chromium and Firefox ask once for an address, then take every later call in silence, allowed or refused (Chromium
 * protocol_handler_registry.cc, Firefox WebProtocolHandlerRegistrar.sys.mjs, read 2026-12-22).
 */
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'

const client = new Proxy({}, {
  get: (_, key) => (typeof key === 'string' && key.startsWith('on') ? () => () => {} : () => Promise.resolve()),
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))
const { default: Settings } = await import('../../src/router/settings')

afterEach(() => { vi.restoreAllMocks() })

/** Presses the button in a browser that takes the call, and gives what the page then says. */
const press = async () => {
  vi.spyOn(navigator, 'registerProtocolHandler').mockImplementation(() => {})
  const screen = await render(<IntlRoot><MemoryRouter><Settings/></MemoryRouter></IntlRoot>)
  await userEvent.click(screen.getByRole('button', { name: 'Open torrents with Ripple' }))
  const said = screen.getByRole('status')
  await expect.element(said).toBeVisible()
  return said.element().textContent
}

it('speaks of the question of the browser as one that may not come', async () => {
  expect(await press()).toBe('If your browser asks, let Ripple open magnet links.')
})

it('says so in the installed app, which opens them already', async () => {
  const real = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => (query === '(display-mode: standalone)' ? { ...real(query), matches: true } : real(query)))
  expect(await press()).toBe('Ripple is already installed')
})
