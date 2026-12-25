import type { Persisted } from '../../src/torrent/library'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { delMany, get, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { LIST_KEY, placesKey } from '../../src/torrent/library'

/** The person points at the files of a film that is missing from their folder. */

const HASH = 'a'.repeat(40)
const FILM = { name: 'Film.mkv', size: 4 }
const EXTRAS = { name: 'Extras.mkv', size: 2 }

let entry: Persisted
let framed: boolean
/** What the engine answers, an error when it never does. */
let answer: boolean | Error
/** What it was given and told, in order. */
let told: unknown[]

const names = (handles: FileSystemHandle[] = []) => handles.map(({ name }) => name)
const places = async () => Object.entries(await get<Record<number, FileSystemHandle>>(placesKey(HASH)) ?? {}).map(([index, { name }]) => `${index}: ${name}`)
const kept = async () => ({ folders: names(await get('ripple:folders')), places: await places() })

const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { cb([entry]); return () => {} }
    if (key === 'setFolders') return (folders: FileSystemHandle[], waiting: boolean) => { told.push({ folders: names(folders), waiting }) }
    if (key === 'findFiles') return async (infoHash: string) => {
      const asked: { find: string, places?: string[] } = { find: infoHash }
      told.push(asked)
      asked.places = await places()
      if (answer instanceof Error) throw answer
      return answer
    }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    return key === 'owns' ? () => true : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()), getTorrentClient: () => client,
}))
vi.mock('../../src/torrent/torrent-file-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/torrent-file-sync')>()),
  keepSyncedTorrentFile: async () => { told.push('.torrent') },
}))
vi.mock('../../src/utils/framed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/framed')>()), isFramed: () => framed,
}))

const { default: Home } = await import('../../src/router/home')

const directory = async (name: string) => (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true })
/** The person's own file, `size` bytes long. */
const file = async (name: string, size: number) => {
  const handle = await (await directory('elsewhere')).getFileHandle(name, { create: true })
  const writable = await handle.createWritable()
  await writable.write(new Uint8Array(size))
  await writable.close()
  return handle
}

beforeEach(async () => {
  framed = false
  answer = true
  told = []
  entry = { infoHash: HASH, magnet: 'magnet:?xt=urn:btih:' + HASH, savePath: '/native/' + HASH, addedAt: 1, started: false, name: 'Film', files: [FILM] }
  await set('ripple:folder', await directory('picked'))
  await set(LIST_KEY, [entry])
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await delMany(['ripple:folder', 'ripple:folders', LIST_KEY, placesKey(HASH)])
  const root = await navigator.storage.getDirectory()
  for (const name of ['picked', 'elsewhere', 'before']) await root.removeEntry(name, { recursive: true }).catch(() => {})
})

const button = (text: string) => [...document.querySelectorAll('button')].find((each) => each.textContent?.trim() === text)
/** Opens the film's options in the library. */
const options = async () => {
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await expect.poll(() => document.querySelector('button[aria-label="Options for Film"]')).not.toBeNull()
  document.querySelector<HTMLElement>('button[aria-label="Options for Film"]')!.click()
  await expect.poll(() => button('Download to this device')).toBeDefined()
}
/** Presses `label` there, the person answering the picker with `picks`: what each picker was opened with. */
const point = async (label: string, picks: () => Promise<unknown>) => {
  const opened: unknown[] = []
  const picker = (kind: string) => (asked: { startIn?: FileSystemHandle }) => {
    opened.push({ kind, ...asked, startIn: asked.startIn?.name })
    return picks()
  }
  vi.stubGlobal('showOpenFilePicker', picker('file'))
  vi.stubGlobal('showDirectoryPicker', picker('folder'))
  await options()
  await expect.poll(() => button(label)).toBeDefined()
  button(label)!.click()
  await expect.poll(() => opened.length).toBe(1)
  return opened[0]
}
const toast = () => document.querySelector('.toast')?.textContent

it('one file: they pick it, and the engine shares it from there', async () => {
  const mine = await file('My film.mkv', FILM.size)
  expect(await point('Find the file', async () => [mine])).toEqual({ kind: 'file', startIn: 'picked' })
  await expect.poll(() => told).toEqual(['.torrent', { folders: ['picked'], waiting: false }, { find: HASH, places: ['0: My film.mkv'] }])
  await expect.poll(kept).toEqual({ folders: [], places: ['0: My film.mkv'] })
  expect(toast()).toBeUndefined()
})

it('one file of another size: it is turned down at once', async () => {
  const other = await file('Other.mkv', FILM.size + 1)
  await point('Find the file', async () => [other])
  await expect.poll(toast).toBe('No matching files')
  expect(told).toEqual([])
  await expect.poll(kept).toEqual({ folders: [], places: [] })
})

it('several files: they pick the folder they are in, only to be read', async () => {
  entry = { ...entry, files: [FILM, EXTRAS] }
  expect(await point('Find the files', () => directory('elsewhere'))).toEqual({ kind: 'folder', mode: 'read', startIn: 'picked' })
  await expect.poll(() => told).toEqual(['.torrent', { folders: ['picked', 'elsewhere'], waiting: false }, { find: HASH, places: [] }])
  await expect.poll(kept).toEqual({ folders: ['elsewhere'], places: [] })
  expect(toast()).toBeUndefined()
})

it.each([
  ['are not the ones', false],
  ['get no answer', new Error('timed out')],
])('files that %s: they are told, and only what was kept before stays', async (_, says) => {
  answer = says
  await set('ripple:folders', [await directory('before')])
  const mine = await file('My film.mkv', FILM.size)
  await point('Find the file', async () => [mine])
  await expect.poll(toast).toBe('No matching files')
  await expect.poll(kept).toEqual({ folders: ['before'], places: [] })
})

it.each(['elsewhere', 'before'])('the files are not in the folder "%s": only a folder kept before stays', async (name) => {
  answer = false
  entry = { ...entry, files: [FILM, EXTRAS] }
  await set('ripple:folders', [await directory('before')])
  await point('Find the files', () => directory(name))
  await expect.poll(toast).toBe('No matching files')
  await expect.poll(kept).toEqual({ folders: ['before'], places: [] })
})

it('a picker they close says and keeps nothing', async () => {
  await point('Find the file', () => Promise.reject(new DOMException('closed', 'AbortError')))
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(toast()).toBeUndefined()
  expect(told).toEqual([])
})

it('in a frame, where no picker can open, only Download is offered', async () => {
  framed = true
  await options()
  expect(button('Find the file')).toBeUndefined()
})
