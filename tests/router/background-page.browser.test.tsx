import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { IntlRoot } from '../../src/i18n'
import { Background } from '../../src/router/background'
import { backgroundPage } from '../../src/torrent/background'
import { destroyTorrentClient, runningTorrentClient } from '../../src/torrent/client'
import { elect } from '../../src/torrent/engine-election'
import { CONTROL_CHANNEL, ENGINE_LOCK, replyChannel } from '../../src/torrent/engine-protocol'

const extension = vi.hoisted(() => ({
  events: new EventTarget(),
  readExtensionHandshake: () => ({ status: 'ok', operations: ['backgroundRun'] }),
  getBackgroundRun: vi.fn(async () => false),
  requestBackgroundRun: vi.fn(),
  stopBackgroundRun: vi.fn(),
}))
vi.mock('@fkn/lib/extension', () => extension)
vi.mock('@fkn/lib', async (actual) => ({ ...await actual<typeof import('@fkn/lib')>(), relayWorker: async () => {} }))

afterEach(() => {
  destroyTorrentClient()
  extension.getBackgroundRun.mockReset()
  vi.unstubAllGlobals()
})

const shown = () => render(<IntlRoot><Background/></IntlRoot>)
const holds = async (name: string) => (await navigator.locks.query()).held?.some(lock => lock.name === name)
const standby = () => holds('ripple:background')

it('only recognizes the marked address, and a visit with no permission makes no client', async () => {
  expect(backgroundPage({ pathname: '/', hash: '#fkn-background' })).toBe(false)
  expect(backgroundPage({ pathname: '/background', hash: '' })).toBe(false)
  expect(backgroundPage({ pathname: '/background', hash: '#fkn-background' })).toBe(true)
  await shown()
  await expect.poll(() => extension.getBackgroundRun.mock.calls.length).toBeGreaterThan(0)
  expect(runningTorrentClient()).toBeNull()
  expect(extension.requestBackgroundRun).not.toHaveBeenCalled()
  expect(await standby()).toBe(false)
})

it('joins the existing engine, waits for its save, takes over only when it leaves, and lets go on revocation', async () => {
  const terminate = vi.fn()
  const made = vi.fn()
  class Engine extends EventTarget {
    constructor () { super(); made() }
    terminate = terminate
    postMessage () {}
  }
  vi.stubGlobal('Worker', Engine)
  const owner = elect(ENGINE_LOCK)
  const control = new BroadcastChannel(CONTROL_CHANNEL)
  try {
    await owner.elected
    const hello = Promise.withResolvers<void>()
    const save = Promise.withResolvers<{ id: number, from: string }>()
    control.onmessage = ({ data }) => {
      if (data.to !== 'leader') return
      if (data.msg.type === 'hello') hello.resolve()
      if (data.msg.type === 'save-progress') save.resolve({ id: data.msg.id, from: data.from })
    }
    const send = (msg: object) => control.postMessage({ to: 'all', gen: 'engine-one', msg })
    extension.getBackgroundRun.mockResolvedValue(true)
    const screen = await shown()
    await hello.promise
    send({ type: 'ready' })
    send({ type: 'state', torrents: [] })
    const { id, from } = await save.promise
    expect(await standby(), 'the current download is still being saved').toBe(false)
    const replies = new BroadcastChannel(replyChannel(from))
    replies.postMessage({ gen: 'engine-one', msg: { type: 'answer', id } })
    replies.close()
    await expect.poll(standby).toBe(true)
    expect(made).not.toHaveBeenCalled()
    expect(screen.container.textContent).toBe('')
    owner.abandon()
    await expect.poll(() => made.mock.calls.length).toBe(1)
    expect(runningTorrentClient()?.owns()).toBe(true)
    extension.getBackgroundRun.mockResolvedValue(false)
    extension.events.dispatchEvent(new Event('statuschange'))
    await expect.poll(() => runningTorrentClient()).toBeNull()
    await expect.poll(standby).toBe(false)
    expect(terminate).toHaveBeenCalledOnce()
    await expect.poll(() => holds(ENGINE_LOCK)).toBe(false)
  } finally {
    owner.abandon()
    control.close()
  }
})
