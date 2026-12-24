import { vi } from 'vitest'

/**
 * Every wait asked of `setTimeout` from here on, by the page and by the test, passes `times` as fast: a pause of 3 s in
 * 300 ms. Vitest's own waits, and what a browser does itself (IndexedDB, messages, drawing), keep their speed.
 */
export const fasterWaits = (times = 10) => {
  const { setTimeout } = globalThis
  vi.stubGlobal('setTimeout', (run: TimerHandler, ms = 0, ...values: unknown[]) => setTimeout(run, ms / times, ...values))
}
