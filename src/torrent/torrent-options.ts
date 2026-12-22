import type { Torrent } from './types'
import type { SaveLocation } from './library'
import type { EngineTransport } from './vpn-config'

import { TORRENT_FLAG } from 'libtorrent-wasm'

import { intl } from '../i18n'
import { getHumanReadableByteString } from '../utils/bytes'
import { magnetParam } from './magnet'
import { hasPlayableFile } from './watch'
import { moveReadiness, pendingLabel } from './save-location'
import { limitLabel } from './rate-limits'
import { contentFiles, finished, isIncomplete, leavesFilesOut, onlyChosenFile, stopped } from './types'

/**
 * What a user may change about one torrent, defined once and rendered twice.
 *
 * There are two surfaces onto this: a right-click menu on the row, and a dialog behind the row's
 * options button. They are different shapes for different moments, not different feature sets, and
 * the way to keep them that way is for neither to know what the options are. Both walk this list.
 *
 * Two rules run through the whole file.
 *
 * The state shown is always the ENGINE's, read from `t.flags`, never a memory of what was last
 * clicked. libtorrent refuses some combinations and drives others itself, so a control that
 * remembers its own request eventually disagrees with the torrent it claims to describe.
 *
 * A control that cannot change an outcome is not shown at all. Local peer discovery is the clearest
 * case: libtorrent has a per-torrent flag for it, and the session disables LSD outright
 * (`wrapper.cpp` `enable_lsd, false`), so a switch for it would be furniture. The same reasoning
 * keeps queue moves hidden unless the torrent is actually queued.
 */

export type OptionItem =
  | {
    kind: 'toggle'
    id: string
    label: string
    /** A label somebody typed, a group's name, which takes the direction of its own words. */
    typed?: boolean
    /** A short state or scope note, only where the label does not already say it. */
    hint?: string
    checked: boolean
    /** Why this cannot be used right now, or absent when it can. */
    disabled?: string
    apply: (on: boolean) => void
  }
  | {
    kind: 'radio'
    id: string
    /** Items sharing a `group` are one choice; exactly one of them is selected. */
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
    /** A label somebody wrote, a plugin's, which takes the direction of its own words. */
    typed?: boolean
    hint?: string
    /** Destructive, so it is separated and marked in both surfaces. */
    danger?: boolean
    disabled?: string
    run: () => void
  }

export type OptionGroup = {
  id: string
  label: string
  /** A label somebody wrote, a plugin's name, which takes the direction of its own words. */
  typed?: boolean
  items: OptionItem[]
}

/**
 * What is true about this torrent's surroundings, which the torrent itself cannot say.
 */
export interface TorrentOptionContext {
  /**
   * Whether this torrent's files exist somewhere the person can actually open.
   *
   * Ripple downloads into OPFS, which is browser-private storage with no path, no file manager
   * entry and no way for anyone to reach it except through Ripple. So "remove the torrent and keep
   * the files" is a real choice only once the bytes have also been written into the folder the user
   * chose; against OPFS alone it promises to keep something that is not keepable, and quietly
   * leaves the origin quota spent on data nobody can ever open again.
   *
   * Two signals count: the engine's save path once the torrent has moved into the folder, which
   * needs no live grant, and the auto-save mirror of a whole copy there. A one-off "Save to disk"
   * also puts the bytes somewhere real, and leaves no state to observe, so it is not counted; the
   * cost of that is an option hidden from someone who could have used it, which is the safe
   * direction to be wrong in.
   */
  savedToUserStorage: boolean
  /** Where this torrent's files are meant to be, its own choice or the global default. */
  intended?: SaveLocation
  /** Where its bytes actually are right now, which disagrees while a move is pending. */
  current?: SaveLocation
  /** The granted folder's name, absent when there is no folder or no live grant. */
  folderName?: string
  /** Whether a folder is usable at all right now, which decides if the choice can even be offered. */
  folderReady?: boolean
  /**
   * The ceilings applying to everything at once, in bytes per second, 0 meaning unlimited.
   *
   * Needed here because a per-torrent ceiling above the session one is accepted by libtorrent and
   * then ignored: a torrent can never exceed the global limit. Without the session figure to
   * compare against, the item would show a number that is not the one in force and read as broken.
   */
  sessionLimits?: { down: number, up: number }
  /** How the engine reaches its peers, absent until it has said. */
  transport?: EngineTransport | null
  /** Each group, `holds` when this torrent is in it. Absent leaves the Groups part out. */
  groups?: { id: string, name: string, holds: boolean }[]
}

