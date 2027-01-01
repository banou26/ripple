import type { Torrent } from './types'
import type { SaveLocation } from './library'
import type { EngineTransport } from './vpn-config'
import type { NetworkSettings } from './network-settings'

import { TORRENT_FLAG } from 'libtorrent-wasm'

import { intl } from '../i18n'
import { getHumanReadableByteString } from '../utils/bytes'
import { magnetParam } from './magnet'
import { hasPlayableFile } from './watch'
import { moveReadiness, pendingLabel } from './save-location'
import { limitLabel } from './rate-limits'
import { contentFiles, finished, isIncomplete, leavesFilesOut, onlyChosenFile, stopped } from './types'

// The menu and the dialog of a row both render this list. The state of a libtorrent flag is read from the engine's
// `t.flags`, never from the last click, since libtorrent refuses some combinations and changes others itself. There is
// no switch for local peer discovery: the session turns it off, whatever the torrent's own flag says.
// `typed` marks a label a person or a plugin wrote, which takes the direction of its own words. `disabled` is the
// reason shown. The radios that share a `group` are one choice.

export type OptionItem =
  | {
    kind: 'toggle'
    id: string
    label: string
    typed?: boolean
    hint?: string
    checked: boolean
    disabled?: string
    apply: (on: boolean) => void
  }
  | {
    kind: 'radio'
    id: string
    group: string
    label: string
    hint?: string
    selected: boolean
    disabled?: string
    apply: () => void
  }
  | {
    kind: 'action'
    id: string
    label: string
    typed?: boolean
    hint?: string
    danger?: boolean
    disabled?: string
    run: () => void
  }

export type OptionGroup = {
  id: string
  label: string
  typed?: boolean
  items: OptionItem[]
}

export interface TorrentOptionContext {
  /**
   * Whether the files are somewhere the person can open, so that a removal can keep them. Browser storage is not: files
   * left there would take quota with no way to reach them. A one-off "Save to disk" leaves no trace and is not counted.
   */
  savedToUserStorage: boolean
  /** Its own choice, or the global default. */
  intended?: SaveLocation
  /** Where its bytes are now, which differs while a move is pending. */
  current?: SaveLocation
  /** Absent with no folder or no live grant. */
  folderName?: string
  folderReady?: boolean
  /** In bytes per second, 0 for unlimited. libtorrent accepts a torrent's own limit above these and never reaches it. */
  sessionLimits?: { down: number, up: number }
  /** Global discovery overrides from Settings. */
  networkSettings?: NetworkSettings
  /** Absent until the engine has said. */
  transport?: EngineTransport | null
  /** Absent leaves the Groups part out. */
  groups?: { id: string, name: string, holds: boolean }[]
}

export interface TorrentOptionActions {
  setFlags: (flags: number, mask: number) => void
  reannounce: () => void
  moveInQueue: (where: 'top' | 'up' | 'down' | 'bottom') => void
  recheck: () => void
  pause: () => void
  resume: () => void
  /** Runs it outside libtorrent's queue. `resume` hands it back. */
  forceStart: () => void
  remove: () => void
  removeWithFiles: () => void
  downloadAllFiles: () => void
  /** Keeps the torrent in the library. */
  deleteLocalFiles: () => void
  setLocation: (location: SaveLocation) => void
  /** False lets Ripple delete the files later without asking, so the caller confirms it. */
  setKept: (kept: boolean) => void
  setFirstLast: (on: boolean) => void
  pickFolder: () => void
  limitRate: (direction: 'down' | 'up') => void
  watch: () => void
  save: () => void
  drive?: { label: string, run: () => void }
  embed: () => void
  copyMagnet: () => void
  copyName: () => void
  copyInfoHash: () => void
  saveTorrentFile: () => void
  retryNow: () => void
  start: () => void
  /** Present only where the browser can open files the person points at. */
  findFiles?: () => void
  setInGroup: (id: string, on: boolean) => void
  newGroup: () => void
  /** Present only when the row can move that way, as is `moveDown`. */
  moveUp?: () => void
  moveDown?: () => void
}

const has = (t: Torrent, flag: number) => (t.flags & flag) !== 0

