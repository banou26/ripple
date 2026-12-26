import type { StoredListOrder } from '../../src/torrent/list-order'
import type { QuotaStatus } from '../../src/torrent/use-quota'
import type { EngineDouble } from '../plugins/engine-double'

import { page } from '@vitest/browser/context'
import { del, get } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import hu from '../../src/locales/hu.json'
import { DEMO_SEEDED_KEY } from '../../src/torrent/constants'
import { GROUPS_KEY, createGroup } from '../../src/torrent/groups'
import { EMPTY_LIST_ORDER, LIST_ORDER_KEY, currentListOrder, saveListOrder } from '../../src/torrent/list-order'
import { LIST_COLLAPSED_KEY, LIST_EXPANDED_GROUPS_KEY, LIST_FILTER_KEY, LIST_SORT_KEY } from '../../src/torrent/list-view'
import { saidWaitForWifi, storeWaitForWifi } from '../../src/torrent/wifi'
import { showEnglish, showIn } from '../i18n/show-in'
import { engineDouble, entry, snapshot } from '../plugins/engine-double'

/**
 * The library's list as somebody narrows it, arranges it and groups what is in it. The page and its client are the real
 * ones and only the engine is made up: it runs four films, one of them temporary, and the three episodes of an open group,
 * each added after the one before it.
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
let quota: Partial<QuotaStatus> | null
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => quota }))
const real = await import('../../src/torrent/client')
const { default: Home } = await import('../../src/router/home')

const show = () => render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
/** Opens the library with the choices the page `kept`, by their storage keys, on a device that has the torrents of `here`. */
const open = async (kept: Record<string, string> = {}, here = NAMES) => {
  const id = await createGroup('Series', EPISODES.map(hashOf))
  localStorage.setItem(LIST_EXPANDED_GROUPS_KEY, JSON.stringify([id]))
  for (const [key, value] of Object.entries(kept)) localStorage.setItem(key, value)
  engine.start(
    NAMES.map((name, i) => entry(hashOf(name), { name, magnet: magnetOf(name), addedAt: i + 1, started: here.includes(name), ephemeral: name === 'Bravo' })),
    here.map((name, i) => ({ handle: i + 1, magnet: magnetOf(name) })), false,
  )
  const { unmount } = await show()
  await expect.poll(() => document.querySelector('.list-toolbar')).toBeTruthy()
  // until the page has read the order, a move starts from the one of the test before
  const stored = await get<StoredListOrder>(LIST_ORDER_KEY)
  await expect.poll(currentListOrder).toEqual(stored?.order ?? EMPTY_LIST_ORDER)
  return { leave: unmount, comeBack: show }
}

const field = page.getByPlaceholder('Add a magnet link, or search')
const press = (text: string, within: string) => [...document.querySelectorAll<HTMLElement>(`${within} button`)].find((button) => button.textContent.trim() === text)!.click()
/** The names of the rows on the page from the top, a group's own among them. */
const drawn = () => [...document.querySelectorAll('main .title strong')].map((title) => title.textContent)
const rows = () => drawn().toSorted()

const forget = async () => {
  for (const key of [LIST_FILTER_KEY, LIST_COLLAPSED_KEY, LIST_EXPANDED_GROUPS_KEY, LIST_SORT_KEY, DEMO_SEEDED_KEY]) localStorage.removeItem(key)
  await del(GROUPS_KEY)
  await del(LIST_ORDER_KEY)
}
beforeEach(async () => { await forget(); engine = engineDouble(real); quota = null })
// the page keeps what was searched for who comes back to it
afterEach(async () => {
  await field.fill('')
  engine.client.destroy()
  await forget()
  vi.restoreAllMocks()
  storeWaitForWifi(null)
  Reflect.deleteProperty(navigator, 'connection')
})

const HEADLINE = 'Download. Stream.In your browser.'
const headline = () => document.querySelector('main h1')?.textContent

it('tells somebody new what Ripple is, before the engine has said a word', async () => {
  engine.attach()
  await show()
  expect(headline()).toBe(HEADLINE)
  expect(document.querySelector('.stats')).not.toBeNull()
})