/** Everything the option list needs to be able to do. Supplied by whoever renders it. */
export interface TorrentOptionActions {
  setFlags: (flags: number, mask: number) => void
  reannounce: () => void
  moveInQueue: (where: 'top' | 'up' | 'down' | 'bottom') => void
  recheck: () => void
  pause: () => void
  resume: () => void
  /** Run it outside libtorrent's queue. `resume` hands it back. */
  forceStart: () => void
  remove: () => void
  removeWithFiles: () => void
  /** Re-select all files and download any missing ones for an incomplete kept torrent. */
  downloadAllFiles: () => void
  /** Delete all local bytes in browser storage while keeping the torrent in the library to download later. */
  deleteLocalFiles: () => void
  /** Choose where this torrent's files belong. The move itself follows when it can. */
  setLocation: (location: SaveLocation) => void
  /**
   * Whether Ripple may delete this torrent's bytes to make room.
   *
   * `true` means keep it, which is the direction the control is worded in. Turning it OFF makes the
   * data auto-deletable later with no further interaction, so the caller is expected to confirm that
   * direction; this module only declares the control.
   */
  setKept: (kept: boolean) => void
  /** Fetch the head and tail of each wanted file ahead of the middle. */
  setFirstLast: (on: boolean) => void
  /** Choose or change the folder, which is the picker qBittorrent's Set location opens. */
  pickFolder: () => void
  /** Open the speed ceiling editor for this torrent, one direction at a time as qBittorrent does. */
  limitRate: (direction: 'down' | 'up') => void
  /** Open the player. Only reachable when the torrent has something playable in it. */
  watch: () => void
  /** Write its chosen files out: the one there is, or a zip of several. */
  save: () => void
  /** Open the embed builder for this torrent. */
  embed: () => void
  /** Put this torrent's magnet on the clipboard. */
  copyMagnet: () => void
  /** Put this torrent's name, as its row shows it, on the clipboard. */
  copyName: () => void
  /** Put this torrent's info hash on the clipboard. Only offered when it has one. */
  copyInfoHash: () => void
  /** Write this torrent's .torrent out, rebuilt from the metadata the engine has. */
  saveTorrentFile: () => void
  /** Stop waiting out the recovery backoff and try again now. */
  retryNow: () => void
  /** Add a library entry back to the session, for a torrent this device knows and is not running. */
  start: () => void
  /** Share such a torrent from the files the person points at (present only where the browser can open them). */
  findFiles?: () => void
  /** Put this torrent in the group, or take it out. */
  setInGroup: (id: string, on: boolean) => void
  /** Ask for a name, and make a group of this torrent. */
  newGroup: () => void
  /** Move one step earlier in custom list order (present only when movable). */
  moveUp?: () => void
  /** Move one step later in custom list order (present only when movable). */
  moveDown?: () => void
}

const has = (t: Torrent, flag: number) => (t.flags & flag) !== 0

/**
 * A torrent this device knows about but has not added to the session. It has no engine handle, so
 * nothing here can act on it, and its `flags` of 0 would otherwise read as "every option off".
 */
const isGhost = (t: Torrent) => t.state === 'missing'

/**
 * A torrent with no engine handle behind it, for either of the two reasons there are.
 *
 * A ghost is not on this device at all. A `starting` row is on its way but the session does not exist
 * yet, which on a reload lasts over a second while the relay grants a listen port. Neither can be
 * acted on, and acting on one sends a command naming no torrent, so both disable the same controls.
 * They differ only in what is OFFERED instead: a ghost gets "Download to this device", and a
 * starting torrent gets nothing, because it is already doing that.
 */
const hasNoHandle = (t: Torrent) => isGhost(t) || t.state === 'starting'

