// Asking about a link or a paste only reads its magnet: until Add nothing is added, paused or removed, so a Cancel leaves
// everything as it was. What the engine is sent is all it can do, so that is what these look at.
import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { entry } from '../plugins/engine-double'

const SINTEL = '08ada5a7a6183aae1e09d831df6748d566095a10'
const magnetOf = (hash: string) => `magnet:?xt=urn:btih:${hash}&dn=Film&tr=udp%3A%2F%2Ftracker.example%3A1337`
const MAGNET = magnetOf(SINTEL)
const KEPT = 'a'.repeat(40)

const engine = vi.hoisted(() => ({
  double: undefined as unknown as import('../plugins/engine-double').EngineDouble,
  /** A page that has heard nothing of the library yet, as a tab just opened. */
  fresh: () => {},
}))
/** The .torrent files asked of the account, which answers once `arrived` is over. */
const fromAccount = vi.hoisted(() => ({ asked: [] as string[], arrived: Promise.resolve() }))

vi.mock('idb-keyval', async () => (await import('../plugins/engine-double')).memoryStore().module)
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  const { engineDouble } = await import('../plugins/engine-double')
  engine.fresh = () => { engine.double = engineDouble(real) }
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => engine.double.client }
})
vi.mock('../../src/torrent/torrent-file-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/torrent-file-sync')>()),
  keepSyncedTorrentFile: async (infoHash: string) => { fromAccount.asked.push(infoHash); await fromAccount.arrived },
}))
// the test page is a frame, where a link's question is refused; a person's tab is not
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const { default: Home } = await import('../../src/router/home')

const bytes = async () => new Uint8Array(await (await fetch(new URL('../../src/assets/sintel.torrent', import.meta.url))).arrayBuffer())
const open = (at = '/') => render(<IntlRoot><MemoryRouter initialEntries={[at]}><Home/></MemoryRouter></IntlRoot>)
const link = (magnet: string) => `/?add=${encodeURIComponent(magnet)}`
const paste = (text: string) => {
  const clipboardData = new DataTransfer()
  clipboardData.setData('text/plain', text)
  document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
}

/** What the engine was sent about torrents. */
const sent = () => engine.double.posted.filter((message) => message.type !== 'set-seeding-policy')
const asks = () => sent().filter((message) => message.type === 'read-magnet')
const adds = () => sent().filter((message) => message.type === 'add-magnet')
const dialog = () => document.querySelector<HTMLElement>('[aria-labelledby="add-torrent-title"]')
const button = (name: string) => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === name)!
const box = (name: string) => [...dialog()!.querySelectorAll<HTMLElement>('label')].find((l) => l.textContent === name)?.querySelector('input') as HTMLInputElement
const files = () => [...dialog()!.querySelectorAll<HTMLInputElement>('.file input')].map((input) => input.checked)
const told = (words: string) => expect.poll(() => [...document.querySelectorAll('[role="status"]')].some((el) => el.textContent?.includes(words))).toBe(true)

beforeEach(() => {
  engine.fresh()
  fromAccount.asked.length = 0
  fromAccount.arrived = Promise.resolve()
})
afterEach(() => {
  localStorage.clear()
  delete (window as { launchQueue?: unknown }).launchQueue
})

it('adds a link\'s torrent once Add is pressed, with every answer and the magnet it came by', async () => {
  const screen = await open(link(MAGNET))
  engine.double.start([])
  await expect.poll(dialog).not.toBeNull()
  expect(dialog()!.textContent).toContain('Loading the file list...')
  await expect.poll(sent).toEqual([{ type: 'read-magnet', magnet: MAGNET, id: expect.any(Number) }])

  // answered before the files are known, which says nothing about them
  await userEvent.click(box('Start downloading'))
  // an engine that was replaced, or that found nobody yet, is asked again
  engine.double.say({ type: 'answer', id: asks()[0]!.id, error: 'the engine was replaced' })
  await expect.poll(() => asks().length, { timeout: 5_000 }).toBe(2)
  engine.double.say({ type: 'answer', id: asks()[1]!.id, value: await bytes() })
  await expect.poll(() => files().length).toBeGreaterThan(1)
  expect(files()).not.toContain(false)
  expect(box('Start downloading').checked).toBe(false)

  await userEvent.click(button('Add torrent'))
  await expect.poll(dialog).toBeNull()
  expect(sent().filter((message) => message.type !== 'read-magnet')).toEqual([expect.objectContaining({
    type: 'add-torrent-file', bytes: await bytes(), magnet: MAGNET, savePath: `/dl/${SINTEL}`, saveTo: undefined, ephemeral: false,
    wanted: undefined, firstLast: false, sequential: false, paused: true, top: false,
  })])
  await screen.unmount()
})

