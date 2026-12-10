import { connect, install } from '@fkn/lib/packages'

import type { RippleConnect } from './client'
import { createRipple } from './client'
import { rippleError } from './errors'
import type { RippleHub } from './protocol'
import { CLIENT_PROTOCOL_TAG, CLIENT_ROUTE } from './protocol'

/** Package identifier used with `@fkn/lib/packages`. */
export const RIPPLE_PACKAGE = 'npm:@banou/ripple'

/** FKN `packages.connect` protocol tag spoken by the `@banou/ripple` client SDK. */
export const RIPPLE_PROTOCOL = CLIENT_PROTOCOL_TAG

/** Headless package entrypoint path inside `@banou/ripple`. */
export const RIPPLE_CLIENT_PATH = CLIENT_ROUTE

/** Options customizing how {@link connectPackage} installs and connects to Ripple. */
export type ConnectPackageOptions = {
  /** Override package URI (defaults to `npm:@banou/ripple`). */
  uri?: string
  /** Override mount subpath inside the package (defaults to `/client`). */
  path?: string
  signal?: AbortSignal
}

const combineSignals = (a?: AbortSignal, b?: AbortSignal): { signal?: AbortSignal, cleanup: () => void } => {
  if (!a && !b) return { signal: undefined, cleanup: () => {} }
  if (a && !b) return { signal: a, cleanup: () => {} }
  if (!a && b) return { signal: b, cleanup: () => {} }
  const controller = new AbortController()
  const abortFromA = () => controller.abort(a?.reason)
  const abortFromB = () => controller.abort(b?.reason)
  if (a?.aborted) {
    abortFromA()
    return { signal: controller.signal, cleanup: () => {} }
  }
  if (b?.aborted) {
    abortFromB()
    return { signal: controller.signal, cleanup: () => {} }
  }
  a?.addEventListener('abort', abortFromA, { once: true })
  b?.addEventListener('abort', abortFromB, { once: true })
  return {
    signal: controller.signal,
    cleanup: () => {
      a?.removeEventListener('abort', abortFromA)
      b?.removeEventListener('abort', abortFromB)
    },
  }
}

/**
 * Production `@fkn/lib/packages` transport: silently installs Ripple with `noConfirm: true`
 * and connects on `/client` using `ripple-client@1`.
 */
export const connectPackage = (options?: ConnectPackageOptions): RippleConnect => async (onClosed, clientSignal) => {
  const uri = options?.uri ?? RIPPLE_PACKAGE
  const path = options?.path ?? RIPPLE_CLIENT_PATH
  const { signal, cleanup } = combineSignals(options?.signal, clientSignal)
  if (signal?.aborted) {
    cleanup()
    throw rippleError('aborted', 'ripple: aborted before connecting')
  }

  const connectInstalled = async (targetUri: string): Promise<RippleHub> => {
    const connection = await connect<RippleHub>(targetUri, { protocol: RIPPLE_PROTOCOL, path, signal })
    const finish = () => {
      cleanup()
      onClosed?.()
    }
    void connection.closed.then(finish, finish)
    return connection.remote
  }

  try {
    const installed = await install(uri, { noConfirm: true })
    if (installed === null) throw rippleError('unavailable', 'ripple: the package was not installed')
    if (signal?.aborted) throw rippleError('aborted', 'ripple: aborted before connecting')

    try {
      return await connectInstalled(installed.uri)
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      const retryable = code === 'timeout' || code === 'unavailable'
      if (!retryable || installed.version === null || signal?.aborted) throw err
      const latest = await install(uri, { noConfirm: true, latest: true })
      if (latest === null || latest.version === installed.version) throw err
      if (signal?.aborted) throw rippleError('aborted', 'ripple: aborted before connecting')
      return await connectInstalled(latest.uri)
    }
  } catch (err) {
    cleanup()
    throw err
  }
}

/** Default `@banou/ripple` client connected via FKN's sandbox package runtime. */
export const ripple = createRipple(connectPackage())

export { createRipple } from './client'
export type {
  AddTorrentOptions,
  FileDataOptions,
  ReadOptions,
  RippleClient,
  RippleConnect,
  RippleFile,
  RippleTorrent,
  StreamOptions,
  WaitOptions,
} from './client'
export { isRippleError, rippleError } from './errors'
export type { RippleError, RippleErrorCode } from './errors'
export {
  CLIENT_DEFAULT_CHUNK_BYTES,
  CLIENT_MAX_READ_BYTES,
  CLIENT_PROTOCOL_VERSION,
  negotiate,
} from './protocol'
export type {
  Hello,
  Negotiation,
  RippleFileInfo,
  RippleHub,
  RippleTorrentState,
  RippleTorrentStatus,
  RpcResult,
  TorrentSource,
  WireAddOptions,
  WireAddResult,
  WireReadOptions,
} from './protocol'

export type {
  AddResult,
  Button,
  ButtonPage,
  ButtonPlace,
  ClickContext,
  DetailTab,
  FileAddOptions,
  PageOpen,
  PageSize,
  PluginError,
  PluginEvents,
  PluginFile,
  PluginFolder,
  PluginGroup,
  PluginLimits,
  PluginNetwork,
  PluginPeer,
  PluginState,
  PluginTorrent,
  PluginTracker,
  Ripple,
  RipplePlugin,
  Source,
  Switch,
} from '../plugins/contract'
