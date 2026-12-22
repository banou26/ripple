import type { EngineDouble } from '../plugins/engine-double'

import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { linkParams } from '../../src/router/path'
import { SYNCED_FILE_CAP } from '../../src/torrent/library'
import { magnetInfoHash } from '../../src/torrent/magnet'
import { entry } from '../plugins/engine-double'
import { STORED_FILES, paddedPack } from '../torrent/padded-pack'

/**
 * The link a row makes, which names files by the engine's numbers: the friend's Ripple opens the file at that number. A
 * row the engine does not run has only the list its library entry kept. The page is the real one, the engine made up.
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

const PACK = paddedPack({}, [])
const HASH = magnetInfoHash(PACK.magnet)!

const dialog = () => document.querySelector<HTMLElement>('[aria-labelledby="share-link-title"]')!
const link = () => linkParams(new URL(dialog().querySelector('[data-testid="embed-url"]')!.textContent))
const press = async (selector: string, text = '') => {
  const found = () => [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.includes(text))
  await expect.poll(found, { message: `${selector} ${text}` }).toBeTruthy()
  found()!.click()
}
/** Opens the library, and the Share link window of its one row. */
const share = async () => {
  await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  await press('button[aria-label^="Options for"]')
  await press('[role="dialog"] button', 'Get a share link')
  await expect.poll(dialog).toBeTruthy()
}

afterEach(() => { localStorage.removeItem('ripple:list-view') })

it.each([['that runs here', true], ['that is not on this device', false]])('names the files chosen in a pack %s', async (_, runs) => {
  engine.double.start([entry(HASH, { name: 'Pack', magnet: PACK.magnet, files: STORED_FILES, started: runs })])
  if (runs) engine.double.say({ type: 'state', torrents: [PACK] })
  await share()
  await userEvent.click(dialog().querySelector('details.files summary')!)
  // the first episode, left out
  await userEvent.click(dialog().querySelector('details.files .file input')!)
  expect(link().get('files')).toBe('2,4,6,8')
  await userEvent.click(dialog().querySelector('.seg button')!)
  await userEvent.selectOptions(dialog().querySelector('#share-file')!, dialog().querySelectorAll<HTMLOptionElement>('#share-file option')[2]!)
  expect(link().get('fileIndex')).toBe('4')
})

it.each([['that is not on this device', false], ['still starting', true]])('shares the whole of a torrent %s when its list may be cut short', async (_, started) => {
  // a card still starting has no options, its table row does
  localStorage.setItem('ripple:list-view', 'table')
  const files = Array.from({ length: SYNCED_FILE_CAP }, (__, i) => ({ name: `Songs/${i}.flac`, size: 1_000 }))
  engine.double.start([entry(HASH, { name: 'Songs', files, started })])
  await share()
  expect(dialog().querySelector('details.files')).toBeNull()
  expect(link().get('files')).toBeNull()
})

it('goes on asking after a .torrent it cannot read or a text that is no magnet link, and says which', async () => {
  engine.double.start([entry(HASH, { name: 'Pack', started: false })])
  await share()
  await press('[role="dialog"] footer button', 'Use a different torrent')
  const words = () => dialog().querySelector('.body')!.textContent
  const said = () => document.querySelector('.toast')?.textContent
  const asking = words()
  await userEvent.upload(dialog().querySelector<HTMLInputElement>('input[type="file"]')!, new File(['not one'], 'broken.torrent'))
  await expect.poll(said).toBe('That .torrent could not be read')
  expect(words()).toBe(asking)
  await userEvent.fill(dialog().querySelector('form input')!, 'not a magnet')
  await press('[role="dialog"] form button')
  await expect.poll(said).toBe('Not a magnet link')
  expect(words()).toBe(asking)
})