export const buildTorrentOptions = (
  t: Torrent,
  a: TorrentOptionActions,
  context: TorrentOptionContext = { savedToUserStorage: false },
): OptionGroup[] => {
  // named `ghost` throughout for the reason it usually is one, but it covers both handle-less cases:
  // every control it disables would otherwise send a command naming no torrent
  const ghost = !hasNoHandle(t)
    ? undefined
    : isGhost(t) ? intl.formatMessage({ id: 'Not on this device', defaultMessage: 'Not on this device' }) : intl.formatMessage({ id: 'Still starting', defaultMessage: 'Still starting' })
  const complete = t.progress >= 1
  const sequential = has(t, TORRENT_FLAG.sequentialDownload)
  // paused and still auto-managed is libtorrent's queue holding it, which its Resume hands it straight back to; an
  // error keeps auto-management on as well, and a resume does not clear one
  const queueHolds = has(t, TORRENT_FLAG.paused) && has(t, TORRENT_FLAG.autoManaged) && t.state !== 'retrying'

  const sessionLimits = context.sessionLimits ?? { down: 0, up: 0 }

  /**
   * The things that used to be buttons on the row.
   *
   * The row kept seven of them and could not take another, which is what pushed this menu into
   * existence in the first place. It now keeps four icons for what people reach for constantly and
   * everything else lives here, where it has room for a name.
   */
  const actions: OptionItem[] = []
  // Not for a ghost. Its file list is synced from another device, so it now looks playable while
  // none of the bytes are here, and Watch would silently start the full permanent download that the
  // row's own Download button exists to ask for.
  if (hasPlayableFile(t) && !isGhost(t)) {
    actions.push({
      kind: 'action',
      id: 'watch',
      label: intl.formatMessage({ id: 'Watch', defaultMessage: 'Watch' }),
      run: a.watch,
    })
  }
  /*
   * A ghost can be fetched again, EXCEPT the one kind whose bytes were never in a swarm.
   *
   * A created source is a torrent somebody made from their own files, so there is nobody to download
   * it FROM: this device was the only seed. Its entry points at `/source/<hash>`, which is not a
   * directory at all but a key into handles the page holds for one session, so starting it tells the
   * engine to fetch into a location whose reads nothing answers.
   *
   * A source entry only reaches this row when the page could not keep a handle for it, which is what
   * makes it unrecoverable in the first place, so the only honest thing to offer is removal. See
   * `waitsForItsSource` in use-torrents.ts.
   */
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
  if (t.magnet) {
    actions.push({
      kind: 'action',
      id: 'embed',
      // a magnet is the whole of a share link, so this needs no metadata and no bytes on disk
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
      // the magnet IS the torrent's name, so this asks nothing of the engine and works on a ghost
      label: intl.formatMessage({ id: 'Copy magnet', defaultMessage: 'Copy magnet' }),
      run: a.copyMagnet,
    })
    actions.push({
      kind: 'action',
      id: 'save-torrent-file',
      label: intl.formatMessage({ id: 'Save .torrent', defaultMessage: 'Save .torrent' }),
      /*
       * Needs the METADATA, which is a different question from having bytes on disk.
       *
       * There is no copy of it to hand back: a magnet carries an infohash and the engine fetches the
       * rest from the swarm, after which the info dictionary lives only in the resume blob. A torrent
       * whose swarm has not answered yet has no blob to read, and one this device is not running
       * cannot be asked to write one.
       */
      disabled: !t.files?.length
        ? (isGhost(t) ? intl.formatMessage({ id: 'Not on this device', defaultMessage: 'Not on this device' }) : intl.formatMessage({ id: 'Waiting for metadata', defaultMessage: 'Waiting for metadata' }))
        : undefined,
      run: a.saveTorrentFile,
    })
  }

  const groups: OptionGroup[] = []
  // Named apart from the 'manage' group below, which was also "This torrent" and made the menu read
  // as though it repeated itself. This one is what you do WITH the content; that one is what you do
  // TO the torrent.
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

  // A stalled torrent is waiting out a backoff rather than paused, so "resume" would do nothing for
  // it. This is the item that actually shortens the wait.
  if (t.state === 'retrying') {
    maintenance.splice(1, 0, {
      kind: 'action',
      id: 'retry-now',
      label: intl.formatMessage({ id: 'Try again now', defaultMessage: 'Try again now' }),
      run: a.retryNow,
    })
  }

  /**
   * Which removals are real for this torrent.
   *
   * Removing deletes only Ripple's own copy. A ghost has none here, nor has a torrent moved into
   * the person's folder, since the move deleted it, nor one made in place from the person's own
   * files, so forgetting the entry is the only thing removal can mean for those. A torrent living
   * only in OPFS cannot have its files "kept", because there is nowhere for them to be kept:
   * offering it would promise something the storage cannot deliver. Only once a whole copy is also
   * in the user's own folder do both readings exist, and only then are both offered. One made from
   * the person's own files and copied into browser storage deletes only that copy.
   */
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

  /**
   * Where this torrent's files belong.
   *
   * Two radios rather than a path field, because there are exactly two places a browser can put
   * them and neither is a path the user types. Offered only when a folder is actually usable: with
   * no grant there is one option, which is not a choice.
   *
   * The hint carries the pending state rather than a separate row, since choosing a folder for
   * something still downloading is a reasonable thing to ask for and the honest answer is "when it
   * finishes" rather than a refusal.
   */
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
          // Ripple saves to ONE granted directory, so this changes it for everything rather than for
          // this torrent alone, which a per-torrent menu would otherwise imply
          hint: intl.formatMessage({ id: 'Applies to every torrent', defaultMessage: 'Applies to every torrent' }),
          run: a.pickFolder,
        },
      ],
    })
  }

  /**
   * Whether this download survives, worded as KEEPING rather than as its opposite.
   *
   * Positive direction on purpose: promoting is the safe, common action and reads as switching
   * something on. The off direction is the one that can lose data, and it loses it LATER, silently,
   * with no further interaction, so the caller confirms it where Ripple may delete the files.
   *
   * Shown for every torrent, not only temporary ones. A control that appears the moment a torrent
   * becomes deletable would be a control nobody ever finds, and the state it reports is worth
   * reading in both positions.
   */
  groups.push({
    id: 'keep',
    label: intl.formatMessage({ id: 'Storage', defaultMessage: 'Storage' }),
    items: [
      {
        kind: 'toggle',
        id: 'keep',
        label: intl.formatMessage({ id: 'Keep this download', defaultMessage: 'Keep this download' }),
        checked: t.ephemeral !== true,
        // keyed by infohash rather than handle, like the location controls, so it works on a torrent
        // this device is not running. Without one there is nothing to name in the message.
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
          // Rarest first is not a flag of its own: it is libtorrent's default picker, and what
          // `sequential_download` replaces. So choosing it means clearing that flag, and there is
          // no state in which both or neither is true.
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
          // it composes with the piece order rather than replacing it, exactly as in qBittorrent,
          // which is why it is a checkbox beside the pair rather than a third choice within it
          disabled: ghost ?? (complete ? intl.formatMessage({ id: 'Already downloaded', defaultMessage: 'Already downloaded' }) : undefined),
          apply: (on) => a.setFirstLast(on),
        },
      ],
    },
    /**
     * The two speed ceilings, as ACTIONS that open a small editor rather than as a control drawn
     * inline.
     *
     * That is qBittorrent's own shape, and it is also the only one this list can express: an option
     * item is a toggle, a radio or an action, and none of the three carries a number. Adding a
     * fourth kind would mean teaching both renderers about a text field, its validation and its
     * commit, for a control most people never touch. The trailing dots are this file's existing mark
     * for an item that opens something.
     *
     * The label carries the value, which is the one place this file's "show the ENGINE's state"
     * rule is deliberately relaxed. There is nothing to read back: the engine's limit getters are
     * sync calls into a context that only runs inside a tick, so asking would hang it. What is shown
     * is what was last asked for, kept in the library entry so it survives a reload, and the label
     * also names the session limit whenever that is the one really binding.
     */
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
        // the value lives in the hint rather than the label, so the label stays qBittorrent's
        hint: limitLabel(own, global, intl),
        disabled: ghost,
        run: () => a.limitRate(direction),
      })),
    },
    {
      id: 'peers',
      label: intl.formatMessage({ id: 'Finding peers', defaultMessage: 'Finding peers' }),
      items: [
        // Phrased in the negative, which is both qBittorrent's wording and libtorrent's own storage.
        // The control used to read "Use the DHT" and invert on the way in and out, which was a
        // needless place to get a switch backwards: the flag IS the disable, so this now says so.
        {
          kind: 'toggle',
          id: 'dht',
          label: intl.formatMessage({ id: 'Disable DHT for this torrent', defaultMessage: 'Disable DHT for this torrent' }),
          checked: has(t, TORRENT_FLAG.disableDht),
          disabled: ghost,
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.disableDht : 0, TORRENT_FLAG.disableDht),
        },
        {
          kind: 'toggle',
          id: 'pex',
          label: intl.formatMessage({ id: 'Disable PeX for this torrent', defaultMessage: 'Disable PeX for this torrent' }),
          checked: has(t, TORRENT_FLAG.disablePex),
          disabled: ghost,
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.disablePex : 0, TORRENT_FLAG.disablePex),
        },
        // with the VPN off only WebSocket trackers are in reach, and nothing can ask one of those before its time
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
          // libtorrent ignores it while anything is still missing, so offering it then would be a
          // switch that flips back on its own
          disabled: ghost ?? (complete ? undefined : intl.formatMessage({ id: 'Available once downloaded', defaultMessage: 'Available once downloaded' })),
          apply: (on) => a.setFlags(on ? TORRENT_FLAG.superSeeding : 0, TORRENT_FLAG.superSeeding),
        },
      ],
    },
  )

  // Only auto-managed torrents have a position at all; for everything else it is -1 and every move
  // would be a no-op the user could keep clicking.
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

  // last, so however many groups there are, none pushes another part down; a group holds torrents by info hash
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
 * What the confirmation of a removal says, `rows` being the torrents of it that are on this device. With none, nothing
 * is deleted here, and the library loses them on every device. Removing never deletes from the person's folder, nor the
 * files a torrent made in place reads, so only the bytes of the other rows are named as deleted, and with none of those
 * it says the files stay. Only the deleting words carry `rememberKey`: a "Don't ask again" ticked under any others must
 * never skip a later deletion.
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
