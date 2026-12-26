import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { bounded } from '../../src/torrent/account-storage'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('removes the timer as soon as the account answers or refuses a read', async () => {
  expect(await bounded(Promise.resolve('saved'), null)).toBe('saved')
  expect(vi.getTimerCount()).toBe(0)
  const failure = new Error('locked')
  await expect(bounded(Promise.reject(failure), null)).rejects.toBe(failure)
  expect(vi.getTimerCount()).toBe(0)
})

it('uses the fallback only at the deadline and handles a late failure', async () => {
  const read = Promise.withResolvers<string>()
  const answer = vi.fn()
  const result = bounded(read.promise, null, 45).then(answer)
  await vi.advanceTimersByTimeAsync(44)
  expect(answer).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await result
  expect(answer).toHaveBeenCalledExactlyOnceWith(null)
  read.reject(new Error('disconnected'))
})
