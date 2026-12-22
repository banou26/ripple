import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { delMany, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { copiedKey } from '../../src/torrent/library'

/** What the library says once Chrome ended its permission for the folder, as it does when Ripple's last tab closes. */

const SIZE = 1 << 20
const HASH = 'a'.repeat(40)
const MAGNET = 'magnet:?xt=urn:btih:' + HASH

/** Where the engine has the one film, whether it is whole, what storage holds and what Chrome says of the folder. */
let savePath: string
let whole: boolean
let usedBytes: number
let permission: PermissionState

const entry = (): Persisted => ({ infoHash: HASH, magnet: MAGNET, savePath, addedAt: 1, started: true, paused: false, ephemeral: false })
const film = () => ({
  handle: 1, magnet: MAGNET + '&dn=Film',
  files: { storageIndex: 1, pieceLength: SIZE / 2, numPieces: 2, totalSize: SIZE, contentSize: SIZE, files: [{ path: 'Film.mkv', size: SIZE, offset: 0, pad: false }] },
  status: { state: whole ? 5 : 3, progress: whole ? 1 : 0.5, totalDone: whole ? SIZE : SIZE / 2, totalWanted: SIZE, totalWantedDone: whole ? SIZE : SIZE / 2, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath, numPiecesTotal: 2, numPiecesHave: whole ? 2 : 1 },
  bitfield: { numPieces: 2, pieceLength: SIZE / 2, length: SIZE, pieces: Uint8Array.of(whole ? 0xc0 : 0x80) },
  recovery: null, userPaused: false, displayDownloadRate: 0,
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

beforeEach(async () => {
  savePath = '/native/' + HASH
  whole = true
  usedBytes = 0
  permission = 'prompt'
  vi.spyOn(handles, 'queryPermission').mockImplementation(async () => permission)
  vi.spyOn(handles, 'requestPermission').mockImplementation(async () => (permission = 'granted'))
  await set('ripple:folder', await (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true }))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await delMany(['ripple:folder', copiedKey(HASH)])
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
  expect(permission).toBe('granted')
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

it('leaves the button to the storage warning while room runs low', async () => {
  usedBytes = 9_000_000_000
  await open()
  const said = notices().flat()
  expect(said).toContain('Running out of room')
  expect(said).not.toContain('Waiting for access to picked')
  expect(said.filter((text) => text?.startsWith('Allow'))).toEqual(['Allow picked'])
})