// it stood there for a moment on every visit, before the list of who has torrents
it.each([
  ['their list is empty', { type: 'list', list: [] }],
  ['nothing can be kept', { type: 'storage-unavailable' }],
  ['the engine stopped', { type: 'fatal', message: 'out of memory' }],
])('tells it to who was here before only once %s', async (_, said) => {
  localStorage.setItem(DEMO_SEEDED_KEY, '1')
  engine.attach()
  await show()
  await expect.element(field).toBeVisible()
  expect(document.querySelector('main')!.textContent).toBe('')
  expect(document.querySelector('.stats')).toBeNull()
  engine.say(said)
  await expect.poll(headline).toBe(HEADLINE)
  // the field is off without a store, and every test empties it at its end
  engine.start([])
  await expect.element(field).toBeEnabled()
})

const notices = () => [...document.querySelectorAll('.storage-warning')].map((notice) => notice.textContent)

// Chromium states 10 GiB of room on a full disk too, so only a download it had no room for tells of it
it.each([
  ['had no room', { refused: true }, /^Running out of room\D+$/u],
  ['stopped for another reason', {}, /^A download hit a problem, retrying$/u],
])('says so once when a download %s', async (_, why, said) => {
  await open()
  await expect.poll(() => document.querySelector('.readouts .storage')).toBeTruthy()
  expect(notices()).toEqual([])
  const recovery = { reason: 'error', attempt: 1, retryAt: Date.now() + 60_000, message: 'I/O error' }
  engine.say({ type: 'state', torrents: NAMES.map((name, i) => ({ ...snapshot({ handle: i + 1, magnet: magnetOf(name) }), ...(name === 'Delta' && { recovery, ...why }) })) })
  await expect.poll(notices).toHaveLength(1)
  expect(notices()[0]).toMatch(said)
})

/** A device that names its network, as phones do, with a finger or a mouse for a pointer. */
const deviceWith = (pointer: 'coarse' | 'fine', type: string | undefined) => {
  const matches = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => (query === '(pointer: coarse)' ? { matches: pointer === 'coarse' } as MediaQueryList : matches(query)))
  Object.defineProperty(navigator, 'connection', { configurable: true, value: Object.assign(new EventTarget(), { type }) })
}

it.each([['Wait for Wi-Fi', true], ['Use mobile data', false]])('asks once on a phone whether downloads wait for Wi-Fi, answered "%s"', async (answer, waits) => {
  deviceWith('coarse', 'wifi')
  const { leave, comeBack } = await open()
  expect(notices()).toEqual(['Download only over Wi-Fi?Wait for Wi-FiUse mobile data'])
  press(answer, '.storage-warning')
  await expect.poll(notices).toEqual([])
  expect(saidWaitForWifi()).toBe(waits)
  await leave()
  await comeBack()
  await expect.poll(rows).toContain('Alpha')
  expect(notices()).toEqual([])
})

it.each([
  ['on a Chromebook', () => { deviceWith('fine', 'wifi') }, NAMES],
  ['on a phone that does not name its network', () => { deviceWith('coarse', undefined) }, NAMES],
  ['on a phone where the person said so', () => { deviceWith('coarse', 'wifi'); storeWaitForWifi(true) }, NAMES],
  ['on a phone that has nothing but a film somebody watched', () => { deviceWith('coarse', 'wifi') }, ['Bravo']],
])('does not ask that %s', async (_, given, here) => {
  given()
  await open({}, here)
  await expect.poll(rows).toContain('Bravo')
  expect(notices()).toEqual([])
})

const USED_UP: Partial<QuotaStatus> = { premium: false, throttled: true, bytesPerSecond: 1_048_576 }

// Hungarian has the longest words for them
it.each([360, 411, 768, 1024, 1280])('keeps the list and the VPN switch in place while the readouts come in, at %i px in Hungarian', async (width) => {
  await showIn('hu', hu, 'hu-HU')
  await page.viewport(width, 900)
  const places = new Set<string>()
  const watch = new MutationObserver(() => {
    if (!document.querySelector('.torrent')) return
    places.add(['main', '.stat.vpn'].map((part) => document.querySelector(part)!.getBoundingClientRect()).map((at) => `${Math.round(at.left)},${Math.round(at.top)}`).join(' and '))
  })
  watch.observe(document.body, { subtree: true, childList: true, characterData: true })
  await open()
  quota = USED_UP
  engine.say({ type: 'state', torrents: [], transport: 'relay', dhtNodes: 312, reachable: { port: 51413, inbound: 0, listenFailed: [], portOpen: true, listeners: [] } })
  await expect.poll(() => ['.storage', '.inbound', '.dht', '.quota'].filter((stat) => !document.querySelector(`.readouts ${stat}`))).toEqual([])
  watch.disconnect()
  await showEnglish()
  expect([...places]).toHaveLength(1)
})

