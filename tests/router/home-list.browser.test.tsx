import type { EngineDouble } from '../plugins/engine-double'

import { page } from '@vitest/browser/context'
import { del } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import { GROUPS_KEY, createGroup } from '../../src/torrent/groups'
import { LIST_COLLAPSED_KEY, LIST_EXPANDED_GROUPS_KEY, LIST_FILTER_KEY } from '../../src/torrent/list-view'
import { engineDouble, entry } from '../plugins/engine-double'

/**
 * The library's list as somebody narrows it and groups what is in it. The page and its client are the real ones and only
 * the engine is made up: it runs four films and the three episodes of an open group, each added after the one before it.
 */
const FILMS = ['Alpha', 'Bravo', 'Charlie', 'Delta']
const EPISODES = ['Episode1', 'Episode2', 'Episode3']
const NAMES = [...FILMS, ...EPISODES]
const hashOf = (name: string) => String(NAMES.indexOf(name)).repeat(40)
const magnetOf = (name: string) => `magnet:?xt=urn:btih:${hashOf(name)}&dn=${name}`

let engine: EngineDouble
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => engine.client, runningTorrentClient: () => null,
}))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const real = await import('../../src/torrent/client')
const { default: Home } = await import('../../src/router/home')

/** Opens the library with the choices the page `kept`, by their storage keys, on a device that has the torrents of `here`. */
const open = async (kept: Record<string, string> = {}, here = NAMES) => {
  const id = await createGroup('Series', EPISODES.map(hashOf))
  localStorage.setItem(LIST_EXPANDED_GROUPS_KEY, JSON.stringify([id]))
  for (const [key, value] of Object.entries(kept)) localStorage.setItem(key, value)
  engine.start(
    NAMES.map((name, i) => entry(hashOf(name), { name, magnet: magnetOf(name), addedAt: i + 1, started: here.includes(name) })),
    here.map((name, i) => ({ handle: i + 1, magnet: magnetOf(name) })), false,
  )
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await expect.poll(() => document.querySelector('.list-toolbar')).toBeTruthy()
}

const field = page.getByPlaceholder('Add a magnet link, or search')
const press = (text: string, within: string) => [...document.querySelectorAll<HTMLElement>(`${within} button`)].find((button) => button.textContent.trim() === text)!.click()
/** The names of the rows on the page, a group's own among them. */
const rows = () => [...document.querySelectorAll('main .title strong')].map((title) => title.textContent).toSorted()

const forget = async () => {
  for (const key of [LIST_FILTER_KEY, LIST_COLLAPSED_KEY, LIST_EXPANDED_GROUPS_KEY]) localStorage.removeItem(key)
  await del(GROUPS_KEY)
}
beforeEach(async () => { await forget(); engine = engineDouble(real) })
afterEach(async () => { engine.client.destroy(); await forget() })

it('shows every torrent again with Show after a search', async () => {
  await open()
  await field.fill('Bravo')
  await expect.poll(rows).toEqual(['Bravo'])
  expect(document.querySelector('.hidden-note')?.textContent).toContain('6 torrents hidden')
  press('Show', '.hidden-note')
  await expect.poll(rows).toEqual([...NAMES, 'Series'])
})

it('keeps a magnet waiting in the field when everything is shown again', async () => {
  const magnet = `magnet:?xt=urn:btih:${'f'.repeat(40)}`
  await open({ [LIST_FILTER_KEY]: 'paused' })
  await field.fill(magnet)
  press('Show everything', '.empty')
  await expect.poll(rows).toEqual([...NAMES, 'Series'])
  await expect.element(field).toHaveValue(magnet)
})

it.each([
  ['the Show menu', { [LIST_FILTER_KEY]: 'downloading' }, '', true],
  ['a search', {}, 'Bravo', true],
  // where an empty group stands, and folded it stays
  ['the Done heading', { [LIST_COLLAPSED_KEY]: 'done' }, '', false],
])('says a new group was added where %s hides it, and shows the whole list', async (_, kept, search, listed) => {
  await open(kept)
  await field.fill(search)
  press('New group', '.list-toolbar')
  await page.getByRole('dialog').getByRole('textbox').fill('Weekend')
  press('Save', '[role="dialog"]')
  await expect.poll(() => document.querySelector('.toast')?.textContent).toBe('\u2068Weekend\u2069 added')
  await expect.poll(rows).toEqual([...NAMES, 'Series', ...(listed ? ['Weekend'] : [])])
})

/** How many torrents the page asked the engine to take off the list, on this device or not. */
const removed = () => engine.posted.filter(({ type }) => type === 'remove' || type === 'remove-missing').length
const question = () => document.querySelector('[role="dialog"]')?.textContent

it.each([
  ['none', [], 'They leave your library on every device.', 'Remove'],
  ['one', ['Alpha'], 'This deletes the 0 B already downloaded.', 'Remove and delete'],
])('asks before ticked torrents leave the library, with %s of them on this device', async (_, here, words, yes) => {
  const answer = async (text: string) => {
    document.querySelector<HTMLElement>('.bulk-bar button.danger')!.click()
    await expect.poll(question).toContain(`Remove 7 torrents?${words}`)
    press(text, '[role="dialog"]')
    await expect.poll(question).toBeUndefined()
  }
  await open({}, here)
  await page.getByRole('checkbox', { name: 'Select all' }).click()
  await answer('Cancel')
  expect(removed()).toBe(0)
  await answer(yes)
  await expect.poll(removed).toBe(7)
})

it('removes one torrent that is not on this device from its own options without a question', async () => {
  await open({}, [])
  document.querySelector<HTMLElement>('button[aria-label="Options for Alpha"]')!.click()
  await expect.poll(question).toContain('Remove from the library')
  press('Remove from the library', '[role="dialog"]')
  await expect.poll(removed).toBe(1)
  expect(question()).toBeUndefined()
})
