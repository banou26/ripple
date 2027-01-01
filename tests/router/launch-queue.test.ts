import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  attachLaunchQueue,
  isActionableLaunch,
  registerLaunchHandler,
  registerLaunchNavigator,
  resetLaunchQueueForTests,
} from '../../src/router/launch-queue'

const ORIGIN = 'https://torrent.fkn.app'

const makeQueue = () => {
  let consumer: ((params: LaunchParams) => void | Promise<void>) | undefined
  const setConsumer = vi.fn((fn: (params: LaunchParams) => void | Promise<void>) => {
    consumer = fn
  })
  return {
    queue: { setConsumer } as LaunchQueue,
    setConsumer,
    fire: (params: LaunchParams) => consumer?.(params),
  }
}

const fileParams = (name = 'film.torrent'): LaunchParams => ({
  targetURL: `${ORIGIN}/watch#magnet=abc`,
  files: [{ getFile: async () => new File([new Uint8Array([1, 2, 3])], name) } as FileSystemFileHandle],
})

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: ORIGIN } })
})

afterEach(() => {
  resetLaunchQueueForTests()
  vi.unstubAllGlobals()
})

describe('isActionableLaunch', () => {
  it('accepts files on any route', () => {
    expect(isActionableLaunch(fileParams(), ORIGIN)).toBe(true)
  })

  it('accepts home and add routes with magnet, add, or group fragments', () => {
    const ih = 'a'.repeat(40)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/?magnet=magnet:?xt=urn:btih:${ih}`, files: [] }, ORIGIN)).toBe(true)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/?add=magnet:?xt=urn:btih:${ih}`, files: [] }, ORIGIN)).toBe(true)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/?group#payload`, files: [] }, ORIGIN)).toBe(true)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/add?magnet=magnet:?xt=urn:btih:${ih}`, files: [] }, ORIGIN)).toBe(true)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/Add/#payload`, files: [] }, ORIGIN)).toBe(true)
  })

  it('ignores plain navigation and non-actionable routes', () => {
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/`, files: [] }, ORIGIN)).toBe(false)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/watch#magnet=abc`, files: [] }, ORIGIN)).toBe(false)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/settings`, files: [] }, ORIGIN)).toBe(false)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/?group`, files: [] }, ORIGIN)).toBe(false)
    expect(isActionableLaunch({ targetURL: `${ORIGIN}/legal?magnet=abc`, files: [] }, ORIGIN)).toBe(false)
    expect(isActionableLaunch({ files: [] }, ORIGIN)).toBe(false)
  })
})

describe('launchQueue bridge', () => {
  it('queues files while no handler is registered, notifies navigator, and drains once registered', async () => {
    const mock = makeQueue()
    Object.assign(window, { launchQueue: mock.queue })
    const navigate = vi.fn()
    const offNav = registerLaunchNavigator(navigate)
    expect(mock.setConsumer).toHaveBeenCalledTimes(1)

    const params = fileParams()
    await mock.fire(params)
    expect(navigate).toHaveBeenCalledTimes(1)

    const seen: LaunchParams[] = []
    const offHandler = registerLaunchHandler(async (item) => { seen.push(item) })
    await vi.waitFor(() => expect(seen).toEqual([params]))

    // A second attach on the same queue keeps the single consumer.
    attachLaunchQueue()
    expect(mock.setConsumer).toHaveBeenCalledTimes(1)

    // Unmounting clears the handler, so a later launch queues again and triggers navigation.
    offHandler()
    const second = fileParams('second.torrent')
    await mock.fire(second)
    expect(navigate).toHaveBeenCalledTimes(2)
    expect(seen).toHaveLength(1)

    const seenLater: LaunchParams[] = []
    const offSecond = registerLaunchHandler(async (item) => { seenLater.push(item) })
    await vi.waitFor(() => expect(seenLater).toEqual([second]))

    offSecond()
    offNav()
  })

  it('ignores non-actionable launches without queueing or navigating', async () => {
    const mock = makeQueue()
    Object.assign(window, { launchQueue: mock.queue })
    const navigate = vi.fn()
    registerLaunchNavigator(navigate)

    await mock.fire({ targetURL: `${ORIGIN}/`, files: [] })
    await mock.fire({ targetURL: `${ORIGIN}/watch#abc`, files: [] })
    expect(navigate).not.toHaveBeenCalled()

    const seen: LaunchParams[] = []
    registerLaunchHandler(async (item) => { seen.push(item) })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual([])
  })

  it('re-attaches and clears stale pending items when window.launchQueue is replaced', async () => {
    const first = makeQueue()
    Object.assign(window, { launchQueue: first.queue })
    attachLaunchQueue()
    await first.fire(fileParams('stale.torrent'))

    const second = makeQueue()
    Object.assign(window, { launchQueue: second.queue })
    const seen: LaunchParams[] = []
    registerLaunchHandler(async (item) => { seen.push(item) })
    expect(second.setConsumer).toHaveBeenCalledTimes(1)

    const fresh = fileParams('fresh.torrent')
    await second.fire(fresh)
    await vi.waitFor(() => expect(seen).toEqual([fresh]))
  })

  it('drains queued items serially in arrival order', async () => {
    const mock = makeQueue()
    Object.assign(window, { launchQueue: mock.queue })
    attachLaunchQueue()
    const p1 = fileParams('one.torrent')
    const p2 = fileParams('two.torrent')
    await mock.fire(p1)
    await mock.fire(p2)

    const order: string[] = []
    let releaseFirst = () => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    registerLaunchHandler(async (item) => {
      const f = await item.files[0]!.getFile()
      order.push(`start:${f.name}`)
      if (f.name === 'one.torrent') await firstGate
      order.push(`end:${f.name}`)
    })
    await vi.waitFor(() => expect(order).toEqual(['start:one.torrent']))
    releaseFirst()
    await vi.waitFor(() => expect(order).toEqual(['start:one.torrent', 'end:one.torrent', 'start:two.torrent', 'end:two.torrent']))
  })
})
