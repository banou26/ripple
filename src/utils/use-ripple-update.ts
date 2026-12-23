import { shell } from '@fkn/lib'
import { useEffect, useState } from 'react'

import { isFramed } from './framed'
import { pageWorkHere, pageWorkRunning } from './page-work'
import { reloadPage } from './reload'

/**
 * Takes a downloaded update at the first safe moment and reloads onto it; true from then until the reload.
 *
 * Due when a newer worker waits, when another tab took one and this page's controller changed, or when fkn.app's update
 * was taken, which leaves this document on the old build under the new shell. Safe only at top level (the page around an
 * embed reloads it), online (the document is never cached), while nothing here is `busy` and no page work runs in any
 * Ripple page: Firefox ends the old worker's download streams the moment the new one activates. At most two reloads in
 * five minutes per tab.
 */
export type UpdateTiming = {
  /**
   * Within this time of a page load the waiting worker is adopted without a reload: measured on a server with
   * torrent.fkn.app's headers, the document already runs the new build's code after one refresh, while its worker stays in
   * `waiting`. One that turns up later belongs to other code, so that page reloads.
   */
  adoptWindowMs: number
  takeWaitMs: number
  recheckMs: number
}

export const UPDATE_TIMING: UpdateTiming = {
  adoptWindowMs: 10_000,
  // Chromium can drop a `skipWaiting()` activation when an event restarts the old worker mid-stop. A reload without it
  // still runs the new code, since the document is never cached and names the entry by its hash.
  takeWaitMs: 5_000,
  recheckMs: 1_000,
}

const POLL_MS = 15 * 60_000

const RELOADS_KEY = 'ripple-update-reloads'
const RELOAD_LIMIT = 2
const RELOAD_WINDOW_MS = 5 * 60_000

const mayReload = (): boolean => {
  try {
    const now = Date.now()
    const recent = (JSON.parse(sessionStorage.getItem(RELOADS_KEY) ?? '[]') as number[])
      .filter((at) => now - at < RELOAD_WINDOW_MS)
    if (recent.length >= RELOAD_LIMIT) return false
    sessionStorage.setItem(RELOADS_KEY, JSON.stringify([...recent, now]))
    return true
  } catch {
    // no record means no guard, and an unguarded reload can loop
    return false
  }
}

const NOT_TYPED = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])

// /watch also with its video paused or ended: a reload would lose the position and play from 0:00. An empty or read-only
// field holds nothing, so the field left focused after an add does not hold a background tab
const busy = (): boolean => {
  if (/^\/watch\/*$/i.test(location.pathname)) return true
  if ([...document.querySelectorAll('video')].some((video) => !video.paused && !video.ended)) return true
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return true
  const focused = document.activeElement
  if (focused instanceof HTMLInputElement) return !NOT_TYPED.has(focused.type) && !focused.readOnly && focused.value !== ''
  if (focused instanceof HTMLTextAreaElement) return !focused.readOnly && focused.value !== ''
  return focused instanceof HTMLElement && focused.isContentEditable && focused.textContent !== ''
}

const takeOver = (container: ServiceWorkerContainer, worker: ServiceWorker, waitMs: number): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      container.removeEventListener('controllerchange', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, waitMs)
    container.addEventListener('controllerchange', done)
    worker.postMessage({ type: 'take-over' })
  })

/** `timing` is for the tests: under a runner `performance.now()` is always past any real adopt window. */
export const useRippleUpdate = (timing: UpdateTiming = UPDATE_TIMING): boolean => {
  const [updating, setUpdating] = useState(false)

  // FKN Desktop restarts into an update of its own while its window is hidden, and opens this page in a new tab. It may
  // while that loses nothing, also with torrents running, which go on after it. A new tab saves a link's file again.
  useEffect(() => {
    const tell = () => shell.setIdle(!busy() && !pageWorkHere() && !/^\/download\/*$/i.test(location.pathname))
    tell()
    const timer = window.setInterval(tell, timing.recheckMs)
    return () => window.clearInterval(timer)
  }, [timing])

  useEffect(() => {
    const container = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? navigator.serviceWorker : null
    let cancelled = false
    let registration: ServiceWorkerRegistration | null = null
    // from finding a worker to adopt until its `controllerchange`, so that the adoption does not also reload
    let adopting = false
    // the first worker to claim a page also fires `controllerchange`, which is a first visit and not an update
    let hadController = container !== null && container.controller !== null
    let next: 'adopt' | 'reload' | null = null
    let checking = false
    let going = false
    let recheck: number | undefined

    const go = async () => {
      going = true
      setUpdating(true)
      const waiting = registration?.waiting
      if (waiting && container) await takeOver(container, waiting, timing.takeWaitMs)
      if (!cancelled) reloadPage()
    }

    const check = async () => {
      if (cancelled || checking || going || next === null) return
      checking = true
      const held = await pageWorkRunning()
      checking = false
      if (cancelled || held) return
      if (next === 'adopt') {
        next = null
        window.clearInterval(recheck)
        recheck = undefined
        registration?.waiting?.postMessage({ type: 'take-over' })
      } else if (navigator.onLine && !busy() && mayReload()) void go()
    }

    const want = (action: 'adopt' | 'reload') => {
      if (cancelled || (action === 'reload' && isFramed())) return
      if (next !== 'reload') next = action
      recheck ??= window.setInterval(check, timing.recheckMs)
      void check()
    }

    const offShell = shell.onUpdateTaken(() => want('reload'))

    const look = () => {
      if (cancelled || !registration?.waiting) return
      if (performance.now() < timing.adoptWindowMs) {
        adopting = true
        want('adopt')
      } else want('reload')
    }

    const onControllerChange = () => {
      const had = hadController
      hadController = true
      if (adopting) {
        // this page's adoption, or another page taking the same worker first
        adopting = false
        look()
        return
      }
      if (had) want('reload')
    }

    const watch = (r: ServiceWorkerRegistration) => {
      if (cancelled) return
      registration = r
      look()
      r.addEventListener('updatefound', () => {
        const installing = r.installing
        if (!installing) return
        installing.addEventListener('statechange', look)
      })
    }

    const poll = () => { void registration?.update().catch(() => {}) }
    const timer = window.setInterval(poll, POLL_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') poll() }

    if (container) {
      container.addEventListener('controllerchange', onControllerChange)
      document.addEventListener('visibilitychange', onVisible)
      // index.tsx registers the worker on `load`, so on a first visit there is no registration yet, and `ready` gives it
      void container.getRegistration().then((r) => {
        if (cancelled) return
        if (r) watch(r)
        else void container.ready.then(watch)
      })
    }

    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.clearInterval(recheck)
      document.removeEventListener('visibilitychange', onVisible)
      container?.removeEventListener('controllerchange', onControllerChange)
      offShell()
    }
  }, [timing])

  return updating
}
