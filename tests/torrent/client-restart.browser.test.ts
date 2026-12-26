// An engine that stops as it starts makes way for another, three times at most, in whichever tab is next in line. A
// browser test because the line is the browser's own Web Locks.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { destroyTorrentClient, getTorrentClient } from '../../src/torrent/client'

vi.mock('@fkn/lib', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fkn/lib')>()),
  relayWorker: async () => {},
}))

class Engine extends EventTarget {
  static started: Engine[] = []
  constructor () { super(); Engine.started.push(this) }
  postMessage () {}
  terminate () {}
  say (data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })) }
}
beforeEach(() => { Engine.started = []; vi.stubGlobal('Worker', Engine) })

afterEach(() => { destroyTorrentClient(); vi.unstubAllGlobals() })

it('tells the page the engine stopped only once no other follows', async () => {
  const told: string[] = []
  getTorrentClient().onWorkerError(({ message, fatal }) => { if (fatal) told.push(message) })
  for (const start of [1, 2, 3]) {
    await expect.poll(() => Engine.started.length).toBe(start)
    expect(told, `start ${start}`).toEqual([])
    Engine.started.at(-1)!.say({ type: 'fatal', message: 'the engine did not load' })
  }
  expect(told).toEqual(['the engine did not load'])
})

it('ending the background client hands the lock back before its document closes', async () => {
  const first = getTorrentClient()
  await expect.poll(first.owns).toBe(true)
  destroyTorrentClient()
  const next = getTorrentClient()
  await expect.poll(next.owns).toBe(true)
  expect(Engine.started).toHaveLength(2)
})