const isGhost = (t: Torrent) => t.state === 'missing'

// Neither has an engine handle, and a command for one would name no torrent.
const hasNoHandle = (t: Torrent) => isGhost(t) || t.state === 'starting'

export const buildTorrentOptions = (
  t: Torrent,
  a: TorrentOptionActions,
  context: TorrentOptionContext = { savedToUserStorage: false },
): OptionGroup[] => {
  // the reason every control that needs an engine handle is off
  const ghost = !hasNoHandle(t)
    ? undefined
    : isGhost(t) ? intl.formatMessage({ id: 'Not on this device', defaultMessage: 'Not on this device' }) : intl.formatMessage({ id: 'Still starting', defaultMessage: 'Still starting' })
  const complete = t.progress >= 1
  const sequential = has(t, TORRENT_FLAG.sequentialDownload)
  // paused and still auto-managed is libtorrent's queue holding it, which its Resume hands it straight back to; an
  // error keeps auto-management on as well, and a resume does not clear one
  const queueHolds = has(t, TORRENT_FLAG.paused) && has(t, TORRENT_FLAG.autoManaged) && t.state !== 'retrying'

  const sessionLimits = context.sessionLimits ?? { down: 0, up: 0 }

  const actions: OptionItem[] = []
  // a ghost lists files synced from another device: Watch would start the whole download without asking
  if (hasPlayableFile(t) && !isGhost(t)) {
    actions.push({
      kind: 'action',
      id: 'watch',
      label: intl.formatMessage({ id: 'Watch', defaultMessage: 'Watch' }),
      run: a.watch,
    })
  }
  // a created source has no other seed to download from, and its `/source/<hash>` path answers no read without the handle
  // the page held, so it can only be removed; see `waitsForItsSource` in use-torrents.ts
  if (isGhost(t) && t.saveTo !== 'source') {
    actions.push({
      kind: 'action',
      id: 'start',
      label: intl.formatMessage({ id: 'Download to this device', defaultMessage: 'Download to this device' }),
      run: a.start,
    })
    if (t.lost && a.findFiles) {
      actions.push({
        kind: 'action',
        id: 'find-files',
        // with no list of them here there may be any number, and 0 would read as one in French
        label: intl.formatMessage({ id: '{count, plural, one {Find the file} other {Find the files}}', defaultMessage: '{count, plural, one {Find the file} other {Find the files}}' }, { count: t.lost.length || Infinity }),
        run: a.findFiles,
      })
    }
  }
  if (!hasNoHandle(t) && t.saveTo !== 'source' && context.current !== 'folder' && (leavesFilesOut(t) || isIncomplete(t))) {
    actions.push({
      kind: 'action',
      id: 'download-all-files',
      label: intl.formatMessage({ id: 'Download all files', defaultMessage: 'Download all files' }),
      run: a.downloadAllFiles,
    })
  }
  if (!!contentFiles(t.files).length && complete && !isGhost(t)) {
    actions.push({
      kind: 'action',
      id: 'save',
      label: onlyChosenFile(t) ? intl.formatMessage({ id: 'Save to disk', defaultMessage: 'Save to disk' }) : intl.formatMessage({ id: 'Save as a zip', defaultMessage: 'Save as a zip' }),
      run: a.save,
    })
  }
  if (a.drive) actions.push({ kind: 'action', id: 'drive', label: a.drive.label, run: a.drive.run })
  if (t.magnet) {
    actions.push({
      kind: 'action',
      id: 'embed',
      label: intl.formatMessage({ id: 'Get a share link', defaultMessage: 'Get a share link' }),
      run: a.embed,
    })
  }
  actions.push({
    kind: 'action',
    id: 'copy-name',
    label: intl.formatMessage({ id: 'Copy name', defaultMessage: 'Copy name' }),
    // a live row with neither metadata nor a `dn` shows a placeholder where its name goes
    disabled: !ghost && !t.files?.length && !magnetParam(t.magnet ?? '', 'dn')
      ? intl.formatMessage({ id: 'Waiting for metadata', defaultMessage: 'Waiting for metadata' })
      : undefined,
    run: a.copyName,
  })
  if (t.infoHash) {
    actions.push({
      kind: 'action',
      id: 'copy-info-hash',
      label: intl.formatMessage({ id: 'Copy info hash', defaultMessage: 'Copy info hash' }),
      run: a.copyInfoHash,
    })
  }
  if (t.magnet) {
    actions.push({
      kind: 'action',
      id: 'copy-magnet',
      label: intl.formatMessage({ id: 'Copy magnet', defaultMessage: 'Copy magnet' }),
      run: a.copyMagnet,
    })
    actions.push({
      kind: 'action',
      id: 'save-torrent-file',
      label: intl.formatMessage({ id: 'Save .torrent', defaultMessage: 'Save .torrent' }),
      // rebuilt from the resume data, which has no info dictionary before the swarm has sent one
      disabled: !t.files?.length
        ? (isGhost(t) ? intl.formatMessage({ id: 'Not on this device', defaultMessage: 'Not on this device' }) : intl.formatMessage({ id: 'Waiting for metadata', defaultMessage: 'Waiting for metadata' }))
        : undefined,
      run: a.saveTorrentFile,
    })
  }

  const groups: OptionGroup[] = []
  if (actions.length) groups.push({ id: 'actions', label: intl.formatMessage({ id: 'Actions', defaultMessage: 'Actions' }), items: actions })

  const maintenance: OptionItem[] = [
    {
      kind: 'action',
      id: 'toggle-run',
      label: stopped(t)
        ? (finished(t) ? intl.formatMessage({ id: 'Start', defaultMessage: 'Start' }) : intl.formatMessage({ id: 'Resume', defaultMessage: 'Resume' }))
        : (finished(t) ? intl.formatMessage({ id: 'Stop', defaultMessage: 'Stop' }) : intl.formatMessage({ id: 'Pause', defaultMessage: 'Pause' })),
      disabled: ghost,
      run: () => (stopped(t) ? a.resume() : a.pause()),
    },
    ...(queueHolds || t.forced
      ? [{
        kind: 'toggle' as const,
        id: 'force-start',
        label: intl.formatMessage({ id: 'Force start', defaultMessage: 'Force start' }),
        checked: t.forced === true,
        apply: (on: boolean) => (on ? a.forceStart() : a.resume()),
      }]
      : []),
    {
      kind: 'action',
      id: 'recheck',
      label: intl.formatMessage({ id: 'Force recheck', defaultMessage: 'Force recheck' }),
      disabled: ghost ?? (t.state === 'checking' ? intl.formatMessage({ id: 'Already checking', defaultMessage: 'Already checking' }) : undefined),
      run: a.recheck,
    },
  ]

  // a stalled torrent waits out a backoff and is not paused, so a resume does nothing for it
  if (t.state === 'retrying') {
    maintenance.splice(1, 0, {
      kind: 'action',
      id: 'retry-now',
      label: intl.formatMessage({ id: 'Try again now', defaultMessage: 'Try again now' }),
      run: a.retryNow,
    })
  }

  // A removal deletes only Ripple's own copy. A ghost has none, a move to the folder deleted it, and a source torrent
  // reads the person's own files. "Remove from the library" next to a copy is offered only when the folder has a whole
  // one too, since files left in browser storage could never be opened.
  const ripplesCopy = !isGhost(t) && t.saveTo !== 'source' && context.current !== 'folder'
  if (ripplesCopy && !hasNoHandle(t) && t.ephemeral !== true) {
    maintenance.push({
      kind: 'action',
      id: 'delete-local-files',
      label: intl.formatMessage({ id: 'Delete local files', defaultMessage: 'Delete local files' }),
      hint: intl.formatMessage({ id: 'Keep in library to download later', defaultMessage: 'Keep in library to download later' }),
      danger: true,
      run: a.deleteLocalFiles,
    })
  }
  if (!ripplesCopy || context.savedToUserStorage) {
    maintenance.push({
      kind: 'action',
      id: 'remove',
      label: intl.formatMessage({ id: 'Remove from the library', defaultMessage: 'Remove from the library' }),
      danger: true,
      run: a.remove,
    })
  }
  if (ripplesCopy) {
    maintenance.push({
      kind: 'action',
      id: 'remove-files',
      label: context.savedToUserStorage || t.created === true
        ? intl.formatMessage({ id: 'Remove and delete Ripple\'s copy', defaultMessage: 'Remove and delete Ripple\'s copy' })
        : intl.formatMessage({ id: 'Remove and delete the files', defaultMessage: 'Remove and delete the files' }),
      danger: true,
      run: a.removeWithFiles,
    })
  }

  groups.push({ id: 'maintenance', label: intl.formatMessage({ id: 'Manage', defaultMessage: 'Manage' }), items: maintenance })

  if (context.folderReady && !hasNoHandle(t)) {
    const intended = context.intended ?? 'browser'
    const current = context.current ?? 'browser'
    const readiness = moveReadiness({ current, intended, complete, folderReady: true, leavesFilesOut: leavesFilesOut(t) })
    const pending = pendingLabel(readiness, context.folderName, intl)
    groups.push({
      id: 'location',
      label: intl.formatMessage({ id: 'Set location', defaultMessage: 'Set location' }),
      items: [
        {
          kind: 'radio',
          id: 'location-browser',
          group: 'location',
          label: intl.formatMessage({ id: 'Keep in browser storage', defaultMessage: 'Keep in browser storage' }),
          selected: intended === 'browser',
          apply: () => a.setLocation('browser'),
        },
        {
          kind: 'radio',
          id: 'location-folder',
          group: 'location',
          label: context.folderName === undefined
            ? intl.formatMessage({ id: 'Move to your folder', defaultMessage: 'Move to your folder' })
            : intl.formatMessage({ id: 'Move to {folder}', defaultMessage: 'Move to {folder}' }, { folder: context.folderName }),
          hint: intended === 'folder' && pending ? pending : undefined,
          selected: intended === 'folder',
          apply: () => a.setLocation('folder'),
        },
        {
          kind: 'action',
          id: 'pick-folder',
          label: intl.formatMessage({ id: 'Choose another folder...', defaultMessage: 'Choose another folder...' }),
          // Ripple saves to ONE granted folder, so this changes it for every torrent
          hint: intl.formatMessage({ id: 'Applies to every torrent', defaultMessage: 'Applies to every torrent' }),
          run: a.pickFolder,
        },
      ],
    })
  }

  // For every torrent, not only temporary ones, so the control can be found before it is needed.
  groups.push({
    id: 'keep',
    label: intl.formatMessage({ id: 'Storage', defaultMessage: 'Storage' }),
    items: [
      {
        kind: 'toggle',
        id: 'keep',
        label: intl.formatMessage({ id: 'Keep this download', defaultMessage: 'Keep this download' }),
        checked: t.ephemeral !== true,
        // keyed by infohash, not handle, so it works on a torrent this device does not run
        disabled: t.infoHash ? undefined : intl.formatMessage({ id: 'Waiting for the info hash', defaultMessage: 'Waiting for the info hash' }),
        apply: (on) => a.setKept(on),
      },
    ],
  })

  groups.push(
    {
      id: 'order',
      label: intl.formatMessage({ id: 'Piece order', defaultMessage: 'Piece order' }),
      items: [
        {
          kind: 'radio',
          id: 'order-rarest',
          group: 'order',
          label: intl.formatMessage({ id: 'Rarest first', defaultMessage: 'Rarest first' }),
          selected: !sequential,
          // libtorrent's default picker, which has no flag: it is what `sequentialDownload` replaces
          disabled: ghost ?? (complete ? intl.formatMessage({ id: 'Already downloaded', defaultMessage: 'Already downloaded' }) : undefined),
          apply: () => a.setFlags(0, TORRENT_FLAG.sequentialDownload),
        },
        {
          kind: 'radio',
          id: 'order-sequential',
          group: 'order',
          label: intl.formatMessage({ id: 'Download in sequential order', defaultMessage: 'Download in sequential order' }),
          selected: sequential,
          disabled: ghost ?? (complete ? intl.formatMessage({ id: 'Already downloaded', defaultMessage: 'Already downloaded' }) : undefined),
          apply: () => a.setFlags(TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload),
        },
        {
          kind: 'toggle',
          id: 'first-last',
          label: intl.formatMessage({ id: 'Download first and last pieces first', defaultMessage: 'Download first and last pieces first' }),
          checked: t.firstLast === true,
          // composes with the piece order, as in qBittorrent, so it is no third radio
          disabled: ghost ?? (complete ? intl.formatMessage({ id: 'Already downloaded', defaultMessage: 'Already downloaded' }) : undefined),
          apply: (on) => a.setFirstLast(on),
        },
      ],
    },
    // The hint shows the limit last asked for, not the engine's: its getters are sync calls that only run inside a tick,
    // and would hang here. It names the session's limit where that one is lower.
    {
      id: 'speed',
      label: intl.formatMessage({ id: 'Speed', defaultMessage: 'Speed' }),
      items: ([
        ['limit-down', intl.formatMessage({ id: 'Limit download rate...', defaultMessage: 'Limit download rate...' }), 'down', t.downloadLimit, sessionLimits.down],
        ['limit-up', intl.formatMessage({ id: 'Limit upload rate...', defaultMessage: 'Limit upload rate...' }), 'up', t.uploadLimit, sessionLimits.up],
      ] as const).map(([id, label, direction, own, global]) => ({
        kind: 'action' as const,
        id,
        label,
        hint: limitLabel(own, global, intl),
        disabled: ghost,
        run: () => a.limitRate(direction),
      })),
    },
    {
      id: 'peers',
      label: intl.formatMessage({ id: 'Finding peers', defaultMessage: 'Finding peers' }),
      items: [
        // phrased as "Disable", like libtorrent's own flags, so nothing is inverted on the way in or out
        {
          kind: 'toggle',
          id: 'dht',
          label: intl.formatMessage({ id: 'Disable DHT for this torrent', defaultMessage: 'Disable DHT for this torrent' }),
          checked: Boolean(context.networkSettings?.disableDht) || has(t, TORRENT_FLAG.disableDht),
          disabled: ghost ?? (context.networkSettings?.disableDht
            ? intl.formatMessage({ id: 'Disabled in Settings', defaultMessage: 'Disabled in Settings' })
            : undefined),
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.disableDht : 0, TORRENT_FLAG.disableDht),
        },
        {
          kind: 'toggle',
          id: 'pex',
          label: intl.formatMessage({ id: 'Disable PeX for this torrent', defaultMessage: 'Disable PeX for this torrent' }),
          checked: Boolean(context.networkSettings?.disablePex) || has(t, TORRENT_FLAG.disablePex),
          disabled: ghost ?? (context.networkSettings?.disablePex
            ? intl.formatMessage({ id: 'Disabled in Settings', defaultMessage: 'Disabled in Settings' })
            : undefined),
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.disablePex : 0, TORRENT_FLAG.disablePex),
        },
        // with the VPN off only WebSocket trackers are in reach, and none of those can be asked before its time
        ...(context.transport === 'direct' ? [] : [{
          kind: 'action' as const,
          id: 'reannounce',
          label: intl.formatMessage({ id: 'Force reannounce', defaultMessage: 'Force reannounce' }),
          disabled: ghost,
          run: a.reannounce,
        }]),
      ],
    },
    {
      id: 'sharing',
      label: intl.formatMessage({ id: 'Sharing', defaultMessage: 'Sharing' }),
      items: [
        {
          kind: 'toggle',
          id: 'upload-only',
          label: intl.formatMessage({ id: 'Upload mode', defaultMessage: 'Upload mode' }),
          checked: has(t, TORRENT_FLAG.uploadMode),
          disabled: ghost,
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.uploadMode : 0, TORRENT_FLAG.uploadMode),
        },
        {
          kind: 'toggle',
          id: 'super-seed',
          label: intl.formatMessage({ id: 'Super seeding mode', defaultMessage: 'Super seeding mode' }),
          checked: has(t, TORRENT_FLAG.superSeeding),
          // libtorrent ignores it while anything is missing
          disabled: ghost ?? (complete ? undefined : intl.formatMessage({ id: 'Available once downloaded', defaultMessage: 'Available once downloaded' })),
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.superSeeding : 0, TORRENT_FLAG.superSeeding),
        },
      ],
    },
  )

  // only an auto-managed torrent has a position, and any other reports -1
  if (t.queuePosition >= 0 && !isGhost(t)) {
    groups.push({
      id: 'queue',
      label: intl.formatMessage({ id: 'Queue position {position}', defaultMessage: 'Queue position {position}' }, { position: t.queuePosition + 1 }),
      items: ([
        ['queue-top', intl.formatMessage({ id: 'Move to top', defaultMessage: 'Move to top' }), 'top'],
        ['queue-up', intl.formatMessage({ id: 'Move up', defaultMessage: 'Move up' }), 'up'],
        ['queue-down', intl.formatMessage({ id: 'Move down', defaultMessage: 'Move down' }), 'down'],
        ['queue-bottom', intl.formatMessage({ id: 'Move to bottom', defaultMessage: 'Move to bottom' }), 'bottom'],
      ] as const).map(([id, label, where]) => ({
        kind: 'action' as const,
        id,
        label,
        run: () => a.moveInQueue(where),
      })),
    })
  }

  // last, so that a long list of groups pushes no other part down; a group holds torrents by info hash
  if (context.groups && t.infoHash) {
    groups.push({
      id: 'groups',
      label: intl.formatMessage({ id: 'Groups', defaultMessage: 'Groups' }),
      items: [
        ...context.groups.map((g): OptionItem => ({ kind: 'toggle', id: `group-${g.id}`, label: g.name, typed: true, checked: g.holds, apply: (on) => a.setInGroup(g.id, on) })),
        { kind: 'action', id: 'new-group', label: intl.formatMessage({ id: 'New group...', defaultMessage: 'New group...' }), run: a.newGroup },
      ],
    })
  }
  if (a.moveUp || a.moveDown) {
    groups.push({
      id: 'list-order',
      label: intl.formatMessage({ id: 'List order', defaultMessage: 'List order' }),
      items: [
        ...(a.moveUp ? [{ kind: 'action' as const, id: 'list-move-up', label: intl.formatMessage({ id: 'Move up', defaultMessage: 'Move up' }), run: a.moveUp }] : []),
        ...(a.moveDown ? [{ kind: 'action' as const, id: 'list-move-down', label: intl.formatMessage({ id: 'Move down', defaultMessage: 'Move down' }), run: a.moveDown }] : []),
      ],
    })
  }
  return groups
}

