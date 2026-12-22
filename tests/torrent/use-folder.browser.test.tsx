import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { delMany, get, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { LIST_KEY, placesKey } from '../../src/torrent/library'
import { pageWork } from '../../src/utils/page-work'

/** The folders the person's films are in, as Settings changes them and as the engine is offered them. */

const HASH = 'a'.repeat(40)
const FILM: Persisted = { infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/native/' + HASH, saveTo: 'folder', addedAt: 1, started: true, paused: false }

let list: Persisted[]
const heard = new Set<(list: Persisted[]) => void>()
/** The library from now on, as the engine stores it and then tells each tab. */
const library = async (...films: Persisted[]) => {
  list = films
  await set(LIST_KEY, list)
  for (const cb of heard) cb(list)
}

/** What the engine was offered, by name. */
let offers: { folders: string[], waiting: boolean }[]
const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { heard.add(cb); cb(list); return () => { heard.delete(cb) } }
    if (key === 'setFolders') return (folders: FileSystemDirectoryHandle[], waiting: boolean) => { offers.push({ folders: folders.map(({ name }) => name), waiting }) }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    return key === 'owns' ? () => true : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))
// the runner puts every test in a frame, where no folder can be chosen
vi.mock('../../src/utils/framed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/framed')>()), isFramed: () => false,
}))

const { default: Settings } = await import('../../src/router/settings')
const { FolderWork } = await import('../../src/router/folder-work')

const NAMES = ['first', 'second']
const directory = async (name: string) => (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true })
const press = (text: string) => userEvent.click([...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)!)
/** The person picks this folder in place of the one named on the button. */
const choose = async (name: string, instead: string) => {
  vi.stubGlobal('showDirectoryPicker', () => directory(name))
  await press(instead)
}

beforeEach(async () => {
  offers = []
  await library(FILM)
  await set('ripple:folder', await directory('first'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await delMany(['ripple:folder', 'ripple:folders', LIST_KEY, placesKey(HASH)])
  const root = await navigator.storage.getDirectory()
  for (const name of NAMES) await root.removeEntry(name, { recursive: true }).catch(() => {})
})

const open = async () => {
  await render(<IntlRoot><MemoryRouter><Settings/><FolderWork/></MemoryRouter></IntlRoot>)
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first'], waiting: false })
}

it('films in a folder go on being read there once another one is chosen, or the first again', async () => {
  await open()
  await choose('second', 'first')
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['second', 'first'], waiting: false })
  await choose('first', 'second')
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first', 'second'], waiting: false })
})

it('films in a folder go on being read there after Stop, and it is kept no longer than they are listed', async () => {
  await open()
  await press('Stop')
  await expect.poll(() => document.body.textContent).toContain('Choose folder')
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first'], waiting: false })
  await library()
  await expect.poll(() => offers.at(-1)).toEqual({ folders: [], waiting: false })
  expect(await get('ripple:folders')).toBeUndefined()
})

it('Stop keeps the folder a film is being moved to', async () => {
  await library({ ...FILM, savePath: '/dl/' + HASH })
  await open()
  let land = () => {}
  const move = pageWork(() => new Promise<void>((resolve) => { land = resolve }))
  await press('Stop')
  await expect.poll(() => document.body.textContent).toContain('Choose folder')
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first'], waiting: false })
  land()
  await move
})

it('Stop keeps no folder without a film in it', async () => {
  await library({ ...FILM, savePath: '/dl/' + HASH })
  await open()
  await press('Stop')
  await expect.poll(() => offers.at(-1)).toEqual({ folders: [], waiting: false })
})

it('the engine is offered what may be read once that is known, and waits while a folder or a found film may not', async () => {
  const refused = new Set(['first', 'Found.mkv'])
  // reading is enough
  vi.spyOn(FileSystemHandle.prototype as unknown as { queryPermission: (asked: { mode: string }) => Promise<PermissionState> }, 'queryPermission')
    .mockImplementation(async function (this: FileSystemHandle, { mode }) { return mode !== 'read' || refused.has(this.name) ? 'prompt' : 'granted' })
  await set('ripple:folders', [await directory('second')])
  await set(placesKey(HASH), { 0: await (await directory('second')).getFileHandle('Found.mkv', { create: true }) })
  await render(<IntlRoot><MemoryRouter><FolderWork/></MemoryRouter></IntlRoot>)
  await expect.poll(() => offers.length).toBeGreaterThan(0)
  expect(offers[0]).toEqual({ folders: ['second'], waiting: true })
  // another tab says so each time the person allows one there
  const tab = new BroadcastChannel('ripple:folder-changed')
  refused.delete('first')
  tab.postMessage(null)
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first', 'second'], waiting: true })
  refused.delete('Found.mkv')
  tab.postMessage(null)
  await expect.poll(() => offers.at(-1)).toEqual({ folders: ['first', 'second'], waiting: false })
  // each offer has the engine go through every folder again
  const before = offers.length
  tab.postMessage(null)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(offers.length).toBe(before)
  tab.close()
})
