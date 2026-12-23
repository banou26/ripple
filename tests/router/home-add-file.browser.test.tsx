import type { Persisted } from '../../src/torrent/library'
import type { EngineDouble } from '../plugins/engine-double'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { magnetInfoHash } from '../../src/torrent/magnet'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { entry } from '../plugins/engine-double'

/**
 * A .torrent handed to a library that lists its torrent already. A private torrent that is not on this device starts
 * from that file alone, and its Download asks for it when the account has none. The page is the real one, the engine
 * made up.
 */
const engine = vi.hoisted(() => ({ double: undefined as unknown as EngineDouble }))
vi.mock('idb-keyval', async () => (await import('../plugins/engine-double')).memoryStore().module)
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  engine.double = (await import('../plugins/engine-double')).engineDouble(real)
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => null }
})
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const { default: Home } = await import('../../src/router/home')

const FILE = new TextEncoder().encode(`d4:infod6:lengthi16384e4:name8:Film.mkv12:piece lengthi16384e6:pieces20:${'x'.repeat(20)}7:privatei1eee`)
const HASH = magnetInfoHash((await readTorrentFile(FILE))!.magnet)!
const LISTED: Partial<Persisted> = { name: 'Film.mkv', started: false, private: true }

// with no question, whose answer would be one more step
beforeEach(() => localStorage.setItem('ripple:add-dialog', '0'))
afterEach(() => localStorage.clear())

it.each([
  ['is taken by a private one that is not on this device', LISTED, 'Film.torrent added', 1],
  ['is not needed by one that starts from its magnet', { ...LISTED, private: undefined }, 'Already in your list', 0],
  ['is not needed by one made here', { ...LISTED, saveTo: 'source', savePath: '/source/' + HASH }, 'Already in your list', 0],
  ['is not needed by one this device runs', { ...LISTED, started: true }, 'Already in your list', 0],
] as const)('a .torrent %s', async (_, over, said, taken) => {
  engine.double.posted.length = 0
  engine.double.start([entry(HASH, over)])
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await expect.poll(() => document.querySelectorAll('.torrent').length).toBe(1)
  await userEvent.upload(document.querySelector<HTMLInputElement>('label.file-button input[type=file]')!, new File([FILE], 'Film.torrent'))
  await expect.poll(() => document.querySelector('.toast')?.textContent).toBe(said)
  expect(engine.double.posted.filter((message) => message.type === 'add-torrent-file')).toHaveLength(taken)
})
