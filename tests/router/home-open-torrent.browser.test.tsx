import type { EngineDouble } from '../plugins/engine-double'

import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import { engineDouble, entry } from '../plugins/engine-double'

/**
 * What the library has open on a torrent while that torrent's number changes. The page and its client are the real ones
 * and only the engines are made up. An engine numbers its torrents in the order it meets them, so with one removed before
 * them Film2 and Film3 are 2 and 3 in the first engine, and 1 and 2 in the next.
 */
let engine: EngineDouble
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => engine.client, runningTorrentClient: () => null,
}))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const real = await import('../../src/torrent/client')
const { default: Home } = await import('../../src/router/home')

const film = (n: number) => ({ name: `Film${n}`, magnet: `magnet:?xt=urn:btih:${String(n).repeat(40)}&dn=Film${n}` })
/** An engine takes the place of any before it: it runs `films`, numbered from `first`, and `elsewhere` is not on this device. */
const startEngine = (films: number[], first: number, elsewhere: number[] = []) => engine.start(
  [...films, ...elsewhere].map((n) => entry(String(n).repeat(40), { ...film(n), started: films.includes(n) })),
  films.map((n, i) => ({ handle: first + i, magnet: film(n).magnet })), false,
)
const open = async (address = '/') => {
  await render(<IntlRoot><MemoryRouter initialEntries={[address]}><Home/></MemoryRouter></IntlRoot>)
  await listed('Film2')
}

const row = (name: string) => [...document.querySelectorAll<HTMLElement>('main .torrent')].find((element) => element.textContent.includes(name))
const listed = (name: string) => expect.poll(() => row(name)).toBeTruthy()
/** The panel, dialog or menu that is open, and its words, which name its torrent. */
const surface = () => document.querySelector('section[aria-label^="Details for"], [role="dialog"], [role="menu"]')
const words = () => `${surface()?.getAttribute('aria-label')} ${surface()?.textContent}`

const openDetails = async () => row('Film2')!.click()
const openOptions = async () => document.querySelector<HTMLElement>('button[aria-label="Options for Film2"]')!.click()
const openMenu = async () => row('Film2')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
const openLimit = async () => {
  await openOptions()
  await expect.poll(words).toContain('Limit download rate')
  ;[...surface()!.querySelectorAll('button')].find((button) => button.textContent.startsWith('Limit download rate'))!.click()
  await expect.poll(words).toContain('Download rate limit')
}

beforeEach(() => { engine = engineDouble(real) })
afterEach(() => { engine.client.destroy() })

it.each([
  ['the details', openDetails], ['the options', openOptions], ['the right click menu', openMenu], ['the speed limit', openLimit],
])('stays on its torrent when a new engine numbers them anew: %s', async (_, press) => {
  startEngine([2, 3], 2)
  await open()
  await press()
  await expect.poll(words).toContain('Film2')
  const opened = surface()
  startEngine([2, 3, 4], 1)
  await listed('Film4')
  expect(words()).toContain('Film2')
  expect(surface(), 'was closed and opened again').toBe(opened)
})

it('keeps the details open when a torrent of another device is downloaded here', async () => {
  startEngine([1], 1, [2])
  await open()
  await openDetails()
  await expect.poll(words).toContain('Film2')
  // what Download comes to: the engine gives it a number, and the list says it is here
  startEngine([1, 2], 1)
  await expect.poll(() => row('Film2')!.dataset.state).not.toBe('missing')
  expect(words()).toContain('Film2')
  expect(row('Film2')!.classList).toContain('selected')
})

it('closes the details once their torrent has left the library', async () => {
  startEngine([2, 3], 2)
  await open()
  await openDetails()
  await expect.poll(words).toContain('Film2')
  startEngine([3], 2)
  await expect.poll(() => row('Film2')).toBeUndefined()
  expect(surface()).toBeNull()
})

it('opens the torrent a link names, and leaves it closed once it was closed', async () => {
  startEngine([2, 3], 1)
  await open(`/?torrent=${'2'.repeat(40)}`)
  await expect.poll(words).toContain('Film2')
  surface()!.querySelector<HTMLElement>('button.close')!.click()
  await expect.poll(surface).toBeNull()
  startEngine([2, 3, 4], 1)
  await listed('Film4')
  expect(surface()).toBeNull()
})
