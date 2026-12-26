import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from '@vitest/browser/context'
import { delMany, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { LIST_KEY, copiedKey, placesKey } from '../../src/torrent/library'

/** What the library says once Chrome ended its permission for the folder, as it does when Ripple's last tab closes. */

const SIZE = 1 << 20
const HASH = 'a'.repeat(40)
const MAGNET = 'magnet:?xt=urn:btih:' + HASH

/** Where the engine has the one film, whether it is whole or had no room, what storage holds and the names Chrome allows. */
let savePath: string
let whole: boolean
let refused: boolean
let usedBytes: number
let allowed: string[]

const entry = (): Persisted => ({ infoHash: HASH, magnet: MAGNET, savePath, addedAt: 1, started: true, paused: false, ephemeral: false })
const film = () => ({
  handle: 1, magnet: MAGNET + '&dn=Film',
  files: { storageIndex: 1, pieceLength: SIZE / 2, numPieces: 2, totalSize: SIZE, contentSize: SIZE, files: [{ path: 'Film.mkv', size: SIZE, offset: 0, pad: false }] },
  status: { state: whole ? 5 : 3, progress: whole ? 1 : 0.5, totalDone: whole ? SIZE : SIZE / 2, totalWanted: SIZE, totalWantedDone: whole ? SIZE : SIZE / 2, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath, numPiecesTotal: 2, numPiecesHave: whole ? 2 : 1 },
  bitfield: { numPieces: 2, pieceLength: SIZE / 2, length: SIZE, pieces: Uint8Array.of(whole ? 0xc0 : 0x80) },
  recovery: refused ? { reason: 'error', attempt: 1, retryAt: Date.now() + 60_000 } : null, refused, userPaused: false, displayDownloadRate: 0,
} as unknown as TorrentSnapshot)

const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { cb([entry()]); return () => {} }
    if (key === 'onState') return (cb: (state: TorrentSnapshot[]) => void) => { cb([film()]); return () => {} }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    return key === 'owns' ? () => true : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
vi.mock('../../src/torrent/use-storage-usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/use-storage-usage')>()),
  useStorageUsage: () => ({ usedBytes, limitBytes: 10_000_000_000 }),
}))
// the runner puts every test in a frame, where no folder can be chosen
vi.mock('../../src/utils/framed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/framed')>()), isFramed: () => false,
}))

const { default: Home } = await import('../../src/router/home')

const handles = FileSystemHandle.prototype as unknown as Record<'queryPermission' | 'requestPermission', () => Promise<PermissionState>>

const directory = async (name: string) => (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true })

