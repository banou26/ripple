import type { EngineDouble } from '../plugins/engine-double'

import { beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { torrentKey } from '../../src/torrent/library'
import { entry, snapshot } from '../plugins/engine-double'

/**
 * A torrent made here from the person's own files, on a later visit. No engine runs it until a page hands its files
 * over, for which the browser may want a click. The page and its client are the real ones, the engine is made up.
 */
const memory = vi.hoisted(() => ({ store: new Map<string, unknown>() }))
const engine = vi.hoisted(() => ({ double: undefined as unknown as EngineDouble }))
vi.mock('idb-keyval', async () => {
  const made = (await import('../plugins/engine-double')).memoryStore()
  memory.store = made.store
  return made.module
})
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  engine.double = (await import('../plugins/engine-double')).engineDouble(real)
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => null }
})
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const { default: Home } = await import('../../src/router/home')

const FILM = { handle: 1, magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}&dn=Film` }
const [MINE, OTHER] = ['d'.repeat(40), 'e'.repeat(40)]

const made = (infoHash: string, name: string) => entry(infoHash, { name, size: 1024, created: true, saveTo: 'source', savePath: '/source/' + infoHash })
/** A torrent, and the file it was made of, which the browser lets a page read at once, or after a click. */
const keepFile = (access: PermissionState, infoHash = MINE, name = 'Mine.mkv') => {
  memory.store.set(torrentKey(infoHash), new TextEncoder().encode(`d4:infod6:lengthi1024e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'h'.repeat(20)}ee`))
  memory.store.set('ripple:source:' + infoHash, {
    kind: 'file', name,
    getFile: async () => new File([new Uint8Array(1024)], name),
    queryPermission: async () => access,
    requestPermission: async () => 'granted',
  })
}
/** Opens the library in the tab that runs the engine, or in another. */
const open = async (owns: boolean, list = [made(MINE, 'Mine.mkv')], container?: HTMLElement) => {
  engine.double.posted.length = 0
  engine.double.start([entry('a'.repeat(40), { name: 'Film' }), ...list], [FILM], owns)
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>, { container })
}
/** The words on each line of the notice. */
const notice = () => [...document.querySelectorAll('.storage-warning .source')].map((line) => [...line.querySelectorAll('button')].map((button) => button.textContent))
const handedOver = () => engine.double.posted.filter((message) => message.type === 'start-source').map((message) => message.infoHash)

beforeEach(() => { memory.store.clear() })

it.each([
  ['in the tab that runs the engine', true],
  ['in another tab', false],
])('is shared again after a click in the library, %s', async (_, owns) => {
  keepFile('prompt')
  await open(owns)
  await expect.poll(notice).toEqual([['Allow Mine.mkv', 'Remove']])
  document.querySelector<HTMLElement>('.storage-warning button')!.click()
  await expect.poll(handedOver).toEqual([MINE])
  await expect.poll(notice).toEqual([])
})

it('is shared again by any open library where its files can be read', async () => {
  keepFile('granted')
  await open(false)
  await expect.poll(handedOver).toEqual([MINE])
  expect(notice()).toEqual([])
})

it('is asked for no longer once another tab handed it over', async () => {
  keepFile('prompt')
  await open(false)
  await expect.poll(notice).toEqual([['Allow Mine.mkv', 'Remove']])
  engine.double.say({ type: 'state', torrents: [FILM, { handle: 2, magnet: 'magnet:?xt=urn:btih:' + MINE }].map(snapshot) })
  await expect.poll(notice).toEqual([])
  expect(handedOver()).toEqual([])
})

it('is taken out of the library from its own line, whatever became of its files', async () => {
  keepFile('prompt')
  keepFile('prompt', OTHER, 'Other.mkv')
  await open(true, [made(MINE, 'Mine.mkv'), made(OTHER, 'Other.mkv')])
  await expect.poll(notice).toEqual([['Allow Mine.mkv', 'Remove'], ['Allow Other.mkv', 'Remove']])
  document.querySelector<HTMLElement>('.storage-warning [aria-label="Other.mkv"] button:last-child')!.click()
  await expect.poll(() => engine.double.posted.filter((message) => message.type.startsWith('remove'))).toEqual([{ type: 'remove-missing', infoHash: OTHER }])
  engine.double.say({ type: 'list', list: [made(MINE, 'Mine.mkv')] })
  await expect.poll(notice).toEqual([['Allow Mine.mkv', 'Remove']])
})

it('keeps each Remove on the line of its own name, on a phone too', async () => {
  const long = 'A.Film.With.A.Very.Long.Release.Name.2026.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-GROUP.mkv'
  keepFile('prompt')
  keepFile('prompt', OTHER, long)
  const phone = document.createElement('div')
  phone.style.width = '360px'
  document.body.append(phone)
  await open(true, [made(MINE, 'Mine.mkv'), made(OTHER, long)], phone)
  await expect.poll(notice).toEqual([['Allow Mine.mkv', 'Remove'], [`Allow ${long}`, 'Remove']])
  const card = document.querySelector('.storage-warning')!.getBoundingClientRect()
  const lines = [...document.querySelectorAll('.storage-warning .source')].map((line) => [...line.querySelectorAll('button')].map((button) => button.getBoundingClientRect()))
  for (const [allow, remove] of lines) {
    expect(remove!.top).toBe(allow!.top)
    expect(remove!.left).toBeGreaterThanOrEqual(allow!.right)
    expect(remove!.right).toBeLessThanOrEqual(card.right)
  }
  expect(lines[1]![0]!.top).toBeGreaterThanOrEqual(lines[0]![0]!.bottom)
})
