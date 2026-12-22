import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { del, set } from 'idb-keyval'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'

/**
 * What a visit to Ripple does in the person's folder, which is a directory of browser storage here, with one finished
 * film on a made-up engine.
 */

const SIZE = 100_000
const HASH = 'a'.repeat(40)
const MAGNET = 'magnet:?xt=urn:btih:' + HASH

/** Where the engine has the film: moved to the folder, or in browser storage. */
let savePath: string
let picked: FileSystemDirectoryHandle

const entry = (): Persisted => ({
  infoHash: HASH, magnet: MAGNET, savePath, saveTo: savePath.startsWith('/native/') ? 'folder' : undefined,
  addedAt: 1, started: true, paused: false, ephemeral: false,
})
// a torrent restored from its saved state is reported whole, whatever is on disk, until the engine has looked there
const film = () => ({
  handle: 1, magnet: MAGNET + '&dn=Film',
  files: { storageIndex: 1, pieceLength: SIZE, numPieces: 1, totalSize: SIZE, contentSize: SIZE, files: [{ path: 'Film.mkv', size: SIZE, offset: 0, pad: false }] },
  status: { state: 5, progress: 1, totalDone: SIZE, totalWanted: SIZE, totalWantedDone: SIZE, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath, numPiecesTotal: 1, numPiecesHave: 1 },
  bitfield: { numPieces: 1, pieceLength: SIZE, length: SIZE, pieces: Uint8Array.of(0x80) },
  recovery: null, userPaused: false, displayDownloadRate: 0,
} as unknown as TorrentSnapshot)

const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { cb([entry()]); return () => {} }
    if (key === 'onState') return (cb: (state: TorrentSnapshot[]) => void) => { cb([film()]); return () => {} }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    if (key === 'read') return async (_handle: number, _file: number, offset: number, length: number) => {
      if (!savePath.startsWith('/native/')) return new Uint8Array(length).fill(7)
      const held = await (await picked.getFileHandle('Film.mkv')).getFile()
      if (held.size < offset + length) throw new Error('Film.mkv ended early')
      return new Uint8Array(await held.slice(offset, offset + length).arrayBuffer())
    }
    return key === 'owns' ? () => true : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))

const { FolderWork, onFolderNews, useSavedToFolder } = await import('../../src/router/folder-work')

const put = async (name: string) => {
  const writable = await (await picked.getFileHandle(name, { create: true })).createWritable()
  await writable.write(new Uint8Array(SIZE).fill(7))
  await writable.close()
}

beforeEach(async () => {
  const root = await navigator.storage.getDirectory()
  await root.removeEntry('picked', { recursive: true }).catch(() => {})
  picked = await root.getDirectoryHandle('picked', { create: true })
  await set('ripple:folder', picked)
})
afterEach(() => del('ripple:folder'))

const Counted = () => <output>{useSavedToFolder().size}</output>

/** One visit with the folder allowed: what it said, the folder after it, and whether the film counts as saved there. */
const visit = async () => {
  const said: string[] = []
  const quiet = onFolderNews((text) => { said.push(text) })
  const locks = vi.spyOn(navigator.locks, 'request')
  // a copy or a check holds the torrent's lock from its first look into the folder to its end
  const works = () => locks.mock.calls.flatMap(([name], at) => (name === `ripple:folder-sync:${HASH}` ? [locks.mock.results[at]!.value as Promise<unknown>] : []))
  const screen = await render(<IntlRoot><MemoryRouter><FolderWork/><Counted/></MemoryRouter></IntlRoot>)
  await expect.poll(() => works().length).toBeGreaterThan(0)
  await Promise.allSettled(works())
  const folder: string[] = []
  for await (const [name, handle] of (picked as unknown as { entries: () => AsyncIterable<[string, FileSystemFileHandle]> }).entries()) {
    folder.push(`${name}: ${(await handle.getFile()).size}`)
  }
  const saved = screen.container.querySelector('output')!.textContent !== '0'
  await screen.unmount()
  locks.mockRestore()
  quiet()
  return { said, folder: folder.sort(), saved }
}

describe('a film moved to the folder', () => {
  beforeEach(() => { savePath = '/native/' + HASH })

  it('counts as there while it is', async () => {
    await put('Film.mkv')
    expect(await visit()).toEqual({ said: [], folder: ['Film.mkv: 100000'], saved: true })
  })

  it('leaves no empty file of its old name once the person renamed it, and says nothing', async () => {
    await put('My film.mkv')
    expect(await visit()).toEqual({ said: [], folder: ['My film.mkv: 100000'], saved: false })
  })
})
