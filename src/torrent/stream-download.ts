// src/sw.js is the other half. The two cannot import from each other, so the url prefix and the message names are in both.

import { intl } from '../i18n'
import { STREAM_PREFIX } from '../stream-guard'
import { pageWork } from '../utils/page-work'

// Short enough to stay inside the click's transient activation so the download is not treated as unsolicited.
const READY_MS = 3_000
const FIRST_PULL_MS = 15_000
// A service worker is killed when it looks idle, and chunk traffic over a MessagePort does not count as activity.
const PING_MS = 10_000
const MISSED_PONGS = 3
/**
 * How long the frame and the port outlive the last byte. Removing the frame before the browser has committed the response
 * as a download cancels it silently: a small one (1652 bytes) never appeared, and given a few seconds it always did.
 */
const CLOSE_GRACE_MS = 10_000

const grace = (then: () => void) => new Promise<void>((resolve) => setTimeout(() => { then(); resolve() }, CLOSE_GRACE_MS))

export type Sink = {
  write: (chunk: Uint8Array) => Promise<void>
  close: () => Promise<void>
  abort: () => Promise<void>
}

// Not an <a download> click, which Chromium runs outside the service worker. allow-same-origin, or the frame's opaque
// origin has no service worker. allow-scripts, since WebKit sends a sandboxed frame to one only with both (bug 239379).
// A URL the worker fails to claim loads the app, which refuses to start there (stream-guard.ts).
const openDownloadFrame = (url: string): HTMLIFrameElement => {
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.setAttribute('sandbox', 'allow-downloads allow-same-origin allow-scripts')
  frame.src = url
  document.body.appendChild(frame)
  return frame
}

const aborted = (message: string) => {
  const error = new Error(message)
  // the save handlers read this name as the user's own cancel, and show no failure toast
  error.name = 'AbortError'
  return error
}

const interrupted = () => new Error(intl.formatMessage({ id: 'The download was interrupted', defaultMessage: 'The download was interrupted' }))

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then((v) => { clearTimeout(timer); resolve(v) }, () => { clearTimeout(timer); resolve(null) })
  })

// Transferring a buffer the view does not own whole would detach bytes the caller still has, so such a chunk is copied.
const detachable = (chunk: Uint8Array) =>
  chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength

/** `onFailure` hears at once that the browser ended the download. A write does too, but the next may be hours away. */
export const openStreamSink = async (name: string, size = 0, onFailure: (error: Error) => void = () => {}): Promise<Sink | null> => {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null

  const registration = await withTimeout(navigator.serviceWorker.ready, READY_MS)
  const worker = registration?.active
  // Without a controller the synthetic URL is a plain 404 from the network.
  if (!worker || !navigator.serviceWorker.controller) return null

  const id = crypto.randomUUID()
  const channel = new MessageChannel()
  const port = channel.port1

  let credits = 0
  let failure: Error | null = null
  let wake: (() => void) | null = null
  const changed = () => new Promise<void>((resolve) => { wake = resolve })
  const notify = () => { const w = wake; wake = null; w?.() }

  const fail = (error: Error) => { failure ??= error; notify(); onFailure(failure) }

  let registered = () => {}
  const opened = new Promise<true>((resolve) => { registered = () => resolve(true) })

  const ready = new Promise<void>((resolve) => {
    let first = true
    port.onmessage = (event) => {
      const msg = event.data
      if (!msg) return
      if (msg.type === 'stream-ready') { registered(); return }
      if (msg.type === 'pull') {
        credits++
        if (first) { first = false; resolve() }
        notify()
        return
      }
      if (msg.type === 'cancel') fail(aborted('The download was cancelled'))
      if (msg.type === 'error') { fail(interrupted()); resolve() }
    }
  })

  worker.postMessage({ type: 'stream-open', id, name, size }, [channel.port2])
  // The frame's fetch and this message travel separately, and a fetch that lands first is answered 404.
  if (!await withTimeout(opened, READY_MS)) { port.onmessage = null; port.close(); return null }

  const frame = openDownloadFrame(STREAM_PREFIX + id + '/' + encodeURIComponent(name))

  let missed = 0
  // past `end` the worker has nothing left to do for this download, so a missed pong says nothing
  let ended = false
  const heartbeat = setInterval(() => {
    if (ended) return
    if (++missed > MISSED_PONGS) fail(interrupted())
    else worker.postMessage({ type: 'ping', id })
  }, PING_MS)
  const onWorkerMessage = (event: MessageEvent) => {
    if (event.data?.type === 'pong' && event.data.id === id) missed = 0
  }
  navigator.serviceWorker.addEventListener('message', onWorkerMessage)

  const teardown = () => {
    clearInterval(heartbeat)
    navigator.serviceWorker.removeEventListener('message', onWorkerMessage)
    window.removeEventListener('pagehide', onPageHide)
    port.onmessage = null
    port.close()
    frame.remove()
  }
  const abort = () => {
    try { port.postMessage({ type: 'abort', reason: 'cancelled' }) } catch { /* already gone */ }
    teardown()
  }
  // Left mid-save, Chrome's download stays in progress forever and Firefox's is listed as finished but short: aborted,
  // both show it failed. A page in Chrome's back-forward cache carries on when brought back, so it is left alone (all
  // measured), and sw.js fails it if it never is. Firefox 157 never caches a page with a Web Lock, as every save has.
  const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) abort() }
  window.addEventListener('pagehide', onPageHide)

  const started = await Promise.race([
    ready.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), FIRST_PULL_MS)),
  ])
  if (failure) { teardown(); throw failure }
  if (!started) { teardown(); return null }

  return {
    write: async (chunk) => {
      while (credits <= 0 && !failure) await changed()
      if (failure) throw failure
      credits--
      const owned = detachable(chunk)
      const data = owned ? chunk : chunk.slice()
      port.postMessage({ type: 'chunk', data }, [data.buffer])
    },
    close: async () => {
      if (failure) { teardown(); throw failure }
      ended = true
      port.postMessage({ type: 'end' })
      // Not torn down yet, see CLOSE_GRACE_MS. Updates wait for it too: the worker still holds the last chunks, and
      // Firefox ends its streams the moment a new worker takes over (a 512 MB save ended 11 MB short).
      void pageWork(() => grace(teardown))
    },
    abort: async () => abort(),
  }
}
