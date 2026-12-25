// The browser opens Ripple at /?magnet= for a magnet: link somebody pressed. Any page can open that address by itself too, so
// it asks first unless the person switched the question off. In a frame the page around it wrote the address, and nobody
// pressed anything.
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'

const MAGNET = `magnet:?xt=urn:btih:${'a'.repeat(40)}&dn=Film`

const engine = vi.hoisted(() => ({ double: undefined as unknown as import('../plugins/engine-double').EngineDouble, fresh: () => {} }))
const frame = vi.hoisted(() => ({ around: false }))
vi.mock('idb-keyval', async () => (await import('../plugins/engine-double')).memoryStore().module)
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  const { engineDouble } = await import('../plugins/engine-double')
  engine.fresh = () => { engine.double = engineDouble(real) }
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => engine.double.client }
})
vi.mock('../../src/utils/framed', () => ({ isFramed: () => frame.around }))
vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null, useThumbnailGeneration: () => {} }))
const { default: Home } = await import('../../src/router/home')

const here = location.href
afterEach(() => {
  history.replaceState(null, '', here)
  localStorage.clear()
})

/** Opens the library at that address, and looks for what the engine is told to add once the list has arrived and what the page asks. */
const opens = async (framed: boolean, to: { added: string[], question: string | undefined }) => {
  frame.around = framed
  engine.fresh()
  history.replaceState(null, '', `/?magnet=${encodeURIComponent(MAGNET)}`)
  const screen = await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  engine.double.start([])
  // the address is read once the list is there, and cleaned in the same step
  await expect.poll(() => location.search).toBe('')
  await expect.poll(() => ({
    added: engine.double.posted.filter((message) => message.type === 'add-magnet').map((message) => message.magnet),
    question: document.querySelector('[aria-labelledby="add-torrent-title"] header')?.textContent,
  })).toEqual(to)
  await screen.unmount()
}

it('asks about a magnet the browser hands over, in a tab', async () => {
  await opens(false, { added: [], question: 'FilmOpened from a link' })
})

it('adds it with the question switched off', async () => {
  localStorage.setItem('ripple:add-dialog', '0')
  await opens(false, { added: [MAGNET], question: undefined })
})

it('neither asks nor adds in a frame', async () => {
  await opens(true, { added: [], question: undefined })
  localStorage.setItem('ripple:add-dialog', '0')
  await opens(true, { added: [], question: undefined })
})
