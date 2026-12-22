import type { Persisted } from '../../src/torrent/library'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'

/** What Save writes for a pack in the library, on a made-up engine. A read of a file left out would download it. */

const MiB = 1 << 20
const HASH = 'a'.repeat(40)
const MAGNET = 'magnet:?xt=urn:btih:' + HASH

/** The files of the pack that were chosen, or undefined for all of them. */
let chosen: number[] | undefined
// the engine counts the padding after the first episode as its file 1
const FILES = [['E01.mkv', 0, MiB / 2], ['.pad/1', MiB / 2, MiB / 2], ['E02.mkv', MiB, MiB], ['E03.mkv', 2 * MiB, MiB]] as const
const entry = (): Persisted => ({ infoHash: HASH, magnet: MAGNET, savePath: '/dl/' + HASH, addedAt: 1, started: true, paused: false, ephemeral: false, wantedFiles: chosen })
const pack = () => {
  const pieces = (chosen ?? [0, 2, 3]).map((file) => FILES[file]![1] / MiB)
  const held = pieces.length * MiB
  return {
    handle: 1, magnet: MAGNET + '&dn=Pack',
    files: { storageIndex: 1, pieceLength: MiB, numPieces: 3, totalSize: 3 * MiB, contentSize: 2.5 * MiB, files: FILES.map(([path, offset, size]) => ({ path, offset, size, pad: path.startsWith('.pad') })) },
    status: { state: chosen ? 4 : 5, progress: 1, totalDone: held, totalWanted: held, totalWantedDone: held, downloadRate: 0, uploadRate: 0, numPeers: 0, numSeeds: 0, paused: false, flags: 0, activeSeconds: 0, seedingSeconds: 0, savePath: '/dl/' + HASH, numPiecesTotal: 3, numPiecesHave: pieces.length },
    bitfield: { numPieces: 3, pieceLength: MiB, length: 3 * MiB, pieces: Uint8Array.of(pieces.reduce((byte, piece) => byte | (0x80 >> piece), 0)) },
    recovery: null, userPaused: false, displayDownloadRate: 0,
  } as unknown as TorrentSnapshot
}

/** The files read for the save under way, by the engine's numbers, and what each finished save wrote. */
let read: Set<number>
let written: string[]
const client = new Proxy({}, {
  get: (_, key) => {
    if (key === 'onList') return (cb: (list: Persisted[]) => void) => { cb([entry()]); return () => {} }
    if (key === 'onState') return (cb: (state: TorrentSnapshot[]) => void) => { cb([pack()]); return () => {} }
    if (typeof key === 'string' && key.startsWith('on')) return () => () => {}
    if (key === 'read') return async (_handle: number, file: number, _offset: number, length: number) => {
      read.add(file)
      await new Promise((resolve) => setTimeout(resolve, 50))
      return new Uint8Array(length)
    }
    return key === 'owns' ? () => false : () => Promise.resolve()
  },
})
vi.mock('../../src/torrent/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/client')>()),
  getTorrentClient: () => client, runningTorrentClient: () => null,
}))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))

const { default: Home } = await import('../../src/router/home')

const press = async (selector: string, text = '') => {
  const found = () => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.startsWith(text))
  await expect.poll(found, { message: `${selector} ${text}` }).toBeTruthy()
  found()!.click()
}

it.each([
  ['the one episode chosen', [2], 'Save Pack to disk', 'Save to disk', 'E02.mkv from 2'],
  ['a zip of the two chosen', [0, 3], 'Save Pack as a zip', 'Save as a zip', 'Pack.zip from 0,3'],
  ['a zip of a whole pack', undefined, 'Save Pack as a zip', 'Save as a zip', 'Pack.zip from 0,2,3'],
])('writes %s, from its row and from its options', async (_, wanted, button, option, file) => {
  chosen = wanted
  written = []
  Object.assign(window, { showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => {
    read = new Set()
    return { createWritable: async () => ({ write: async () => {}, close: async () => { written.push(`${suggestedName} from ${[...read].join()}`) }, abort: async () => {} }) }
  } })
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  const progress = () => document.querySelector('.torrent .saving')?.textContent
  await press(`button[aria-label="${button}"]`)
  await expect.poll(progress).toMatch(/^\d+%$/)
  await expect.poll(progress).toBeUndefined()
  await press('button[aria-label="Options for Pack"]')
  await press('[role="dialog"] button', option)
  await expect.poll(() => written).toEqual([file, file])
})
