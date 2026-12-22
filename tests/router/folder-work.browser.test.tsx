import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { delMany, set } from 'idb-keyval'
import { flushSync } from 'react-dom'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { LIST_KEY, copiedKey, placesKey } from '../../src/torrent/library'

/**
 * What a visit to Ripple does in the person's folder, which is a directory of browser storage here, with one finished
 * torrent on a made-up engine: a film, and its extras when they are ticked too.
 */

const SIZE = 100_000
const HASH = 'a'.repeat(40)
const MAGNET = 'magnet:?xt=urn:btih:' + HASH

/** Where the engine has the torrent: moved to the folder, or in browser storage. */
let savePath: string
/** The place chosen for it. */
let saveTo: Persisted['saveTo']
let ticked: number[]
/** Whether the engine answers a read. */
let reads: boolean
let picked: FileSystemDirectoryHandle
/** Whether the engine was given the folder, after which each report has the page look at what it may do there. */
let given: boolean
/** Whether the engine was told to read the film from its new place, which drops the copy at the old one. */
let relocated: boolean

const entry = (): Persisted => ({
  infoHash: HASH, magnet: MAGNET, savePath, saveTo,
  addedAt: 1, started: true, paused: false, ephemeral: false, wantedFiles: ticked,
})
// a torrent restored from its saved state is reported whole, whatever is on disk, until the engine has looked there
const film = () => ({
  handle: 1, magnet: MAGNET + '&dn=Film',
  files: {
    storageIndex: 1, pieceLength: SIZE, numPieces: 2, totalSize: 2 * SIZE, contentSize: 2 * SIZE,
    files: ['Film.mkv', 'Extras.mkv'].map((path, index) => ({ path, size: SIZE, offset: index * SIZE, pad: false })),
  },
  status: { state: 5, progress: 1, totalDone: 2 * SIZE, totalWanted: 2 * SIZE, totalWantedDone: 2 * SIZE, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath, numPiecesTotal: 2, numPiecesHave: 2 },
  bitfield: { numPieces: 2, pieceLength: SIZE, length: 2 * SIZE, pieces: Uint8Array.of(0xc0) },
  recovery: null, userPaused: false, displayDownloadRate: 0,
} as unknown as TorrentSnapshot)

const heard = new Set<(state: TorrentSnapshot[]) => void>()
const report = () => { for (const cb of heard) cb([film()]) }
const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { cb([entry()]); return () => {} }
    if (key === 'onState') return (cb: (state: TorrentSnapshot[]) => void) => { heard.add(cb); cb([film()]); return () => { heard.delete(cb) } }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    if (key === 'read') return async (_handle: number, _file: number, offset: number, length: number) => {
      if (!reads) throw new Error('no answer')
      if (!savePath.startsWith('/native/')) return new Uint8Array(length).fill(7)
      const held = await (await picked.getFileHandle('Film.mkv')).getFile()
      if (held.size < offset + length) throw new Error('Film.mkv ended early')
      return new Uint8Array(await held.slice(offset, offset + length).arrayBuffer())
    }
    if (key === 'relocate') return () => { relocated = true }
    if (key === 'setLocation') return (_infoHash: string, to: Persisted['saveTo']) => { saveTo = to }
    if (key === 'setFolders') return (folders: FileSystemDirectoryHandle[]) => { given ||= !!folders.length }
    return key === 'owns' ? () => true : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => client,
}))

const { FolderWork, onFolderNews, useSavedToFolder } = await import('../../src/router/folder-work')

/** The person picks a folder with nothing in it. */
const pick = async (name: string) => {
  const root = await navigator.storage.getDirectory()
  await root.removeEntry(name, { recursive: true }).catch(() => {})
  picked = await root.getDirectoryHandle(name, { create: true })
  await set('ripple:folder', picked)
}

/** Where Ripple keeps each torrent's files in browser storage, by info hash. */
const browserStorage = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('dl', { create: true })

const put = async (name: string, size = SIZE) => {
  const writable = await (await picked.getFileHandle(name, { create: true })).createWritable()
  await writable.write(new Uint8Array(size).fill(7))
  await writable.close()
}

