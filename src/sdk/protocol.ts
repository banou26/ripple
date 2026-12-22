import type { RippleErrorCode } from './errors'

/** FKN `packages.connect` protocol tag spoken by `@banou/ripple`. */
export const CLIENT_PROTOCOL_TAG = 'ripple-client@1'

/** RPC protocol level implemented by this build of the client SDK. */
export const CLIENT_PROTOCOL_VERSION = 1

/** Maximum byte length read in a single RPC `read` call. */
export const CLIENT_MAX_READ_BYTES = 4 * 1024 * 1024

/** Default chunk size in bytes used by `file.stream()`. */
export const CLIENT_DEFAULT_CHUNK_BYTES = 1024 * 1024

/** Subpath mounted by `packages.connect` for headless package connections. */
export const CLIENT_ROUTE = '/client'

/** Version handshake returned by the Ripple package host before other calls. */
export type Hello = {
  protocol: number
  min: number
}

/** Result of negotiating the host protocol level against this client SDK build. */
export type Negotiation =
  | { usable: true, level: number }
  | { usable: false, reason: 'outdated' }

/** Checks protocol compatibility between the client SDK and Ripple package host. */
export const negotiate = (hello: Hello): Negotiation => {
  if (CLIENT_PROTOCOL_VERSION < hello.min) return { usable: false, reason: 'outdated' }
  return { usable: true, level: Math.min(CLIENT_PROTOCOL_VERSION, hello.protocol) }
}

/** Envelope returned across osra so structured error codes survive the origin boundary. */
export type RpcResult<T> =
  | { ok: true, value: T }
  | { ok: false, code: RippleErrorCode, message: string }

/** Input accepted by `ripple.add()`: a magnet URI or raw `.torrent` file bytes. */
export type TorrentSource = { magnet: string } | { torrentFile: Uint8Array }

/** High-level lifecycle state of a client-owned temporary torrent. */
export type RippleTorrentState =
  | 'metadata'
  | 'downloading'
  | 'seeding'
  | 'completed'
  | 'paused'
  | 'queued'
  | 'checking'
  | 'retrying'
  | 'error'

/** Metadata and download progress for one non-pad file in a torrent. */
export type RippleFileInfo = {
  /** Engine file index addressed when selecting files or reading bytes. */
  index: number
  /** Full path inside the torrent (for example `Show/Episode 1.mkv`). */
  path: string
  /** Final path segment (basename). */
  name: string
  /** Exact size in bytes. */
  size: number
  /** Estimated bytes available on disk for this file. */
  downloaded: number
  /** Fraction available on disk from `0` to `1`. */
  progress: number
  /** Whether this file is currently selected for download. */
  selected: boolean
}

/** Live status snapshot for one temporary torrent added over this client connection. */
export type RippleTorrentStatus = {
  infoHash: string
  name: string
  state: RippleTorrentState
  metadataReady: boolean
  size: number
  downloaded: number
  progress: number
  downloadRate: number
  uploadRate: number
  peers: number
  seeds: number
  files: RippleFileInfo[]
  storageFull: boolean
  /** A chosen file is bigger than all the room this browser gives. It can be read as it streams, and is never whole here. */
  tooBig: boolean
  storageUnavailable: boolean
  error: string | null
}

/** Wire options sent when adding a torrent for a caller connection. */
export type WireAddOptions = {
  files?: number[]
  sequential?: boolean
}

/** Wire options sent when reading a byte range from a torrent file. */
export type WireReadOptions = {
  readId: string
  prioritize?: boolean
  bulk?: boolean
}

/** Result returned by the host after staging a torrent for the connection. */
export type WireAddResult = {
  handleId: string
  infoHash: string
  status: RippleTorrentStatus
}

/** RPC contract exposed by Ripple's package host over `ripple-client@1`. */
export type RippleHub = {
  hello: () => Promise<Hello>
  add: (source: TorrentSource, options?: WireAddOptions) => Promise<RpcResult<WireAddResult>>
  status: (handleId: string) => Promise<RpcResult<RippleTorrentStatus>>
  selectFiles: (handleId: string, indices: number[] | null) => Promise<RpcResult<RippleTorrentStatus>>
  subscribe: (handleId: string, listener: (status: RippleTorrentStatus) => void) => Promise<RpcResult<string>>
  unsubscribe: (subscriptionId: string) => Promise<void>
  read: (handleId: string, fileIndex: number, offset: number, length: number, options: WireReadOptions) => Promise<RpcResult<Uint8Array>>
  cancelRead: (readId: string) => Promise<void>
  release: (handleId: string) => Promise<void>
}