beforeEach(async () => {
  savePath = '/native/' + HASH
  whole = true
  refused = false
  usedBytes = 0
  allowed = []
  vi.spyOn(handles, 'queryPermission').mockImplementation(async function (this: FileSystemHandle) { return allowed.includes(this.name) ? 'granted' : 'prompt' })
  vi.spyOn(handles, 'requestPermission').mockImplementation(async function (this: FileSystemHandle) { allowed.push(this.name); return 'granted' })
  await set('ripple:folder', await directory('picked'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await delMany(['ripple:folder', 'ripple:folders', LIST_KEY, copiedKey(HASH), placesKey(HASH)])
  const root = await navigator.storage.getDirectory()
  for (const name of ['picked', 'before', 'older']) await root.removeEntry(name, { recursive: true }).catch(() => {})
})

/** The library once it shows its film and heard what Chrome says of the folder. */
const open = async () => {
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await expect.poll(() => document.querySelectorAll('.torrent').length).toBe(1)
  await expect.poll(() => vi.mocked(handles.queryPermission).mock.calls.length).toBeGreaterThan(0)
  // time to draw the answer, for a test that expects nothing drawn
  await new Promise((resolve) => setTimeout(resolve, 200))
}

/** The title and the buttons of every notice over the library. */
const notices = () => [...document.querySelectorAll('.storage-warning')].map((notice) => [...notice.querySelectorAll('strong, button')].map((each) => each.textContent))

it.each([
  ['a film in the folder', '/native/'],
  ['a finished film that is copied there', '/dl/'],
])('asks for the folder again for %s, until it is allowed', async (_, root) => {
  savePath = root + HASH
  await open()
  await expect.poll(notices).toEqual([['Waiting for access to picked', 'Allow picked']])
  document.querySelector<HTMLElement>('.storage-warning button')!.click()
  await expect.poll(notices).toEqual([])
  expect(allowed).toEqual(['picked'])
  expect(handles.requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' })
})

describe('with two folders chosen before, and a film found in neither', () => {
  beforeEach(async () => {
    allowed = ['picked']
    await set('ripple:folders', [await directory('before'), await directory('older')])
    await set(LIST_KEY, [entry()])
    await set(placesKey(HASH), { 0: await (await directory('picked')).getFileHandle('My film.mkv', { create: true }) })
  })

  it('asks for one at a time, folders first and the film by its name', async () => {
    await open()
    for (const name of ['before', 'older', 'My film.mkv']) {
      await expect.poll(notices).toEqual([['Waiting for access to ' + name, 'Allow ' + name]])
      document.querySelector<HTMLElement>('.storage-warning button')!.click()
    }
    await expect.poll(notices).toEqual([])
    // nothing is ever written there
    expect(vi.mocked(handles.requestPermission).mock.calls.flat()).toEqual(Array(3).fill({ mode: 'read' }))
  })

  it('asks no more once Chrome allowed them all with one', async () => {
    vi.mocked(handles.requestPermission).mockImplementation(async () => { allowed.push('before', 'older', 'My film.mkv'); return 'granted' })
    await open()
    await expect.poll(notices).toEqual([['Waiting for access to before', 'Allow before']])
    document.querySelector<HTMLElement>('.storage-warning button')!.click()
    await expect.poll(notices).toEqual([])
  })

  it('asks for the folder new films go to first', async () => {
    allowed = []
    await open()
    await expect.poll(notices).toEqual([['Waiting for access to picked', 'Allow picked']])
  })

  it('fits a long file name on a phone', async () => {
    const name = 'The.Cabinet.of.Dr.Caligari.1920.RESTORED.2160p.UHD.BluRay.x265.10bit.HDR-EXAMPLE.mkv'
    await set(placesKey(HASH), { 0: await (await directory('picked')).getFileHandle(name, { create: true }) })
    await set('ripple:folders', [])
    await page.viewport(390, 844)
    try {
      await open()
      await expect.poll(notices).toEqual([['Waiting for access to ' + name, 'Allow ' + name]])
      const notice = document.querySelector('.storage-warning')!
      expect(notice.scrollWidth).toBe(notice.clientWidth)
    } finally {
      await page.viewport(1280, 720)
    }
  })

  it('asks nothing while no film runs from a folder', async () => {
    savePath = '/dl/' + HASH
    await open()
    expect(notices()).toEqual([])
  })
})

it.each([
  ['not finished', () => { whole = false }],
  ['copied there before', () => set(copiedKey(HASH), {})],
])('says nothing of the folder while its one film is %s', async (_, given) => {
  savePath = '/dl/' + HASH
  await given()
  await open()
  expect(notices()).toEqual([])
})

it.each([
  ['no Save for a film in the folder, allowed or not', '/native/', 0],
  ['Save for one in browser storage', '/dl/', 1],
])('offers %s', async (_, root, count) => {
  savePath = root + HASH
  await open()
  expect(document.querySelectorAll('button[aria-label="Save Film to disk"]').length).toBe(count)
})

it.each([
  ['room runs low', () => { usedBytes = 9_000_000_000 }],
  ['the browser has no room for the film', () => { refused = true }],
])('leaves the button to the storage warning while %s', async (_, given) => {
  given()
  await open()
  const said = notices().flat()
  expect(said).toContain('Running out of room')
  expect(said).not.toContain('Waiting for access to picked')
  expect(said.filter((text) => text?.startsWith('Allow'))).toEqual(['Allow picked'])
})
