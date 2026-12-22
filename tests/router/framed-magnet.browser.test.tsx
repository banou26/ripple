// The browser opens Ripple at /?magnet= for a magnet: link somebody pressed. A page that shows Ripple in a frame writes that
// address itself, and nobody pressed anything.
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
afterEach(() => { history.replaceState(null, '', here) })

/** The library opened at that address: what the engine is told to add, once the list has arrived. */
const open = async (framed: boolean) => {
  frame.around = framed
  engine.fresh()
  history.replaceState(null, '', `/?magnet=${encodeURIComponent(MAGNET)}`)
  const screen = await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  engine.double.start([])
  // the address is read once the list is there, and cleaned in the same step
  await expect.poll(() => location.search).toBe('')
  const added = engine.double.posted.filter((message) => message.type === 'add-magnet').map((message) => message.magnet)
  await screen.unmount()
  return added
}

it('adds a magnet the browser hands over, in a tab', async () => {
  expect(await open(false)).toEqual([MAGNET])
})

it('adds nothing in a frame', async () => {
  expect(await open(true)).toEqual([])
})
