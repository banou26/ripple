import type { EngineDouble } from '../plugins/engine-double'

import { beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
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
const MINE = 'd'.repeat(40)

/** The file the torrent was made of, which the browser lets a page read at once, or after a click. */
const keepFile = (access: PermissionState) => {
  memory.store.set('ripple:source:' + MINE, {
    kind: 'file', name: 'Mine.mkv',
    getFile: async () => new File([new Uint8Array(1024)], 'Mine.mkv'),
    queryPermission: async () => access,
    requestPermission: async () => 'granted',
  })
}
/** Opens the library in the tab that runs the engine, or in another. */
const open = async (owns: boolean) => {
  engine.double.posted.length = 0
  engine.double.start([
    entry('a'.repeat(40), { name: 'Film' }),
    entry(MINE, { name: 'Mine.mkv', size: 1024, created: true, saveTo: 'source', savePath: '/source/' + MINE, format: 'v1', pieceLength: 16384 }),
  ], [FILM], owns)
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
}
const notice = () => [...document.querySelectorAll('.storage-warning button')].map((button) => button.textContent)
const handedOver = () => engine.double.posted.filter((message) => message.type === 'start-source').map((message) => message.infoHash)

beforeEach(() => { memory.store.clear() })

it.each([
  ['in the tab that runs the engine', true],
  ['in another tab', false],
])('is shared again after a click in the library, %s', async (_, owns) => {
  keepFile('prompt')
  await open(owns)
  await expect.poll(notice).toEqual(['Allow Mine.mkv'])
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
  await expect.poll(notice).toEqual(['Allow Mine.mkv'])
  engine.double.say({ type: 'state', torrents: [FILM, { handle: 2, magnet: 'magnet:?xt=urn:btih:' + MINE }].map(snapshot) })
  await expect.poll(notice).toEqual([])
  expect(handedOver()).toEqual([])
})