beforeEach(async () => {
  saveTo = undefined
  ticked = [0]
  reads = true
  relocated = false
  await pick('picked')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await delMany(['ripple:folder', 'ripple:folders', LIST_KEY, copiedKey(HASH), placesKey(HASH)])
  await (await browserStorage()).removeEntry(HASH, { recursive: true }).catch(() => {})
})

const Counted = () => <output>{useSavedToFolder().size}</output>

/** One visit with the folder allowed: what it said, the folder after it, and whether the torrent counts as saved there. */
const visit = async () => {
  given = false
  const said: string[] = []
  const quiet = onFolderNews((text) => { said.push(text) })
  const locks = vi.spyOn(navigator.locks, 'request')
  // a copy or a check holds the torrent's lock from its first look into the folder to its end
  const works = () => locks.mock.calls.flatMap(([name], at) => (name === `ripple:folder-sync:${HASH}` ? [locks.mock.results[at]!.value as Promise<unknown>] : []))
  const screen = await render(<IntlRoot><MemoryRouter><FolderWork/><Counted/></MemoryRouter></IntlRoot>)
  await expect.poll(() => given).toBe(true)
  // the engine reports twice a second, and no later report may write again
  for (let reports = 0; reports < 3; reports++) {
    await Promise.allSettled(works())
    await new Promise((resolve) => setTimeout(resolve))
    flushSync(report)
  }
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
  beforeEach(() => { savePath = '/native/' + HASH; saveTo = 'folder' })

  it('is left alone there, so one the person renamed gets no empty file of its old name', async () => {
    await put('My film.mkv')
    const looks = vi.spyOn(FileSystemDirectoryHandle.prototype, 'getFileHandle')
    expect(await visit()).toEqual({ said: [], folder: ['My film.mkv: 100000'], saved: false })
    expect(looks).not.toHaveBeenCalled()
  })

  describe('and renamed there, before another folder was chosen', () => {
    /** Shows the film moving back into browser storage: what it said, and its bytes there. */
    const movesBack = async () => {
      const said: string[] = []
      const quiet = onFolderNews((text) => { said.push(text) })
      const screen = await render(<IntlRoot><MemoryRouter><FolderWork/></MemoryRouter></IntlRoot>)
      const settled = async () => {
        await expect.poll(() => said).toEqual(['Film moved into browser storage'])
        await screen.unmount()
        quiet()
        const there = await (await (await browserStorage()).getDirectoryHandle(HASH)).getFileHandle('Film.mkv')
        return new Uint8Array(await (await there.getFile()).arrayBuffer())
      }
      return { said, settled }
    }

    beforeEach(async () => {
      await put('My film.mkv')
      await set(placesKey(HASH), { 0: await picked.getFileHandle('My film.mkv') })
      await set('ripple:folders', [picked])
      await pick('other')
      saveTo = 'browser'
      await set(LIST_KEY, [entry()])
    })

    it('moves back into the browser whole', async () => {
      expect(await (await movesBack()).settled()).toEqual(new Uint8Array(SIZE).fill(7))
    })

    it('waits to move back until that folder is allowed again', async () => {
      let refused = true
      vi.spyOn(FileSystemHandle.prototype as unknown as { queryPermission: () => Promise<PermissionState> }, 'queryPermission')
        .mockImplementation(async function (this: FileSystemHandle) { return refused && this.name !== 'other' ? 'prompt' : 'granted' })
      const { said, settled } = await movesBack()
      await new Promise((resolve) => setTimeout(resolve, 300))
      report()
      expect({ said, saveTo }).toEqual({ said: [], saveTo: 'browser' })
      refused = false
      const tab = new BroadcastChannel('ripple:folder-changed')
      tab.postMessage(null)
      tab.close()
      expect(await settled()).toEqual(new Uint8Array(SIZE).fill(7))
    })
  })

  it('stays there when browser storage has no room to take it back, and leaves nothing in it', async () => {
    await put('Film.mkv')
    await put('Extras.mkv')
    const write = FileSystemFileHandle.prototype.createWritable
    let writes = 0
    vi.spyOn(FileSystemFileHandle.prototype, 'createWritable').mockImplementation(function (this: FileSystemFileHandle) {
      return ++writes === 1 ? write.call(this) : Promise.reject(new DOMException('no room', 'QuotaExceededError'))
    })
    const said: string[] = []
    const quiet = onFolderNews((text) => { said.push(text) })
    ticked = [0, 1]
    saveTo = 'browser'
    const screen = await render(<IntlRoot><MemoryRouter><FolderWork/></MemoryRouter></IntlRoot>)
    await expect.poll(() => said).toEqual(['Moving Film failed'])
    await screen.unmount()
    quiet()
    expect(saveTo).toBe('folder')
    await expect((await browserStorage()).getDirectoryHandle(HASH)).rejects.toThrow()
  })
})

