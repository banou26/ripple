import { expect, it } from 'vitest'

import { jumpingTime } from './faster-time'

jumpingTime()

it('lets no time pass while a hash is made, and goes on after it', async () => {
  let ticks = 0
  setInterval(() => { ticks++ }, 1_000)
  await Promise.all([1, 2].map((megabytes) => crypto.subtle.digest('SHA-256', new Uint8Array(megabytes * 20_000_000))))
  expect(ticks).toBe(0)
  await new Promise((resolve) => setTimeout(resolve, 3_500))
  expect(ticks).toBe(3)
})
