import type { Torrent } from '../../src/torrent/types'

import { expect, it } from 'vitest'
import { renderHook } from 'vitest-browser-react'

import { HISTORY, ROW_HISTORY, useRates } from '../../src/router/use-rates'

const list = (speeds: Record<string, number>) => Object.entries(speeds).map(([id, down]) => ({ id, down, up: down / 10 }) as Torrent)
const mount = async (first: Torrent[]) => {
  let draws = 0
  const total = (torrents: Torrent[]) => torrents.reduce((n, t) => n + t.down, 0)
  const { result, rerender } = await renderHook((torrents: Torrent[] = first) => { draws++; return useRates(torrents, total(torrents)) })
  return { rates: () => result.current, update: rerender, draws: () => draws }
}

it('draws once for each engine update, with that update\'s speeds in it', async () => {
  const { rates, update, draws } = await mount(list({ a: 10 }))
  await update(list({ a: 30, b: 5 }))
  await update(list({ a: 20 }))
  expect(draws()).toBe(3)
  expect(rates()).toMatchObject({ history: [10, 35, 20], peak: 35 })
  // the one that left took its samples with it
  expect(rates().rows).toEqual({ a: { down: [10, 30, 20], up: [1, 3, 2] } })
})

it('takes no sample when the page draws for anything else', async () => {
  const same = list({ a: 10 })
  const { rates, update } = await mount(same)
  await update(same)
  expect(rates().history).toEqual([10])
})

it('keeps the last samples alone, and the highest speed past them', async () => {
  const { rates, update } = await mount(list({ a: 1000 }))
  for (let i = 1; i <= HISTORY; i++) await update(list({ a: i }))
  expect([rates().history.length, rates().history[0], rates().peak]).toEqual([HISTORY, 1, 1000])
  expect([rates().rows.a!.down.length, rates().rows.a!.down.at(-1)]).toEqual([ROW_HISTORY, HISTORY])
})