// nobody can dial in with the VPN off, and only the engine in FKN Desktop then has the DHT
it.each([
  ['relay', ['.storage', '.inbound', '.dht']],
  ['direct', ['.storage']],
  ['device', ['.storage', '.dht']],
])('draws the readouts that say something of an engine running on %s', async (transport, readouts) => {
  await open()
  engine.say({ type: 'state', torrents: [], transport, dhtNodes: 312, reachable: { port: null, inbound: 0, listenFailed: [], portOpen: false, listeners: [] } })
  await expect.poll(() => ['.storage', '.inbound', '.dht'].filter((stat) => document.querySelector(`.readouts ${stat}`))).toEqual(readouts)
})

// the words of the link are 12px high
it('takes a press anywhere in the cell of a quota that is used up', async () => {
  quota = USED_UP
  await open()
  const cell = document.querySelector('.stat.quota')!.getBoundingClientRect(), link = document.querySelector('.stat.quota a')
  expect(link).not.toBeNull()
  for (const [x, y] of [[cell.left + 1, cell.top + 1], [cell.right - 1, cell.bottom - 1]] as const) expect(document.elementFromPoint(x, y)).toBe(link)
})

it('shows every torrent again with Show after a search', async () => {
  await open()
  await field.fill('Bravo')
  await expect.poll(rows).toEqual(['Bravo'])
  expect(document.querySelector('.hidden-note')?.textContent).toContain('6 torrents hidden')
  press('Show', '.hidden-note')
  await expect.poll(rows).toEqual([...NAMES, 'Series'])
})

it('is as it was left for who comes back to it: the search, and the place in the list', async () => {
  await page.viewport(800, 480)
  const { leave, comeBack } = await open()
  const main = () => document.querySelector('main')!
  await field.fill('e')
  await expect.poll(rows).toEqual(['Charlie', 'Delta', ...EPISODES, 'Series'])
  main().scrollTop = 150
  // the browser tells of a scroll with its next frame
  await new Promise((told) => { requestAnimationFrame(() => requestAnimationFrame(told)) })
  await leave()
  await comeBack()
  await expect.poll(rows).toEqual(['Charlie', 'Delta', ...EPISODES, 'Series'])
  await expect.element(field).toHaveValue('e')
  expect(main().scrollTop).toBe(150)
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

const BY_NAME = [...FILMS, 'Series', ...EPISODES]
const rowOf = (name: string) => [...document.querySelectorAll<HTMLElement>('main .torrent')].find((row) => row.querySelector('.title strong')!.textContent === name)!
/** Lets go of a row on another: on its lower edge, which puts it under that one, or `into` it. */
const drag = (name: string, other: string, into = false) => {
  const dataTransfer = new DataTransfer()
  for (const [type, row] of [['dragstart', rowOf(name)], ['dragover', rowOf(other)], ['drop', rowOf(other)], ['dragend', rowOf(name)]] as const) {
    const { left, bottom, height } = row.getBoundingClientRect()
    row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: left + 5, clientY: bottom - (into ? height / 2 : 2) }))
  }
}
const pressAltDown = (name: string) => rowOf(name).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))

it.each([
  ['a film dragged', drag, 'Alpha', 'Bravo'],
  ['an episode dragged', drag, 'Episode1', 'Episode2'],
  ['a film moved with the keyboard', pressAltDown, 'Alpha', 'Bravo'],
  ['an episode moved with the keyboard', pressAltDown, 'Episode1', 'Episode2'],
])('moves one row and no other in a list sorted by name: %s', async (_, move, name, next) => {
  await open({ [LIST_SORT_KEY]: 'name:asc' })
  await expect.poll(drawn).toEqual(BY_NAME)
  const seen = new Set([String(BY_NAME)])
  const watcher = new MutationObserver(() => { seen.add(String(drawn())) })
  watcher.observe(document.body, { childList: true, subtree: true })
  move(name, next)
  await expect.poll(() => [...seen]).toEqual([String(BY_NAME), String(BY_NAME.map((row) => (row === name ? next : row === next ? name : row)))])
  watcher.disconnect()
})

