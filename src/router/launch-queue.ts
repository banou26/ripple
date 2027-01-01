import { matchPath } from 'react-router-dom'

import { Route, getRouterRoutePath } from './path'

export type LaunchHandler = (params: LaunchParams) => void | Promise<void>

const at = (route: Route, url: URL) => matchPath(getRouterRoutePath(route), url.pathname)

/** Whether a launch carries files or a link that the library page handles. */
export const isActionableLaunch = (params: LaunchParams, origin: string): boolean => {
  if (params.files?.length) return true
  if (!params.targetURL) return false
  try {
    const url = new URL(params.targetURL, origin)
    if (at(Route.HOME, url)) {
      return Boolean(url.searchParams.get('magnet'))
        || Boolean(url.searchParams.get('add'))
        || (url.searchParams.has('group') && url.hash.length > 1)
    }
    if (at(Route.ADD, url)) {
      return Boolean(url.searchParams.get('magnet')) || url.hash.length > 1
    }
    return false
  } catch {
    return false
  }
}

let attachedQueue: LaunchQueue | null = null
let pending: LaunchParams[] = []
let listener: LaunchHandler | null = null
let navigateToHome: (() => void) | null = null
let draining = false

const drain = async () => {
  if (draining) return
  draining = true
  try {
    while (listener && pending.length > 0) {
      const next = pending.shift()
      if (!next) break
      await listener(next)
    }
  } finally {
    draining = false
    if (listener && pending.length > 0) void drain()
  }
}

const onLaunch = (params: LaunchParams) => {
  if (!isActionableLaunch(params, window.location.origin)) return
  pending.push(params)
  if (listener) return drain()
  navigateToHome?.()
}

/**
 * Installs one consumer for the lifetime of each `window.launchQueue` instance.
 * Tracking identity avoids re-attaching during ordinary route transitions while still
 * picking up a replaced queue mock between tests.
 */
export const attachLaunchQueue = () => {
  const queue = window.launchQueue
  if (!queue || queue === attachedQueue) return
  if (attachedQueue !== null) pending = []
  attachedQueue = queue
  try {
    queue.setConsumer(onLaunch)
  } catch {
    attachedQueue = null
  }
}

export const registerLaunchHandler = (handler: LaunchHandler): (() => void) => {
  listener = handler
  attachLaunchQueue()
  void drain()
  return () => { if (listener === handler) listener = null }
}

export const registerLaunchNavigator = (fn: () => void): (() => void) => {
  navigateToHome = fn
  attachLaunchQueue()
  return () => { if (navigateToHome === fn) navigateToHome = null }
}

export const resetLaunchQueueForTests = () => {
  attachedQueue = null
  pending = []
  listener = null
  navigateToHome = null
  draining = false
}
