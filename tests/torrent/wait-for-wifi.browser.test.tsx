// A phone names its network in `navigator.connection.type`, with several `change` events for each move and `none` in between.
// The page that runs the engine tells it whether torrents wait, and Settings has the switch where a device names its network.

import type { Transport, TransportHost } from '../../src/torrent/engine-protocol'

import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from '@vitest/browser/context'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import Settings from '../../src/router/settings'
import { createTorrentClient } from '../../src/torrent/client'
import { storeWaitForWifi, waitForWifi } from '../../src/torrent/wifi'

const network = Object.assign(new EventTarget(), { type: undefined as string | undefined })
const goes = (...types: string[]) => { for (const type of types) { network.type = type; network.dispatchEvent(new Event('change')) } }

const clients: ReturnType<typeof createTorrentClient>[] = []
/** What a page's client tells its engine about Wi-Fi, from the moment the engine is up. */
const told = ({ owns = true } = {}) => {
  let host!: TransportHost
  const said: boolean[] = []
  const client = createTorrentClient()
  clients.push(client)
  client.useTransport((h): Transport => {
    host = h
    return { post: (msg) => { if (msg.type === 'wait-for-wifi') said.push(msg.on) }, destroy: () => {}, pending: () => [] }
  }, owns)
  host.message({ type: 'ready' })
  return said
}

beforeEach(() => {
  Object.defineProperty(navigator, 'connection', { configurable: true, value: network })
  network.type = 'wifi'
  storeWaitForWifi(true)
})
afterEach(() => {
  for (const client of clients.splice(0)) client.destroy()
  Reflect.deleteProperty(navigator, 'connection')
  localStorage.clear()
})

it('tells the engine once for each move between Wi-Fi and mobile data', async () => {
  const said = told()
  await vi.waitFor(() => expect(said).toEqual([false]))
  goes('none', 'none', 'cellular', 'cellular')
  await vi.waitFor(() => expect(said).toEqual([false, true]))
  goes('none')
  goes('cellular', 'none', 'wifi', 'wifi')
  await vi.waitFor(() => expect(said).toEqual([false, true, false]))
})

it.each([
  ['wants', true],
  ['has not been asked', null],
])('tells an engine that starts on mobile data to wait where the person %s', async (_, answer) => {
  storeWaitForWifi(answer)
  network.type = 'cellular'
  const said = told()
  await vi.waitFor(() => expect(said).toEqual([true]))
})

it('follows the switch, pressed in this tab or in another', async () => {
  storeWaitForWifi(false)
  const said = told()
  goes('cellular')
  await vi.waitFor(() => expect(said).toEqual([false]))
  storeWaitForWifi(true)
  await vi.waitFor(() => expect(said).toEqual([false, true]))
  localStorage.setItem('ripple:wait-for-wifi', '0')
  window.dispatchEvent(new StorageEvent('storage', { key: 'ripple:wait-for-wifi' }))
  await vi.waitFor(() => expect(said).toEqual([false, true, false]))
})

it('says nothing for an engine in another tab, nor on a computer, which does not name its network', async () => {
  const follower = told({ owns: false })
  goes('cellular')
  network.type = undefined
  const computer = told()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(follower).toEqual([])
  expect(computer).toEqual([])
})

it('has a switch in Settings on a device that names its network, and none on another', async () => {
  storeWaitForWifi(null)
  const page = <IntlRoot><MemoryRouter><Settings/></MemoryRouter></IntlRoot>
  const phone = await render(page)
  await userEvent.click(phone.getByRole('button', { name: 'Wait for Wi-Fi' }))
  await expect.element(phone.getByRole('button', { name: 'Use mobile data' })).toBeVisible()
  expect(waitForWifi()).toBe(false)
  await userEvent.click(phone.getByRole('button', { name: 'Use mobile data' }))
  await expect.element(phone.getByRole('button', { name: 'Wait for Wi-Fi' })).toBeVisible()
  expect(waitForWifi()).toBe(true)
  await phone.unmount()

  network.type = undefined
  const computer = await render(page)
  await expect.element(computer.getByText('On add')).toBeVisible()
  expect(computer.getByText('Mobile data').elements()).toHaveLength(0)
})