it('adds before the files are known, with every answer, and asks for them no more', async () => {
  const screen = await open(link(MAGNET))
  engine.double.start([])
  await expect.poll(() => asks().length).toBe(1)
  for (const name of ['Start downloading', 'Download in sequential order', 'Download first and last pieces first', 'Put it first']) await userEvent.click(box(name))
  await userEvent.click(button('Add torrent'))
  await expect.poll(dialog).toBeNull()
  await told('Film added, paused')

  engine.double.say({ type: 'answer', id: asks()[0]!.id, error: 'nobody has sent its files yet' })
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(sent().slice(1)).toEqual([expect.objectContaining({
    type: 'add-magnet', magnet: MAGNET, ephemeral: false, hold: false, saveTo: undefined, wanted: undefined, firstLast: true, sequential: true, paused: true, top: true,
  })])
  await screen.unmount()
})

it('adds a row that is not on this device once the account has given its .torrent, as Download does', async () => {
  let arrive = () => {}
  fromAccount.arrived = new Promise((resolve) => { arrive = resolve })
  const screen = await open(link(MAGNET))
  engine.double.start([entry(SINTEL, { magnet: MAGNET, started: false, private: true })])
  await expect.poll(dialog).not.toBeNull()
  await userEvent.click(button('Add torrent'))
  await expect.poll(dialog).toBeNull()
  expect(sent()).toEqual([])
  arrive()
  await expect.poll(sent).toEqual([expect.objectContaining({ type: 'add-magnet', magnet: MAGNET, firstLast: false, paused: false })])
  await screen.unmount()
})

it('asks about a paste, which one more Enter adds', async () => {
  const screen = await open()
  engine.double.start([])
  paste(MAGNET)
  await expect.poll(() => dialog()?.querySelector('header')?.textContent).toBe('Film')
  await userEvent.keyboard('{Enter}')
  await expect.poll(dialog).toBeNull()
  expect(adds()).toEqual([expect.objectContaining({ magnet: MAGNET, firstLast: false, paused: false })])
  await screen.unmount()
})

it('asks about each magnet link Ripple is opened with until "Don\'t ask again", and about a site\'s own links still', async () => {
  let launch: ((params: { targetURL: string }) => void) | undefined
  Object.assign(window, { launchQueue: { setConsumer: (consumer: typeof launch) => { launch = consumer } } })
  const [first, sites, second, later] = ['b', 'c', 'd', 'e'].map((digit) => magnetOf(digit.repeat(40))) as [string, string, string, string]
  const screen = await open()
  engine.double.start([])
  await expect.poll(() => launch).toBeDefined()
  const opened = (path: string, magnet: string) => launch!({ targetURL: `${location.origin}${path}${encodeURIComponent(magnet)}` })
  opened('/?magnet=', first)
  opened('/add?magnet=', sites)
  opened('/?magnet=', second)
  await expect.poll(dialog).not.toBeNull()
  expect(dialog()!.querySelector('header')!.textContent).toBe('FilmOpened from a link')

  await userEvent.click(box('Don\'t ask again'))
  expect(localStorage.getItem('ripple:add-dialog'), 'ticked, and not answered yet').toBeNull()
  await userEvent.click(button('Add torrent'))
  await expect.poll(() => adds().map((message) => message.magnet)).toEqual([second, first])
  expect(localStorage.getItem('ripple:add-dialog')).toBe('0')
  await expect.poll(dialog).not.toBeNull()
  expect(asks().at(-1)!.magnet).toBe(sites)
  expect(box('Don\'t ask again')).toBeUndefined()
  await userEvent.click(button('Cancel'))
  await expect.poll(dialog).toBeNull()

  opened('/?magnet=', later)
  await expect.poll(() => adds().at(-1)!.magnet).toBe(later)
  expect(dialog()).toBeNull()
  await screen.unmount()
})

