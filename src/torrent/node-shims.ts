// The node globals that libtorrent's glue and the readable-stream of `@fkn/lib/{net,dgram}` expect. The worker imports
// this first.
//
// Filled in member by member: in a `vp dev` worker the dependency optimizer's `process` has no `nextTick`, and without it
// the wasm module starts half and then traps with `memory access out of bounds` on every call.

type Shimmable = { global?: unknown, process?: Record<string, unknown> }

/** Takes its target so a test can pass a plain object: under node, `process` on the global is the test runner's own. */
export const installNodeShims = (root: Shimmable): void => {
  if (!root.global) root.global = root

  const proc = (root.process ??= {})

  proc.env ??= { NODE_DEBUG: '' }
  // some shims leave `env` undefined behind a getter
  if (typeof proc.env !== 'object' || proc.env === null) proc.env = { NODE_DEBUG: '' }
  proc.version ??= ''
  proc.browser ??= true
  proc.platform ??= 'browser'
  // readable-stream calls nextTick(fn, arg), so the arguments have to go through
  proc.nextTick ??= (fn: (...args: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args))
  proc.emit ??= () => false
  proc.on ??= () => proc
  proc.once ??= () => proc
  proc.off ??= () => proc
  proc.removeListener ??= () => proc
  proc.cwd ??= () => '/'
}

const root = typeof globalThis !== 'undefined' ? globalThis
  : (typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : {}))

installNodeShims(root)
