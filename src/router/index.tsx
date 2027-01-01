import type { RouteObject } from 'react-router-dom'

import { useEffect, useRef } from 'react'
import { RouterProvider } from 'react-router'
import { createBrowserRouter, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'

import Add from './add'
import Embed from './embed'
import Home from './home'
import Legal from './legal'
import Privacy from './privacy'
import Settings from './settings'
import { Hints } from '../components/hint'
import { StorageRefused } from '../components/storage-refused'
import { shownLanguage, startLanguage, uiLanguage } from '../i18n'
import { PluginHost } from '../plugins/plugin-host'
import { SettingsCloudSync } from '../components/settings-cloud-sync'
import { isFramed } from '../utils/framed'
import { FolderWork } from './folder-work'
import { registerLaunchNavigator } from './launch-queue'
import { useLeavePrompt } from './leave-prompt'
import { getRoutePath, getRouterRoutePath, Route } from './path'

const routes: RouteObject[] = [
  {
    path: getRouterRoutePath(Route.HOME),
    element: <Home/>
  },
  {
    path: getRouterRoutePath(Route.ADD),
    element: <Add/>
  },
  {
    path: getRouterRoutePath(Route.WATCH),
    element: <Embed/>
  },
  {
    path: getRouterRoutePath(Route.DOWNLOAD),
    element: <Embed mode="download"/>
  },
  {
    path: getRouterRoutePath(Route.LEGAL),
    element: <Legal/>
  },
  {
    path: getRouterRoutePath(Route.PRIVACY),
    element: <Privacy/>
  },
  {
    path: getRouterRoutePath(Route.SETTINGS),
    element: <Settings/>
  },
  // Cloudflare Pages serves the app for every path, so an address the app does not know lands on the library
  {
    path: '*',
    element: <Navigate to={getRoutePath(Route.HOME)} replace/>
  }
]

/** Keeps the page-level launchQueue consumer attached across routes and sends incoming launches to Home. */
export const LaunchBridge = () => {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const pathRef = useRef(pathname)
  useEffect(() => {
    pathRef.current = pathname
  }, [pathname])
  useEffect(() => {
    if (isFramed()) return
    return registerLaunchNavigator(() => {
      if (pathRef.current !== getRoutePath(Route.HOME)) void navigate(getRoutePath(Route.HOME))
    })
  }, [navigate])
  return null
}

const Pages = () => {
  useLeavePrompt()
  return (
    <>
      <LaunchBridge/>
      <Outlet/>
      <SettingsCloudSync/>
      <FolderWork/>
      <PluginHost/>
    </>
  )
}

// two levels, so that an error StorageRefused passes on has the router's own page to go to
export const pages: RouteObject[] = [{ children: [{ element: <Pages/>, errorElement: <StorageRefused/>, children: routes }] }]

const router = createBrowserRouter(pages)

// a link's language holds on /watch and /download alone, so a page reached from one in place shows the viewer's own
router.subscribe(() => { if (uiLanguage() !== shownLanguage()) void startLanguage() })

export const RouterMount = () => {
  return (
    <>
      <RouterProvider router={router}/>
      {/* one instance for every route, outside every scrolling and clipping container */}
      <Hints/>
    </>
  )
}
export default RouterMount
