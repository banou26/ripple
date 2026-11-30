// A lookup the timer outran was not observed, so it never reads as signed out (the account guide, "Following changes").
import type { AccountInfo } from '../../src/torrent/use-account'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderHook } from 'vitest-browser-react'

import { useAccount } from '../../src/torrent/use-account'

type Change = { switched: boolean }
const fkn = vi.hoisted(() => ({ info: vi.fn<() => Promise<AccountInfo>>(), changed: (_: Change) => {} }))
vi.mock('@fkn/lib', () => ({
  account: {
    info: fkn.info,
    onChange: async (callback: (change: Change) => void) => { fkn.changed = callback; return () => {} },
    logout: async () => {},
  },
}))

const banou = { name: 'banou', image: null, premium: false, premiumUntil: null } as unknown as AccountInfo
const hangs = () => new Promise<AccountInfo>(() => {})
// React renders a state change a task later, so a value that must not change is read after one has had time to land
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
afterEach(() => { vi.useRealTimers(); fkn.info.mockReset() })

it('keeps the account when a later lookup outlasts the timer', async () => {
  fkn.info.mockResolvedValueOnce(banou)
  const { result } = await renderHook(() => useAccount())
  await expect.poll(() => result.current.info).toEqual(banou)

  fkn.info.mockImplementation(hangs)
  fkn.changed({ switched: false })
  await vi.advanceTimersByTimeAsync(4_100)
  await settle()
  expect(fkn.info).toHaveBeenCalledTimes(2)
  expect(result.current.info).toEqual(banou)
  expect(result.current.ready).toBe(true)
})

it('drops the old account on a switch, even when the next lookup outlasts the timer', async () => {
  fkn.info.mockResolvedValueOnce(banou)
  const { result } = await renderHook(() => useAccount())
  await expect.poll(() => result.current.info).toEqual(banou)

  fkn.info.mockImplementation(hangs)
  fkn.changed({ switched: true })
  await expect.poll(() => result.current.info).toBeNull()
  expect(result.current.ready).toBe(false)
  await vi.advanceTimersByTimeAsync(4_100)
  await expect.poll(() => result.current.ready).toBe(true)
  expect(result.current.info).toBeNull()
})

it('reads as signed out when the broker answers null', async () => {
  fkn.info.mockResolvedValueOnce(banou)
  const { result } = await renderHook(() => useAccount())
  await expect.poll(() => result.current.info).toEqual(banou)

  fkn.info.mockResolvedValue(null)
  fkn.changed({ switched: false })
  await expect.poll(() => result.current.info).toBeNull()
})

it('is ready with no account when the first lookup never answers', async () => {
  fkn.info.mockImplementation(hangs)
  const { result } = await renderHook(() => useAccount())
  expect(result.current.ready).toBe(false)
  await vi.advanceTimersByTimeAsync(4_100)
  await expect.poll(() => result.current.ready).toBe(true)
  expect(result.current.info).toBeNull()
})
