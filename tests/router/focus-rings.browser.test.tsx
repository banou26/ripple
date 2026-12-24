import type { EngineDouble } from '../plugins/engine-double'

import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { ShareLinkDialog } from '../../src/components/share-link-dialog'
import { IntlRoot } from '../../src/i18n'

const engine = vi.hoisted(() => ({ double: undefined as unknown as EngineDouble }))
vi.mock('idb-keyval', async () => (await import('../plugins/engine-double')).memoryStore().module)
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  engine.double = (await import('../plugins/engine-double')).engineDouble(real)
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => null }
})
const { default: Home } = await import('../../src/router/home')

const ring = (selector: string) => {
  const { boxShadow, outlineStyle } = getComputedStyle(document.querySelector(selector)!)
  return boxShadow !== 'none' || outlineStyle !== 'none'
}
const FILE_INPUT = 'Open a .torrent file'

// a file input is one invisible pixel in its label, so the label has to show that the keyboard is there
it('the header shows whether the keyboard is in the text or on the file button', async () => {
  engine.double.start([])
  const screen = await render(<IntlRoot><MemoryRouter><Home/></MemoryRouter></IntlRoot>)
  const rings = () => [ring('header .field'), ring('header .file-button')]
  await userEvent.click(screen.getByRole('textbox', { name: 'Add a magnet link, or search' }))
  await expect.poll(rings).toEqual([true, false])
  await userEvent.keyboard('{Tab}')
  await expect.element(screen.getByLabelText(FILE_INPUT)).toHaveFocus()
  await expect.poll(rings).toEqual([false, true])
})

it('so does the share link dialog', async () => {
  const noop = () => {}
  await render(<IntlRoot><ShareLinkDialog torrent={null} dragging={false} onMagnet={noop} onFiles={noop} onClear={noop} onClose={noop} onToast={noop}/></IntlRoot>)
  const label = '[role="dialog"] .file-button'
  expect(ring(label)).toBe(false)
  const input = document.querySelector(`${label} input`)
  for (let i = 0; i < 10 && document.activeElement !== input; i++) await userEvent.keyboard('{Tab}')
  expect(document.activeElement).toBe(input)
  expect(ring(label)).toBe(true)
})
