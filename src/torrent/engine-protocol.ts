// The engine needs a dedicated worker: `createSyncAccessHandle` is absent in a SharedWorker.
// A follower forwards the exact message a direct client would post, so no command needs a translation here.

export const CONTROL_CHANNEL = 'ripple:torrent'

// one per follower: a BroadcastChannel deserialises its payload in every listening context, and reads are megabytes
export const replyChannel = (clientId: string) => `ripple:torrent:${clientId}`

export const ENGINE_LOCK = 'ripple:torrent-engine'

// Names one engine session: after a handover a handle names another torrent, so a stale `remove` would delete its files.
export type Generation = string

const randomId = (): string =>
  globalThis.crypto?.randomUUID?.() ?? `c${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`

export const newClientId = randomId
export const newGeneration = randomId

export const hasWebLocks = (): boolean => typeof navigator !== 'undefined' && !!navigator.locks

export type TransportHost = {
  message: (msg: any) => void
  error: (message: string, fatal: boolean) => void
}

export type Transport = {
  post: (msg: any, transfer: Transferable[]) => void
  destroy: () => void
  /**
   * Commands accepted and never sent, handed over and forgotten. A follower queues until a leader speaks and is replaced
   * when its page becomes the leader, which would otherwise lose the `add-magnet` that `/watch` sends on mount.
   */
  pending?: () => any[]
}

export type TransportFactory = (host: TransportHost, docId: string) => Transport

// no read replies: those go to the asker's own channel
export const BROADCAST_TYPES = new Set([
  'ready', 'state', 'list', 'storage-unavailable', 'storage-full', 'added', 'add-failed', 'worker-error', 'error', 'fatal',
])

export const ENGINE_RESET = 'engine-reset'

/** Awaited by the page. Answered `{ type: 'answer', id, value }` or `{ ..., error }`, to the asker alone. */
export const ASKS = new Set([
  'save-progress', 'export-start', 'export-chunk', 'import-start', 'add-trackers',
  'add-web-seeds', 'remove-web-seed', 'add-nzb-webseed', 'remove-nzb-webseed', 'get-nntp-server',
  'start-many', 'torrent-detail', 'read-magnet', 'find-files',
])

// Ten of the 500 ms ticks at which the leader posts state, for a busy main thread. Playwright's headless Firefox
// throttles that tick hard, real browsers in the background do not. Too low costs little, since any later broadcast marks
// the leader up again; too high, and commands are posted to a leader that is gone.
export const LEADER_SILENCE_MS = 5_000

/**
 * Commands whose `handle` means something only in the session that issued it: a new engine numbers its torrents in the
 * order it meets them, so one carried over could act on another torrent, and `remove` deletes files. They are dropped at
 * a handover. The rest name an info hash or no target, and must be carried: see `Transport.pending`.
 */
export const SESSION_SCOPED = new Set([
  'add-trackers', 'add-web-seeds', 'remove-web-seed', 'add-nzb-webseed', 'remove-nzb-webseed',
  'cancel-read', 'delete-file', 'delete-local-files', 'force-start', 'inspect', 'pause', 'queue-move', 'read', 'reannounce', 'recheck', 'remove', 'resume',
  'retry', 'serve', 'set-flags', 'set-limits', 'set-plan', 'torrent-detail', 'watch',
])

export const isSessionScoped = (type: unknown): boolean =>
  typeof type === 'string' && SESSION_SCOPED.has(type)
