import type { ReactNode } from 'react'
import type { Torrent } from '../../src/torrent/types'

import { userEvent } from '@vitest/browser/context'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { BulkBar } from '../../src/components/bulk-actions'
import { ContextMenu } from '../../src/components/menu'
import { Modal } from '../../src/components/modal'
import { IntlRoot } from '../../src/i18n'

vi.mock('../../src/torrent/client', () => {
  const client = { inspect: () => {}, onDetail: () => () => {}, setPlan: () => {}, addTrackers: async () => [] }
  return { getTorrentClient: () => client, runningTorrentClient: () => null }
})
const { TorrentDetailDock } = await import('../../src/router/torrent-detail')

const TORRENT: Torrent = {
  id: '7', infoHash: 'aabbccddeeff00112233445566778899aabbccdd', name: 'Big Buck Bunny', size: 1_000, downloaded: 0, progress: 0,
  state: 'downloading', down: 0, up: 0, peers: 0, seeds: 0, eta: '-', flags: 0, queuePosition: -1, stats: null, addedAt: 1_000,
}

/** What Android's Back is to a page in Chromium: a request to close. On a desktop an Escape makes the same one, when no handler of the page takes the key. */
const back = async () => {
  const hide = (event: KeyboardEvent) => event.stopImmediatePropagation()
  window.addEventListener('keydown', hide, true)
  try { await userEvent.keyboard('{Escape}') } finally { window.removeEventListener('keydown', hide, true) }
}

const pointWith = (pointer: 'coarse' | 'fine') => {
  const ask = window.matchMedia.bind(window)
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ask(query === '(pointer: coarse)' && pointer === 'coarse' ? 'all' : query))
}

const mount = (what: ReactNode) => render(<IntlRoot>{what}</IntlRoot>)
const noop = () => {}

beforeEach(() => pointWith('coarse'))
afterEach(() => { vi.restoreAllMocks() })

it.each<[string, (onClose: () => void) => ReactNode]>([
  ['a dialog', (onClose) => <Modal onClose={onClose}><button type="button">a control</button></Modal>],
  ['a menu', (onClose) => <ContextMenu groups={[]} at={{ x: 40, y: 40 }} label="Options" onClose={onClose}/>],
  ['the details of a torrent', (onClose) => <TorrentDetailDock t={TORRENT} handle={7} saving={{}} onSave={noop} onClose={onClose}/>],
  ['the bar of picked rows', (onClose) => (
    <BulkBar
      count={2} canPause canResume finished={false} canDownload={false} onDownload={noop} groups={[]} onGroup={noop} onNewGroup={noop}
      onPause={noop} onResume={noop} onRemove={noop} onClear={onClose}
    />
  )],
])('closes %s, and nothing once that is gone', async (_, open) => {
  const onClose = vi.fn()
  const screen = await mount(open(onClose))
  await back()
  expect(onClose).toHaveBeenCalledTimes(1)
  await screen.unmount()
  await back()
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('closes one thing at a time, the one opened last first', async () => {
  const Both = () => {
    const [first, setFirst] = useState(false)
    const [second, setSecond] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setFirst(true)}>open one</button>
        {first && <Modal onClose={() => setFirst(false)}><p>one</p><button type="button" onClick={() => setSecond(true)}>open two</button></Modal>}
        {second && <Modal onClose={() => setSecond(false)}><p>two</p><button type="button">a control</button></Modal>}
      </>
    )
  }
  const screen = await mount(<Both/>)
  await screen.getByRole('button', { name: 'open one' }).click()
  await screen.getByRole('button', { name: 'open two' }).click()
  const open = () => [...document.querySelectorAll('[role="dialog"] p')].map((one) => one.textContent)
  expect(open()).toEqual(['one', 'two'])
  await back()
  await expect.poll(open).toEqual(['one'])
  await back()
  await expect.poll(open).toEqual([])
})

// a torrent is being made: a second Back would leave Ripple in the middle of it
it('is asked again when what is open stays open', async () => {
  const onClose = vi.fn()
  await mount(<Modal onClose={onClose}><button type="button">a control</button></Modal>)
  await back()
  await back()
  expect(onClose).toHaveBeenCalledTimes(2)
})

it('leaves an Escape in a text field to the field where a mouse points', async () => {
  const typing = async () => {
    const onClose = vi.fn()
    const screen = await mount(<><input aria-label="search"/><TorrentDetailDock t={TORRENT} handle={7} saving={{}} onSave={noop} onClose={onClose}/></>)
    await screen.getByRole('textbox', { name: 'search' }).click()
    await userEvent.keyboard('{Escape}')
    await screen.unmount()
    return onClose.mock.calls.length
  }
  // the control: with a watcher it closes the panel
  expect(await typing()).toBe(1)
  vi.restoreAllMocks()
  pointWith('fine')
  expect(await typing()).toBe(0)
})
