// A film in the person's own folder, opened from a link as the first page of a visit. Chrome ended its permission for the
// folder with Ripple's last tab, so the page says what it waits for and offers to allow it, as the library does. The
// folder is a directory of browser storage here, and the page, the offer to the engine and the reads are Ripple's own.
// `FolderWork`, which offers the folders on every page, is left out: it may do so only after the page's first read.
import type { Persisted } from '../../src/torrent/library'
import type { MeasurableStorage } from '../../src/torrent/opfs-storage'
import type { TorrentSnapshot } from '../../src/torrent/client'

import './local-player'

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { delMany, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { createHybridStorage } from '../../src/torrent/hybrid-storage'
import { LIST_KEY } from '../../src/torrent/library'

const HASH = 'a'.repeat(40)
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Film`
const SIZE = 1 << 20

/** What Chrome says of each folder. */
let permission: Record<string, PermissionState>
/** What a tab offered the engine last, and every error the engine answered a read with. */
let offered: readonly FileSystemDirectoryHandle[]
let refused: string[]
const storage = createHybridStorage({} as MeasurableStorage, () => offered)

const entry: Persisted = { infoHash: HASH, magnet: MAGNET, savePath: '/native/' + HASH, saveTo: 'folder', addedAt: 1, started: true, paused: false, ephemeral: false }
const methods: Record<string, unknown> = {
  newViewerId: () => 'page',
  owns: () => true,
  onList: (cb: (list: Persisted[]) => void) => { cb([entry]); return () => {} },
  // the engine restores a torrent from its saved state and looks at no file, so it reports the film whole
  onState: (cb: (rows: TorrentSnapshot[]) => void) => {
    cb([{
      handle: 1, magnet: MAGNET, recovery: null, userPaused: false, displayDownloadRate: 0,
      files: { storageIndex: 1, pieceLength: SIZE / 2, numPieces: 2, totalSize: SIZE, contentSize: SIZE, files: [{ path: 'Film.mkv', size: SIZE, offset: 0, pad: false }] },
      status: { state: 5, progress: 1, totalDone: SIZE, totalWanted: SIZE, totalWantedDone: SIZE, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath: '/native/' + HASH, numPiecesTotal: 2, numPiecesHave: 2 },
      bitfield: { numPieces: 2, pieceLength: SIZE / 2, length: SIZE, pieces: Uint8Array.of(0xc0) },
    } as unknown as TorrentSnapshot])
    return () => {}
  },
  setFolders: (folders: FileSystemDirectoryHandle[]) => { offered = folders },
  read: async (_: number, fileIndex: number, offset: number, len: number) => {
    try { return await storage.read(1, fileIndex, offset, len) } catch (error) { refused.push(String(error)); throw error }
  },
}
const client = new Proxy({}, {
  get: (_, key: string) => methods[key] ??= key.startsWith('on') ? () => () => {} : () => Promise.resolve(),
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))
// the runner puts every test in a frame, where no folder can be chosen
vi.mock('../../src/utils/framed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/framed')>()), isFramed: () => false,
}))
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => null }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
// a player that reads the start of its film, as the real one does first, with ripple's row beside it
const film = vi.hoisted(() => ({ said: '' }))
vi.mock('@banou/media-player', async () => {
  const { useEffect, useRef } = await import('react')
  type Props = { read?: (offset: number, size: number) => Promise<ArrayBuffer>, size?: number, overlay?: React.ReactNode }
  return {
    MediaPlayer: ({ read, size, overlay }: Props) => {
      const reader = useRef(read)
      useEffect(() => { reader.current = read })
      useEffect(() => {
        if (size) void reader.current!(0, 1000).then(() => { film.said = 'Plays Film.mkv' }, () => { film.said = 'Playback error' })
      }, [size])
      return <div>{overlay}</div>
    },
  }
})

const { default: DownloadPage } = await import('../../src/router/download')
const { default: Embed } = await import('../../src/router/embed')

// a link opened as its own page, which starts its save by itself
const selfOf = Object.getOwnPropertyDescriptor(window, 'self')!
beforeAll(() => { Object.defineProperty(window, 'self', { configurable: true, value: window.top }) })
afterAll(() => { Object.defineProperty(window, 'self', selfOf) })

type Asks = Record<'queryPermission' | 'requestPermission', (this: FileSystemHandle) => Promise<PermissionState>>
const folderNamed = async (name: string) => (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true })

beforeEach(async () => {
  permission = {}
  offered = []
  refused = []
  film.said = ''
  void storage.onNewStorage(1, '/native/' + HASH, [{ path: 'Film.mkv', size: SIZE }])
  const handles = FileSystemHandle.prototype as unknown as Asks
  vi.spyOn(handles, 'queryPermission').mockImplementation(async function (this: FileSystemHandle) { return permission[this.name] ?? 'granted' })
  vi.spyOn(handles, 'requestPermission').mockImplementation(async function (this: FileSystemHandle) { return (permission[this.name] = 'granted') })
  const writable = await (await (await folderNamed('picked')).getFileHandle('Film.mkv', { create: true })).createWritable()
  await writable.write(new Uint8Array(SIZE))
  await writable.close()
  await set('ripple:folder', await folderNamed('picked'))
  await set(LIST_KEY, [entry])
  // a service worker that takes the save, as sw.js does
  const worker = {
    postMessage: (data: { type: string }, transfer?: Transferable[]) => {
      if (data.type !== 'stream-open') return
      const port = transfer![0] as MessagePort
      port.onmessage = (event) => { if (event.data.type === 'chunk') port.postMessage({ type: 'pull' }) }
      port.postMessage({ type: 'stream-ready' })
      port.postMessage({ type: 'pull' })
    },
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ active: worker }), controller: worker, addEventListener: () => {}, removeEventListener: () => {} },
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
  await delMany(['ripple:folder', 'ripple:folders', LIST_KEY])
  const root = await navigator.storage.getDirectory()
  for (const name of ['picked', 'other']) await root.removeEntry(name, { recursive: true }).catch(() => {})
})

const says = () => /Saved Film\.mkv|Waiting for access to (?:picked|other)|The download stopped: .*/.exec(document.body.textContent ?? '')?.[0] ?? (film.said || null)

const open = async (page: string, link: string) => {
  const screen = await render(
    <IntlRoot>
      <MemoryRouter initialEntries={[`/watch?magnet=${btoa(MAGNET)}`]}>
        {page === 'player' ? <Embed/> : <DownloadPage magnet={MAGNET} selection={{ kind: 'all' }} linked={{}} link={link}/>}
      </MemoryRouter>
    </IntlRoot>,
  )
  // the download page waits 2 s before it starts, and tries a read that fails four times over 6 s
  await expect.poll(says, { timeout: 12_000 }).not.toBe(null)
  return screen
}

it.each([
  ['download page', 'Saved Film.mkv'],
  ['player', 'Plays Film.mkv'],
])('the %s waits for the folder, and goes on by itself once it is allowed', async (page, ends) => {
  permission.picked = 'prompt'
  const screen = await open(page, 'asks')
  expect(says()).toBe('Waiting for access to picked')
  // past the moment the download page starts by itself
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  expect({ says: says(), refused, played: film.said }).toEqual({ says: 'Waiting for access to picked', refused: [], played: '' })

  await screen.getByRole('button', { name: 'Allow picked' }).click()
  await expect.poll(says, { timeout: 12_000 }).toBe(ends)
  expect(refused).toEqual([])
}, 30_000)

it.each([
  ['download page', 'Saved Film.mkv'],
  ['player', 'Plays Film.mkv'],
])('the %s is not held up by a folder the film is not in', async (page, ends) => {
  await set('ripple:folders', [await folderNamed('other')])
  permission.other = 'prompt'
  await open(page, 'other waits')
  expect({ says: says(), refused }).toEqual({ says: ends, refused: [] })
}, 30_000)
