import { vi } from 'vitest'

/**
 * Time passes `times` as fast from here on, for the code under test and for the test: a pause of 3 s takes 300 ms, and
 * `Date.now` says that 3 s went by. `vi.waitFor` looks that much more often, or it would miss what lasts one turn of the
 * engine, and gives up as late as ever. What a browser does itself (IndexedDB, messages, drawing) keeps its speed.
 */
export const fasterTime = (times = 10) => {
  const { setTimeout, setInterval } = globalThis
  const { now } = Date
  const { waitFor } = vi
  const start = now()
  vi.stubGlobal('setTimeout', (run: TimerHandler, ms = 0, ...values: unknown[]) => setTimeout(run, ms / times, ...values))
  vi.stubGlobal('setInterval', (run: TimerHandler, ms = 0, ...values: unknown[]) => setInterval(run, ms / times, ...values))
  Date.now = () => start + (now() - start) * times
  vi.waitFor = (look, options) => waitFor(look, { interval: 50 / times, ...(typeof options === 'number' ? { timeout: options } : options) })
}

/**
 * Time jumps to the next timer once nothing else is left to do, for the code under test and for the test, so a pause of 3 s
 * takes a millisecond, and all happens in the same order on a busy machine. Only for code with stand-ins for whatever takes
 * time by itself (IndexedDB, a file, the engine): the clock does not wait for that. `vi.waitFor` looks by the same clock.
 */
export const jumpingTime = () => {
  vi.useFakeTimers()
  vi.setTimerTickMode('nextTimerAsync')
  // a hash is made outside this thread, and the clock would jump on by minutes before it is there
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  let hashing = 0
  crypto.subtle.digest = async (algorithm, data) => {
    if (!hashing++) vi.setTimerTickMode('manual')
    try { return await digest(algorithm, data) } finally { if (!--hashing) vi.setTimerTickMode('nextTimerAsync') }
  }
  vi.waitFor = async (look, options) => {
    const { timeout = 1_000, interval = 50 } = typeof options === 'number' ? { timeout: options } : options ?? {}
    for (const end = Date.now() + timeout; ; await new Promise((resolve) => setTimeout(resolve, interval))) {
      try { return await look() } catch (error) { if (Date.now() >= end) throw error }
    }
  }
}