describe('a film auto-save copies to the folder', () => {
  const copied = { said: ['Film saved to picked'], folder: ['Film.mkv: 100000'], saved: true }

  beforeEach(() => { savePath = '/dl/' + HASH })

  it('is copied once, so one the person takes out stays out and no longer counts as there', async () => {
    expect(await visit()).toEqual(copied)
    expect(await visit()).toEqual({ ...copied, said: [] })
    await picked.removeEntry('Film.mkv')
    expect(await visit()).toEqual({ said: [], folder: [], saved: false })
  })

  it('replaces no file the person has under its name, and lands once they move theirs away', async () => {
    await put('Film.mkv', 60_000)
    ticked = [0, 1]
    // however often it looks again
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 10 * 60_000))
    expect(await visit()).toEqual({ said: ['Another Film.mkv is already in picked'], folder: ['Extras.mkv: 100000', 'Film.mkv: 60000'], saved: false })
    // the one that did land is not written again after they take it out
    await picked.removeEntry('Extras.mkv')
    await picked.removeEntry('Film.mkv')
    expect(await visit()).toEqual({ said: ['Film saved to picked'], folder: ['Film.mkv: 100000'], saved: false })
  })

  it('stays in the browser when it is to move there and the person changed the copy', async () => {
    // one with a file left out never moves
    ticked = [0, 1]
    expect(await visit()).toMatchObject({ folder: ['Extras.mkv: 100000', 'Film.mkv: 100000'] })
    await put('Film.mkv', 100_020)
    saveTo = 'folder'
    const said: string[] = []
    const quiet = onFolderNews((text) => { said.push(text) })
    const screen = await render(<IntlRoot><MemoryRouter><FolderWork/></MemoryRouter></IntlRoot>)
    await expect.poll(() => said).toEqual(['Another Film.mkv is already in picked'])
    await screen.unmount()
    quiet()
    expect(relocated).toBe(false)
    expect((await (await picked.getFileHandle('Film.mkv')).getFile()).size).toBe(100_020)
  })

  it('is copied to another folder too', async () => {
    expect(await visit()).toEqual(copied)
    await pick('other')
    expect(await visit()).toEqual({ ...copied, said: ['Film saved to other'] })
  })

  it('is followed by a file ticked later, and stays out if the person took it out', async () => {
    expect(await visit()).toEqual(copied)
    await picked.removeEntry('Film.mkv')
    ticked = [0, 1]
    const extrasOnly = { folder: ['Extras.mkv: 100000'], saved: false }
    expect(await visit()).toEqual({ ...extrasOnly, said: ['Film saved to picked'] })
    expect(await visit()).toEqual({ ...extrasOnly, said: [] })
  })

  it('is copied again once the person ticks it again', async () => {
    ticked = [0, 1]
    expect(await visit()).toMatchObject({ folder: ['Extras.mkv: 100000', 'Film.mkv: 100000'] })
    await picked.removeEntry('Film.mkv')
    ticked = [1]
    expect(await visit()).toMatchObject({ said: [], folder: ['Extras.mkv: 100000'] })
    ticked = [0, 1]
    expect(await visit()).toMatchObject({ said: ['Film saved to picked'], folder: ['Extras.mkv: 100000', 'Film.mkv: 100000'] })
  })

  it('is copied at the next visit when a copy failed', async () => {
    reads = false
    expect(await visit()).toMatchObject({ said: ['Saving Film to picked failed, retrying'], saved: false })
    reads = true
    expect(await visit()).toEqual(copied)
  })

  it('is said to be saved even when the browser has no room left to remember it', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('no room', 'QuotaExceededError') })
    expect(await visit()).toEqual(copied)
  })
})
