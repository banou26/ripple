// How long the page believes what the engine last said of its reachability (APP-1268): a reading nothing follows is
// dropped after 10 s, and a listener healing a minute without a break reads Unreachable. A browser test because the
// client registers window listeners as it is built.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { Reachability } from '../../src/torrent/client'
import type { Transport, TransportHost } from '../../src/torrent/engine-protocol'

import { createTorrentClient } from '../../src/torrent/client'
import { vpnStatus } from '../../src/torrent/vpn-status'

// the engine's state tick, in src/torrent/worker.ts
const TICK_MS = 500

const clients: ReturnType<typeof createTorrentClient>[] = []

const reading = (up: boolean, attempts = 0): Reachability => ({
  listening: { udp: '0.0.0.0:41337' },
  listenFailed: [],
  inbound: 0,
  inboundByTransport: {},
  lastInbound: null,
  port: 41337,
  listeners: [{ transport: 'udp', port: 41337, up, healing: !up, attempts }],
  portOpen: up,
})
const ON = reading(true)

/** A client whose engine is up, `say` for the engine, and `readout`: what the VPN switch draws from what it heard. */
const running = (owns = true) => {
  let host!: TransportHost
  const factory = (h: TransportHost): Transport => {
    host = h
    return { post: () => {}, destroy: () => {}, pending: () => [] }
  }
  const client = createTorrentClient()
  clients.push(client)
  client.useTransport(factory, owns)
  let heard: Reachability | null = null
  client.onReachable((reachable) => { heard = reachable })
  const say = (msg: object) => host.message(msg)
  say({ type: 'ready' })
  const state = (reachable: Reachability) => say({ type: 'state', torrents: [], reachable })
  const readout = () => vpnStatus(heard, 'relay')
  return { state, readout, heard: () => heard }
}

/** The engine posting a healing reading on every tick for `ms`, its attempts counting up as they do. */
const healFor = async (state: (r: Reachability) => void, ms: number) => {
  for (let at = 0; at < ms; at += TICK_MS) {
    state(reading(false, at / TICK_MS + 1))
    await vi.advanceTimersByTimeAsync(TICK_MS)
  }
}

beforeEach(() => { vi.useFakeTimers() })

afterEach(() => {
  vi.useRealTimers()
  for (const client of clients.splice(0)) client.destroy()
})

it.each([true, false])('a reading nothing follows is dropped after 10 s, so no word is drawn (engine owner: %s)', async (owns) => {
  const { state, readout } = running(owns)
  state(reading(false))
  expect(readout()?.label).toBe('Reconnecting')
  await vi.advanceTimersByTimeAsync(9_900)
  expect(readout()?.label).toBe('Reconnecting')
  await vi.advanceTimersByTimeAsync(100)
  expect(readout()).toBeNull()
  // and it comes back with the next reading
  state(ON)
  expect(readout()?.label).toBe('On')
})

it('a listener healing for 61 s without a break reads Unreachable with no line, and On once one is up', async () => {
  const { state, readout, heard } = running()
  await healFor(state, 59_500)
  expect(readout()?.label).toBe('Reconnecting')
  await healFor(state, 1_500)
  expect(readout()).toEqual({ state: 'unreachable', label: 'Unreachable', detail: null })
  // the engine's own reading is what the Inbound cell draws, untouched
  expect(heard()?.listeners[0]).toMatchObject({ up: false, healing: true })
  state(ON)
  expect(readout()?.label).toBe('On')
})

it('healing heard again after a silence starts its minute again', async () => {
  const { state, readout } = running()
  await healFor(state, 50_000)
  await vi.advanceTimersByTimeAsync(11_000)
  expect(readout()).toBeNull()
  await healFor(state, 1_000)
  expect(readout()?.label).toBe('Reconnecting')
})

it('an 89 s outage that heals returns to On by itself, and the next one starts its minute again', async () => {
  const { state, readout } = running()
  await healFor(state, 89_000)
  expect(readout()?.label).toBe('Unreachable')
  state(ON)
  expect(readout()?.label).toBe('On')
  state(reading(false))
  expect(readout()?.label).toBe('Reconnecting')
})
