import type { TorrentSnapshot } from '../../src/torrent/client'
import type { TransportHost } from '../../src/torrent/engine-protocol'
import type { Persisted } from '../../src/torrent/library'

import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'

/**
 * A question in the library, answered after another engine took over. The page and its client are the real ones and only
 * the engines are made up. An engine numbers its torrents in the order it meets them, so with one removed before them
 * Film2 and Film3 are 2 and 3 in the first engine, and 1 and 2 in the next.
 */
const MiB = 1 << 20
const hashOf = (name: string) => name.slice(-1).repeat(40)
/** Where the engines keep the films: `/dl/` is browser storage, `/native/` the person's folder. */
let place: string
const film = (handle: number, name: string): TorrentSnapshot => ({
  handle, magnet: `magnet:?xt=urn:btih:${hashOf(name)}&dn=${name}`,
  files: { storageIndex: handle, pieceLength: MiB, numPieces: 2, totalSize: 2 * MiB, contentSize: 2 * MiB, files: ['E1.mkv', 'E2.mkv'].map((path, index) => ({ path, size: MiB, offset: index * MiB, pad: false })) },
  status: { state: 5, progress: 1, totalDone: 2 * MiB, totalWanted: 2 * MiB, totalWantedDone: 2 * MiB, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath: place + hashOf(name) },
  bitfield: { numPieces: 2, pieceLength: MiB, length: 2 * MiB, pieces: Uint8Array.of(0xc0) },
  recovery: null, userPaused: false,
} as unknown as TorrentSnapshot)
const entry = (name: string): Persisted => ({
  infoHash: hashOf(name), magnet: `magnet:?xt=urn:btih:${hashOf(name)}&dn=${name}`, savePath: place + hashOf(name), name, addedAt: 1, started: true, paused: false,
})

const shared = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => shared.client, runningTorrentClient: () => null,
}))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const { createTorrentClient } = await import('../../src/torrent/client')
const { default: Home } = await import('../../src/router/home')

let client: ReturnType<typeof createTorrentClient>
/** What the engines did, naming each torrent as the one asked knows it. */
let done: string[]

/** An engine takes the place of any before it, and tells the page of its torrents. */
const startEngine = (torrents: Record<number, string>) => {
  let host!: TransportHost
  client.useTransport((next) => {
    host = next
    return {
      post: ({ type, handle, deleteFiles, fileIndex }) => {
        if (type === 'remove') done.push(`${torrents[handle]} removed${deleteFiles ? ' with its files' : ''}`)
        if (type === 'delete-local-files') done.push(`${torrents[handle]} lost its files`)
        if (type === 'delete-file') done.push(`${torrents[handle]} lost file ${fileIndex}`)
      },
      destroy: () => {},
    }
  }, true)
  host.message({ type: 'ready' })
  host.message({ type: 'list', list: Object.values(torrents).map(entry) })
  host.message({ type: 'state', torrents: Object.entries(torrents).map(([handle, name]) => film(Number(handle), name)) })
}

/** Presses the last `selector` whose words start with `text`, which is in the dialog opened last. */
const press = async (text: string, selector = 'button') => {
  const found = () => [...document.querySelectorAll<HTMLElement>(selector)].filter((element) => element.textContent?.trim().startsWith(text)).at(-1)
  await expect.poll(found, { message: `"${text}" is there to press` }).toBeTruthy()
  found()!.click()
}

const fromOptions = (item: string) => async () => {
  document.querySelector<HTMLElement>('button[aria-label="Options for Film2"]')!.click()
  await press(item, '[role="dialog"] button')
}
const secondFile = async () => {
  await press('Film2', '.torrent')
  await press('Content')
  await press('Delete', '.row.file button')
}

const open = async (where: string) => {
  place = where
  startEngine({ 2: 'Film2', 3: 'Film3' })
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await expect.poll(() => document.querySelectorAll('.torrent').length).toBe(2)
}
const question = () => document.querySelector('#confirm-title')?.textContent

beforeEach(() => {
  done = []
  shared.client = client = createTorrentClient()
})
afterEach(() => { client.destroy() })

it.each([
  ['a removal with its files', '/dl/', fromOptions('Remove and delete the files'), 'Remove Film2?', 'Remove and delete', 'Film2 removed with its files'],
  ['a removal that keeps the files', '/native/', fromOptions('Remove from the library'), 'Remove Film2 from the library?', 'Remove', 'Film2 removed'],
  ['Delete local files', '/dl/', fromOptions('Delete local files'), 'Delete local files for Film2?', 'Delete local files', 'Film2 lost its files'],
  ['deleting one file', '/dl/', secondFile, 'Delete ⁨E2.mkv⁩?', 'Delete', 'Film2 lost file 1'],
])('takes the torrent it was asked about: %s', async (_, where, ask, title, answer, outcome) => {
  await open(where)
  await ask()
  await expect.poll(question).toBe(title)
  startEngine({ 1: 'Film2', 2: 'Film3' })
  await press(answer, '[role="dialog"] button')
  await expect.poll(() => done).toEqual([outcome])
})

it('takes no other torrent once the one it was asked about is gone', async () => {
  await open('/dl/')
  await fromOptions('Remove and delete the files')()
  await expect.poll(question).toBe('Remove Film2?')
  startEngine({ 2: 'Film3' })
  await press('Remove and delete', '[role="dialog"] button')
  await expect.poll(question).toBeUndefined()
  // time for a command to go out, for a test that expects none
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(done).toEqual([])
})
