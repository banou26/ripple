import { useEffect } from 'react'
import { matchPath } from 'react-router-dom'

import { isFramed } from '../utils/framed'
import { namedMagnet, referringSite } from './add-request'
import { attachLaunchQueue, registerLaunchHandler } from './launch-queue'
import { Route, getRouterRoutePath } from './path'

type Launch = {
  /** The library has been read, so what is already in it is known. */
  listed: boolean
  commitMagnet: (text: string, link: { from: string | null }) => boolean
  addTorrentFiles: (files: Iterable<File>) => Promise<void>
  askAboutLink: (magnet: string) => void
  /** The link of a group. */
  receive: (fragment: string) => void
}

/** What opened the page: a magnet in its address, and each link or file the system hands to the installed app. */
export const useLaunch = ({ listed, commitMagnet, addTorrentFiles, askAboutLink, receive }: Launch) => {
  useEffect(() => { attachLaunchQueue() }, [])

  useEffect(() => {
    if (!listed) return
    // a launch's address is read as the router reads a path, so /Add and /add/ are /add, as they are in a tab
    const at = (route: Route, url: URL) => matchPath(getRouterRoutePath(route), url.pathname)
    const addFromLaunchUrl = (rawUrl: string | undefined, from: string | null = null) => {
      if (!rawUrl) return
      try {
        const url = new URL(rawUrl, window.location.origin)
        const magnet = at(Route.HOME, url) && url.searchParams.get('magnet')
        if (magnet) commitMagnet(magnet, { from })
      } catch {}
    }
    // asks first, as a tab does for the same address; the launch does not say which site sent it
    const askAboutLaunchedLink = (rawUrl: string | undefined): boolean => {
      if (!rawUrl) return false
      try {
        const url = new URL(rawUrl, window.location.origin)
        if (url.hash && (at(Route.ADD, url) ? !url.searchParams.has('magnet') : at(Route.HOME, url) && url.searchParams.has('group'))) {
          receive(url.hash.slice(1))
          return true
        }
        const magnet = at(Route.ADD, url)
          ? namedMagnet(url.searchParams.get('magnet') ?? '', url.searchParams.get('name'))
          : at(Route.HOME, url) && url.searchParams.get('add')
        if (!magnet) return false
        askAboutLink(magnet)
        return true
      } catch { return false }
    }

    // protocol-handler launches arrive as /?magnet=..., and never in a frame, whose page wrote the address
    if (!isFramed()) addFromLaunchUrl(window.location.href, referringSite())
    // left in place, a removed torrent would come back on the next reload, and the list sync would send it to every device
    if (window.location.search.includes('magnet=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.hash)
    }

    return registerLaunchHandler(async (params: LaunchParams) => {
      if (!askAboutLaunchedLink(params.targetURL)) addFromLaunchUrl(params.targetURL)
      if (params.files?.length) {
        const files = await Promise.all(params.files.map((handle) => handle.getFile()))
        await addTorrentFiles(files)
      }
    })
  }, [listed, addTorrentFiles, askAboutLink, commitMagnet, receive])
}
