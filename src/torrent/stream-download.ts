// src/sw.js is the other half. The two files cannot import from each other, so the prefix and the message names are duplicated deliberately.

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
 * How long the frame and the port outlive the last byte.
 *
 * Posting `end` does not mean the browser has committed the response as a download yet, and removing
 * the frame destroys the browsing context that owns it, which cancels it. Measured as a four-way A/B
 * against the real worker with the same 1652 bytes under the same name: torn down immediately the
 * download NEVER appeared, with a declared Content-Length and without; given a few seconds it
 * appeared every time in both. The page still reported success either way, so the failure is silent.
 *
 * A big file hides this because the writes themselves take longer than the commit does; it is the
 * small ones, a subtitle track or a short archive, that lose the race.
 */
const CLOSE_GRACE_MS = 10_000

const grace = (then: () => void) => new Promise<void>((resolve) => setTimeout(() => { then(); resolve() }, CLOSE_GRACE_MS))

export type Sink = {
  write: (chunk: Uint8Array) => Promise<void>
  close: () => Promise<void>
  abort: () => Promise<void>
}

// A hidden iframe navigated at the URL, NOT an <a download> click: Chromium runs a download started by the download attribute outside the service worker entirely.
// allow-scripts because WebKit sends a sandboxed frame to the service worker only when its sandbox allows scripts and same-origin (DocumentLoader.cpp, bug 239379), so Safari's saves fell back to memory. A URL the worker fails to claim loads the app, which refuses to start there (stream-guard.ts).
// allow-same-origin is not optional: without it the frame gets an opaque origin, which no service worker controls, so the request would skip the worker.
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
  // The name the save handlers already recognise as "the user changed their mind" (home.tsx isSaveCancelled), so no failure toast; covers closing the save dialog and cancelling in the browser's own download UI (sw.js cancel()).
  error.name = 'AbortError'
  return error
}

const interrupted = () => new Error(intl.formatMessage({ id: 'The download was interrupted', defaultMessage: 'The download was interrupted' }))

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then((v) => { clearTimeout(timer); resolve(v) }, () => { clearTimeout(timer); resolve(null) })
  })

// May transfer only when the view owns its whole buffer, which holds for both producers here (reads come back as fresh structured clones, zip headers are freshly allocated); anything else must be copied, because transferring a shared buffer detaches bytes the caller still owns.
const detachable = (chunk: Uint8Array) =>
  chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength

/** `onFailure` hears at once that the browser ended the download, as its own list of downloads can. A write hears it too, but a save can wait hours for its next one. */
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
      // the worker could not answer the frame, so no bytes will ever be asked for
      if (msg.type === 'error') { fail(interrupted()); resolve() }
    }
  })

  worker.postMessage({ type: 'stream-open', id, name, size }, [channel.port2])
  // The frame's fetch and this message reach the worker by separate routes, and a fetch that lands first is answered 404 "Unknown download". Bounded by READY_MS so a worker that never answers still leaves the fallback its click.
  if (!await withTimeout(opened, READY_MS)) { port.onmessage = null; port.close(); return null }

  const frame = openDownloadFrame(STREAM_PREFIX + id + '/' + encodeURIComponent(name))

  let missed = 0
  // Set once `end` has been posted. Past that the worker has nothing left to do for this download
  // and a missed pong says nothing, so the heartbeat must stop escalating while the grace window
  // below keeps everything else alive.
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
  // A page that goes away mid-save otherwise leaves Chrome's download in progress forever and Firefox's short but
  // listed as finished; aborted, both show it failed. Chrome does keep a page mid-save in its back-forward cache, and
  // brought back it carries the save on to the end, so that one is left alone (all measured), and sw.js fails it if it
  // never comes back. Firefox 157 never caches a page that holds a Web Lock, which every save does (pageWork).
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
      // Deliberately NOT torn down here: see CLOSE_GRACE_MS. The frame has to outlive the commit or
      // the download is cancelled before it exists, silently, and this resolves as a success anyway.
      // Updates wait for it as well: the worker still holds the last chunks, and Firefox ends its
      // streams the moment a new worker takes over (a 512 MB save ended 11 MB short, measured).
      void pageWork(() => grace(teardown))
    },
    abort: async () => abort(),
  }
}
