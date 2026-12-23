/**
 * A latch that commands wait on until the engine is ready, and that can be armed again. `arm` installs the new latch
 * before it releases the old one, so that a waiter woken too early waits again on the new one. Without that release,
 * whatever waited on the old latch would never run, with no error.
 */
export type Gate = {
  /** `fn` may call `wait` again, which waits on the current latch. */
  wait: (fn: () => void) => void
  open: () => void
  /** Replaces the latch and wakes what waited on the old one. */
  arm: () => void
}

export const createGate = (): Gate => {
  let open!: () => void
  let latch!: Promise<void>

  const arm = () => {
    const release = open as (() => void) | undefined
    latch = new Promise<void>((resolve) => { open = resolve })
    release?.()
  }
  arm()

  return {
    // reads `latch` at call time, so that a second wait lands on the current one
    wait: (fn) => { void latch.then(fn) },
    open: () => open(),
    arm,
  }
}