it.each([
  ['a search', {}, 'l'],
  ['the Show menu', { [LIST_FILTER_KEY]: 'library' }, ''],
  ['a search, under Custom with nothing arranged yet', { [LIST_SORT_KEY]: 'custom:asc' }, 'l'],
])('leaves a hidden row where it was when another is moved: %s', async (_, kept, search) => {
  await open(kept)
  await field.fill(search)
  await expect.poll(() => drawn().slice(-3)).toEqual(['Delta', 'Charlie', 'Alpha'])
  drag('Delta', 'Charlie')
  await expect.poll(() => drawn().slice(-3)).toEqual(['Charlie', 'Delta', 'Alpha'])
  press('Show', '.hidden-note')
  await expect.poll(() => drawn().slice(-4)).toEqual(['Charlie', 'Delta', 'Bravo', 'Alpha'])
})

it('goes back to the order given by hand earlier when a row of another list is moved', async () => {
  const mine = ['Charlie', 'Alpha', 'Delta', 'Bravo']
  await saveListOrder({ top: mine.map((name) => `t:${hashOf(name)}` as const) })
  await open({ [LIST_SORT_KEY]: 'name:asc' })
  await expect.poll(drawn).toEqual(BY_NAME)
  drag('Episode1', 'Episode2')
  await expect.poll(drawn).toEqual([...mine, 'Series', 'Episode2', 'Episode1', 'Episode3'])
})

it('moves no row of a group just made by dropping one torrent on another, nor the group, with a row elsewhere', async () => {
  await open({ [LIST_SORT_KEY]: 'name:asc' })
  await expect.poll(drawn).toEqual(BY_NAME)
  drag('Alpha', 'Bravo', true)
  await page.getByRole('dialog').getByRole('textbox').fill('Trilogy')
  press('Save', '[role="dialog"]')
  await expect.poll(() => document.querySelector('.toast')?.textContent).toContain('Trilogy')
  await expect.poll(drawn).toEqual(['Charlie', 'Delta', 'Series', ...EPISODES, 'Trilogy', 'Alpha', 'Bravo'])
  drag('Episode1', 'Episode2')
  await expect.poll(drawn).toEqual(['Charlie', 'Delta', 'Series', 'Episode2', 'Episode1', 'Episode3', 'Trilogy', 'Alpha', 'Bravo'])
})

it('still puts what is new first in a list nobody arranged, after a move inside a group under Custom', async () => {
  await open({ [LIST_SORT_KEY]: 'custom:asc' })
  const films = FILMS.toReversed()
  await expect.poll(drawn).toEqual(['Series', 'Episode3', 'Episode2', 'Episode1', ...films])
  drag('Episode3', 'Episode2')
  await expect.poll(drawn).toEqual(['Series', 'Episode2', 'Episode3', 'Episode1', ...films])
  await createGroup('Newest', [hashOf('Alpha')])
  await expect.poll(() => drawn()[0]).toBe('Newest')
})

it.each([
  ['a group', '.group-row button.expand-btn', ['Series']],
  ['a heading', '.group-head button', []],
])('folds %s for the search it was pressed in, and for good outside one', async (_, arrow, left) => {
  const pressArrow = () => document.querySelector<HTMLElement>(arrow)!.click()
  await open({ [LIST_SORT_KEY]: 'name:asc' })
  await field.fill('Episode')
  await expect.poll(drawn).toEqual(['Series', ...EPISODES])
  pressArrow()
  await expect.poll(drawn).toEqual(left)
  await field.fill('Episode1')
  await expect.poll(drawn).toEqual(['Series', 'Episode1'])
  pressArrow()
  await expect.poll(drawn).toEqual(left)
  await field.clear()
  await expect.poll(drawn).toEqual(BY_NAME)
  pressArrow()
  await expect.poll(drawn).not.toContain('Episode1')
})