/**
 * What the confirmation of a removal says, `rows` being the torrents of it that are on this device: with none, the
 * library loses them on every device. Only the deleting words carry `rememberKey`, since a "Don't ask again" ticked
 * under any others must never skip a later deletion.
 */
export const removalWords = (rows: readonly Torrent[], inFolder: (t: Torrent) => boolean): { body: string, confirmLabel: string, rememberKey?: string } => {
  if (!rows.length) {
    return {
      body: intl.formatMessage({ id: 'They leave your library on every device.', defaultMessage: 'They leave your library on every device.' }),
      confirmLabel: intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' }),
    }
  }
  const lost = rows.filter((t) => !inFolder(t) && t.saveTo !== 'source')
  if (!lost.length) {
    return {
      body: rows.every(inFolder)
        ? intl.formatMessage({ id: 'The files stay in your folder.', defaultMessage: 'The files stay in your folder.' })
        : intl.formatMessage({ id: 'The downloaded files stay, but its progress is forgotten.', defaultMessage: 'The downloaded files stay, but its progress is forgotten.' }),
      confirmLabel: intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' }),
    }
  }
  const size = getHumanReadableByteString(lost.reduce((n, t) => n + (t.downloaded ?? 0), 0), true)
  return {
    body: intl.formatMessage({ id: 'This deletes the {size} already downloaded.', defaultMessage: 'This deletes the {size} already downloaded.' }, { size }),
    confirmLabel: intl.formatMessage({ id: 'Remove and delete', defaultMessage: 'Remove and delete' }),
    rememberKey: 'ripple:confirm-remove',
  }
}
