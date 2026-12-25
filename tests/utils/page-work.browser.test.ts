import { describe, expect, it, vi } from 'vitest'

import { ENGINE_STORE_MS, addRunning, holdWhileStored, pageWork, pageWorkHere, pageWorkNeedsEngine, pageWorkRunning, saveWork } from '../../src/utils/page-work'

/** Ripple's update gate holds while this answers true, for work in any Ripple page of the origin. */
describe('page work', () => {
  const held = () => {
    let release = (_fail?: boolean) => {}
    const done = new Promise<void>((resolve, reject) => {
      release = (fail) => (fail ? reject(new Error('failed')) : resolve())
    })
    return { done, release }
  }
  const lockHeld = async () => (await navigator.locks.query()).held?.some((lock) => lock.name === 'ripple:page-work') ?? false
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('runs from its start until it settles, failed or not', async () => {
    const work = held()
    const running = pageWork(() => work.done)
    expect(await pageWorkRunning()).toBe(true)
    work.release(true)
    await expect(running).rejects.toThrow('failed')
    // the browser lets the shared lock go a moment after the work settles
    await expect.poll(pageWorkRunning).toBe(false)
  })

  it('starts the work at once, so a picker it opens keeps the click', () => {
    let started = false
    void pageWork(async () => { started = true })
    expect(started).toBe(true)
  })

  it('shows other pages the work while it runs', async () => {
    const work = held()
    const running = pageWork(() => work.done)
    await expect.poll(lockHeld).toBe(true)
    work.release()
    await running
    await expect.poll(lockHeld).toBe(false)
  })

  it('lets go of the lock when the work ends before the lock is granted', async () => {
    // an exclusive holder keeps the shared request waiting until after the work has ended
    const blocker = held()
    void navigator.locks.request('ripple:page-work', () => blocker.done)
    await pageWork(async () => {})
    blocker.release()
    await sleep(50)
    expect(await lockHeld()).toBe(false)
  })

  it('sees work another page holds', async () => {
    const other = held()
    void navigator.locks.request('ripple:page-work', { mode: 'shared' }, () => other.done)
    await expect.poll(pageWorkRunning).toBe(true)
    expect([await pageWorkNeedsEngine(), await addRunning()]).toEqual([true, false])
    other.release()
    await expect.poll(pageWorkRunning).toBe(false)
  })

  // a save held a change of the VPN back for its whole length, which is for good while nobody has the file
  it('counts a save as work for an update, and not for a new engine, in every page', async () => {
    const running = async () => [await pageWorkRunning(), pageWorkHere(), await addRunning(), await pageWorkNeedsEngine()]
    await expect.poll(running, { message: 'the control: nothing runs' }).toEqual([false, false, false, false])
    const save = held()
    const saving = saveWork(() => save.done)
    await expect.poll(running).toEqual([true, true, false, false])
    save.release()
    await saving
    await expect.poll(running).toEqual([false, false, false, false])
    const other = held()
    void navigator.locks.request('ripple:page-work:save', { mode: 'shared' }, () => other.done)
    await expect.poll(running).toEqual([true, false, false, false])
    other.release()
    await expect.poll(running).toEqual([false, false, false, false])
  })

  // an update's reload loses a torrent the engine has yet to store, and a change of the VPN does not: it waited 12 s after an add
  it('counts an add as work for an update, and not for a new engine, in every page', async () => {
    const running = async () => [await pageWorkRunning(), pageWorkHere(), await addRunning(), await pageWorkNeedsEngine()]
    expect(await running(), 'the control: nothing runs').toEqual([false, false, false, false])
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      holdWhileStored()
      expect(await running()).toEqual([true, true, true, false])
      await vi.advanceTimersByTimeAsync(ENGINE_STORE_MS)
    } finally {
      vi.useRealTimers()
    }
    await expect.poll(running).toEqual([false, false, false, false])
    const other = held()
    void navigator.locks.request('ripple:page-work:add', { mode: 'shared' }, () => other.done)
    await expect.poll(running).toEqual([true, false, true, false])
    other.release()
    await expect.poll(running).toEqual([false, false, false, false])
  })
})
