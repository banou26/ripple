import type { LinkLanguages } from './embed-link'
import type { EncodedMagnet } from './magnet-codec'

export enum Route {
  HOME = 'HOME',
  ADD = 'ADD',
  WATCH = 'WATCH',
  DOWNLOAD = 'DOWNLOAD',
  LEGAL = 'LEGAL',
  PRIVACY = 'PRIVACY',
  SETTINGS = 'SETTINGS'
}

// Nothing here may change what happens: /add shows a person what a stranger proposes and waits for them
type AddOptions = { magnet: string, name?: string }
// `m` is the packed magnet and `magnet` its base64 (magnet-codec.ts). `files` is the download page's selection, and without
// it that page takes `fileIndex`, so swapping /watch for /download downloads the file the link was playing.
type EmbedSource = { magnet: string } | { m: string } | { torrentFile: string }
type EmbedOptions = EmbedSource & LinkLanguages & { fileIndex?: string, files?: string, anime?: '0' | '1' }

/**
 * `torrent` is an info hash, never a row id: that is a libtorrent handle, which names another torrent in the next session.
 * `magnet` is for a tab that cannot take the torrent from the player, which offers the add dialog instead.
 */
type HomeOptions = { torrent?: string, magnet?: EncodedMagnet | null }

const Routes = {
  [Route.HOME]: (options?: HomeOptions) => {
    const query = new URLSearchParams(options?.torrent ? { torrent: options.torrent } : {})
    if (options?.magnet) query.set(options.magnet.key, options.magnet.value)
    return query.toString() ? `/?${query.toString()}` : '/'
  },
  [Route.ADD]: (options: AddOptions) => `/add?${new URLSearchParams(options).toString()}`,
  [Route.WATCH]: (options: EmbedOptions) => linkPath(Route.WATCH, new URLSearchParams(options)),
  [Route.DOWNLOAD]: (options: EmbedOptions) => linkPath(Route.DOWNLOAD, new URLSearchParams(options)),
  [Route.LEGAL]: () => '/legal',
  [Route.PRIVACY]: () => '/privacy',
  [Route.SETTINGS]: () => '/settings'
} as const

const RouterRoutes = {
  [Route.HOME]: '/',
  [Route.ADD]: '/add',
  [Route.WATCH]: '/watch',
  [Route.DOWNLOAD]: '/download',
  [Route.LEGAL]: '/legal',
  [Route.PRIVACY]: '/privacy',
  [Route.SETTINGS]: '/settings'
} as const

/**
 * The parameters go after the `#`, which a browser never sends, so the host is not told which torrent and files a visit is
 * about.
 */
export const linkPath = (route: Route.WATCH | Route.DOWNLOAD, params: URLSearchParams) => `${RouterRoutes[route]}#${params}`

/** Reads the query too, which older links use. A name in both is the `#`'s. */
export const linkParams = ({ search, hash }: { search: string, hash: string }) =>
  new URLSearchParams([...new URLSearchParams(hash.slice(1)), ...new URLSearchParams(search)])

export const getRouterRoutePath = (route: Route) => RouterRoutes[route]

export const getRoutePath = <T extends Route>(route: T, args?: Parameters<(typeof Routes)[T]>[0]) =>
  Routes[route](args as any)