const LEFT: [string, Persisted[], string[]][] = [
  ['nothing behind of a torrent new here', [], []],
  ['a film being watched as it is', [entry(SINTEL, { magnet: MAGNET, ephemeral: true })], []],
  ['a torrent of another device in the library, and not on this one', [entry(SINTEL, { magnet: MAGNET, started: false })], [SINTEL]],
]
it.each(LEFT)('a Cancel leaves %s', async (_, list, account) => {
  const screen = await open(link(MAGNET))
  engine.double.start(list, list.filter((e) => e.started).map((e) => ({ handle: 1, magnet: e.magnet })))
  await expect.poll(() => asks().length).toBe(1)
  // the account's .torrent first, for a private or rare one
  expect(fromAccount.asked).toEqual(account)
  engine.double.say({ type: 'answer', id: asks()[0]!.id, value: await bytes() })
  await expect.poll(() => files().length).toBeGreaterThan(1)

  await userEvent.click(button('Cancel'))
  await expect.poll(dialog).toBeNull()
  expect(sent().map((message) => message.type)).toEqual(['read-magnet'])
  await screen.unmount()
})

it('adds a row that is not on this device under the spelling of its hash the library has', async () => {
  const base32 = 'bcw2lj5gda5k4hqj3ay56z2i2vtaswqq'
  const screen = await open(link(MAGNET))
  engine.double.start([entry(base32, { started: false })])
  await expect.poll(() => asks().length).toBe(1)
  engine.double.say({ type: 'answer', id: asks()[0]!.id, value: await bytes() })
  await expect.poll(() => files().length).toBeGreaterThan(1)
  await userEvent.click(button('Add torrent'))
  await expect.poll(() => sent().at(-1)).toMatchObject({ type: 'add-torrent-file', savePath: `/dl/${base32}` })
  await screen.unmount()
})

it('says nothing of the files of a .torrent added with no question', async () => {
  localStorage.setItem('ripple:add-dialog', '0')
  const screen = await open()
  engine.double.start([])
  await userEvent.upload(document.querySelector<HTMLInputElement>('label.file-button input[type=file]')!, new File([await bytes()], 'sintel.torrent'))
  await expect.poll(sent).toEqual([expect.objectContaining({ type: 'add-torrent-file', wanted: undefined, firstLast: undefined, magnet: undefined })])
  await screen.unmount()
})

it('asks the engine no more once the question is turned down', async () => {
  const screen = await open(link(MAGNET))
  engine.double.start([])
  await expect.poll(() => asks().length).toBe(1)
  await userEvent.click(button('Cancel'))
  engine.double.say({ type: 'answer', id: asks()[0]!.id, error: 'nobody has sent its files yet' })
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(sent()).toHaveLength(1)
  await screen.unmount()
})

it('leaves a download alone for a link that opens the library, and says it is there', async () => {
  const screen = await open(link(magnetOf(KEPT)))
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(dialog()).toBeNull()
  engine.double.start([entry(KEPT)], [{ handle: 1, magnet: magnetOf(KEPT) }])
  await told('Already in your list')
  expect(dialog()).toBeNull()
  expect(sent()).toEqual([])
  await screen.unmount()
})

it('leaves a download alone for a link that opens the installed app', async () => {
  let launch: ((params: { targetURL: string }) => void) | undefined
  const waiting = [{ targetURL: `${location.origin}/add?magnet=${encodeURIComponent(magnetOf(KEPT))}` }]
  Object.assign(window, { launchQueue: { setConsumer: (consumer: typeof launch) => { launch = consumer; for (const params of waiting.splice(0)) launch!(params) } } })
  const screen = await open()
  engine.double.start([entry(KEPT)], [{ handle: 1, magnet: magnetOf(KEPT) }])
  await told('Already in your list')
  expect(dialog()).toBeNull()
  expect(sent()).toEqual([])
  await screen.unmount()
})

it('keeps a film opened in the player when its magnet is pasted, also while its row is still starting', async () => {
  localStorage.setItem('ripple:add-dialog', '0')
  const screen = await open()
  engine.double.start([entry(SINTEL, { magnet: MAGNET, ephemeral: true }), entry(KEPT)])
  await expect.poll(() => document.querySelectorAll('.torrent').length).toBe(2)
  paste(magnetOf(KEPT))
  await told('Already in your list')
  expect(sent()).toEqual([])

  paste(MAGNET)
  await told('Magnet added')
  expect(sent()).toEqual([expect.objectContaining({ type: 'add-magnet', magnet: MAGNET, ephemeral: false })])
  await screen.unmount()
})
