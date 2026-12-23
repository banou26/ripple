import type { Torrent, TorrentFile } from '../torrent/types'

import { css } from '@emotion/react'
import { connect } from '@fkn/lib'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { defineMessages, useIntl, type IntlShape } from 'react-intl'
import { Link, matchPath, useNavigate, useSearchParams } from 'react-router-dom'

import type { Reachability } from '../torrent/client'
import type { EngineTransport } from '../torrent/vpn-config'
import type { QuotaStatus } from '../torrent/use-quota'
import type { StorageUsage } from '../torrent/use-storage-usage'
import type { SyncState } from '../torrent/use-cloud-backup'

import { ChevronDown, ChevronRight, CircleDashed, CirclePlay, Clock, Download, Ellipsis, FilePlus, Folder, Github, Pause, Play, Plus, Search, Settings as Gear, Square, SquarePen, X } from 'lucide-react'

import { hexInfoHash, magnetInfoHash, readMagnets, sameInfoHash } from '../torrent/magnet'
import { ghostToTorrent, useTorrents } from '../torrent/use-torrents'
import { onSettingApplied, recordRateLimitsPatch, setSetting } from '../torrent/settings-sync'
import { findFiles, useFolder } from '../torrent/use-folder'
import { useQuota } from '../torrent/use-quota'
import { useAccount, type Account } from '../torrent/use-account'
import { LOW_STORAGE_BYTES, useStorageUsage } from '../torrent/use-storage-usage'
import { storageRelief } from '../torrent/storage-relief'
import { usePersistentStorage } from '../torrent/use-persistent-storage'
import { StorageWarning } from '../components/storage-warning'
import { useCloudBackup } from '../torrent/use-cloud-backup'
import { isSaveCancelled, saveTorrentAsZipToDisk, saveTorrentFileToDisk } from '../torrent/save-file'
import { copyKey, holdsChosen } from '../torrent/sync'
import { describeAddRequest, namedMagnet } from './add-request'
import { AddTorrentDialog } from '../components/add-torrent-dialog'
import {
  defaultChoices, dialogEnabled, planFor, selectAll,
} from '../torrent/add-options'
import type { AddChoices } from '../torrent/add-options'
import {
  currentLocation, intendedLocation, mirrorsToFolder, moveReadiness, pendingLabel, readGlobalDefault, SAVE_LOCATION_KEY,
} from '../torrent/save-location'
import type { InboundNow } from '../torrent/inbound'
import type { SaveLocation } from '../torrent/library'
import { SYNCED_FILE_CAP, copiedKey, savePathFor } from '../torrent/library'
import { RateLimitDialog } from '../components/rate-limit-dialog'
import { NO_LIMITS, formatLimit, isLimit, limitNote } from '../torrent/rate-limits'
import type { RateLimits } from '../torrent/rate-limits'
import {
  BORDER, BORDER_INTERACTIVE, BORDER_STRONG,
  CHART_PRIMARY, CHART_PRIMARY_FILL, CHART_SECONDARY,
  CONTROL_ACTIVE_BG, CONTROL_BG, CONTROL_HOVER_BG,
  ELEVATED_BG, EMPHASIS, FOCUS_RING, GROUP_BAND, GROUP_COUNT_BG, GROUP_TEXT, HOVER_WASH, OK,
  PAGE_BG, STATE_DOWN, STATE_UP, SUNKEN_BG, SURFACE_BG,
  TEXT, TEXT_MUTED, WARN,
} from '../theme'
import { watchHref } from '../torrent/watch'
import { forgetThumbnail } from '../torrent/thumbnail-store'
import { forgetSyncedThumbnails } from '../torrent/thumbnail-sync'
import { useThumbnail, useThumbnailGeneration } from '../torrent/use-thumbnails'
import { useFinishNotice } from './finish-notice'
import { movedNews, onFolderNews, useSavedToFolder, useStoredKeys } from './folder-work'
import { getHumanReadableByteString, getRoundedSpeed, writePercent } from '../utils/bytes'
import { isFramed } from '../utils/framed'
import { useConfirm } from '../components/confirm-dialog'
import { toastStyle } from '../components/toast'
import { AddFieldButtons, HeaderButtons, rowMenuGroups, usePlaced } from '../plugins/plugin-buttons'
import { registerSuggester } from '../plugins/host'
import { ShareLinkDialog } from '../components/share-link-dialog'
import { CreateTorrentDialog } from '../components/create-torrent-dialog'
import { useCreateTorrent, useCreatedSources } from '../torrent/use-create-torrent'
import { useTakeFromPlayer } from '../torrent/use-handover'
import { decodeMagnetParam } from './magnet-codec'
import { getRoutePath, getRouterRoutePath, Route } from './path'
import { NO_INBOUND, inboundLabel } from '../torrent/inbound'
import { formatDuration } from '../torrent/uptime'
import { hint } from '../components/hint'
import { SampleOffer } from '../components/sample-offer'
import { chosenFiles, contentFiles, finished, isIncomplete, leavesFilesOut, onlyChosenFile, stopped } from '../torrent/types'
import { TorrentDetailDock } from './torrent-detail'
import { VpnSwitch } from '../components/vpn-switch'
import { vpnOffAvailable } from '../torrent/vpn-setting'
import { noPeersLine } from '../torrent/no-peers'
import { unavailableLine } from '../torrent/unavailable'
import { AccountWidget } from '../components/account-widget'
import { ContextMenu } from '../components/menu'
import type { MenuPosition } from '../components/menu'
import { TorrentOptionsDialog } from '../components/torrent-options-dialog'
import type { OptionGroup } from '../torrent/torrent-options'
import { dropTarget } from './drop-target'
import { FileGlyph } from './file-glyph'
import { badgeRules, stateHues } from './badge-style'
import { STATE_LABEL, chosenBytes, retryLine, speed, withWhole } from './torrent-format'
import { TorrentTable } from './torrent-table'
import { useOrderedEntries } from './use-ordered-entries'
import { HISTORY, ROW_HISTORY, useRates } from './use-rates'
import {
  buildNewGroupTopOrder, canDropInto, computeDropPlace, decodeDrag, encodeDrag, moveEntryByStep,
  resolveDrop, ROW_DRAG_MIME, rowDragAttrs, unarrangedLists, type DragPayload, type DropIndicator, type DropPlace, type RowDragActions,
} from './list-drag'
import { ListToolbar } from '../components/list-toolbar'
import { BulkBar, RowCheck, pickedRowStyle, rowClicks } from '../components/bulk-actions'
import { GroupPoster } from '../components/group-icon'
import { GroupLinkDialog, GroupNameDialog, type GroupSaveResult } from '../components/group-dialogs'
import { pickable, toPause, toResume, toStart, useBulkSelection } from './bulk-selection'
import { addLinkedGroup, receivable, useExpandedGroups, useGroupLink } from './use-group-view'
import { MAX_LINK_TORRENTS, readGroupLink } from './group-link'
import type { LinkedGroup } from './group-link'
import { createGroup, deleteGroup, putInGroup, renameGroup, takeOutOfGroup, torrentsIn } from '../torrent/groups'
import type { TorrentGroup } from '../torrent/groups'
import { DEFAULT_ICON, type GroupIcon, clearGroupAppearance, saveGroupImage, setGroupIcon, useGroupAppearance } from '../torrent/group-appearance'
import { removeFromListOrder, saveListOrder, useListOrder, type ListOrder, type OrderKey } from '../torrent/list-order'
import { buildLibraryEntries, cardEntryGroups, rowKey, summarizeGroup, visibleEntryTorrents, type GroupEntry, type GroupSummary } from '../torrent/group-rows'
import {
  GROUP_LABEL, INCOMPLETE_HINT, LIST_GROUPS, NO_COLLAPSED, TEMPORARY_HINT,
  filterCounts, readCollapsed, readFilter, readSort, readView, reclaimable, toggleCollapsed,
} from '../torrent/list-view'
import type { CardGroup, CollapsedGroups, ListFilter, ListGroup, SortDir, SortKey, ViewMode } from '../torrent/list-view'
import type { ShareSubject } from '../torrent/torrent-file'
import { readMagnet, readTorrentFile } from '../torrent/torrent-file'
import { buildTorrentOptions, removalWords } from '../torrent/torrent-options'
import { knownPrivate, shareableMagnet } from '../torrent/torrent-export'
import { keepSyncedTorrentFile, saveSyncedTorrentFile } from '../torrent/torrent-file-sync'
import { useShareableMagnet, useShareableMagnets } from '../torrent/use-shareable-magnet'
import type { TorrentOptionActions, TorrentOptionContext } from '../torrent/torrent-options'
import type { ShareableMagnets } from '../torrent/use-shareable-magnet'

// a brand and a build, the same in every language
const WORDMARK = 'Ripple'
const GITHUB = 'GitHub'
const REPOSITORY = 'https://github.com/banou26/ripple'
const LOGO = new URL('../assets/logo.svg', import.meta.url).href

const PHONE_MAX = 700
const WORDMARK_MIN = 800
// the add field's floor wherever it is open: a phone's row that leaves it less folds it to its glyph until it is used
const FIELD_FLOOR = 240
const CREATE_WORDS_MIN = 960
const BUILD = `v${__APP_VERSION__} · ${__COMMIT_HASH__.slice(0, 7)}`
/**
 * U+2068 and U+2069 around a group's name, so a right-to-left name keeps the sentence in order and a U+202E in a name
 * someone sent turns only the name.
 */
const isolated = (name: string) => `\u2068${name}\u2069`

/**
 * Files are a .torrent, and `text/uri-list` is a link dragged from another page, as a magnet is. A text selection carries
 * neither. This decides only the highlight: a magnet dragged as bare text still drops.
 */
const droppable = (data: DataTransfer | null): boolean => {
  const types = data?.types
  if (!types) return false
  return [...types].some((t) => t === 'Files' || t === 'text/uri-list')
}

type AddOutcome = 'added' | 'declined' | 'already' | 'failed'

type PendingAdd = {
  /** A .torrent has none: one made from it can carry a private key, and the library is synced. */
  magnet?: string
  infoHash: string
  name: string
  external: boolean
  from: string | null
  bytes?: Uint8Array
  files?: { name: string, size: number, index: number }[]
  settle?: (outcome: AddOutcome) => void
}

type QueuedMagnet = Pick<PendingAdd, 'external' | 'from' | 'settle'> & { magnet: string }


const QuotaStat = ({ quota }: { quota: QuotaStatus }) => {
  const intl = useIntl()
  const label = <label>{intl.formatMessage({ id: 'FKN quota', defaultMessage: 'FKN quota' })}</label>
  if (quota.premium) {
    return (
      <div className="stat quota">
        {label}
        <strong className="ok">{intl.formatMessage({ id: 'Premium', defaultMessage: 'Premium' })}</strong>
      </div>
    )
  }
  if (quota.throttled) {
    return (
      <div className="stat quota throttled">
        {label}
        <strong>{intl.formatMessage({ id: 'Throttled · {speed}', defaultMessage: 'Throttled · {speed}' }, { speed: getRoundedSpeed(quota.bytesPerSecond) })}</strong>
        <a href="https://fkn.app/account" target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Get full speed', defaultMessage: 'Get full speed' })}</a>
      </div>
    )
  }
  return (
    <div className="stat quota">
      {label}
      <strong>{intl.formatMessage({ id: '{size} left', defaultMessage: '{size} left' }, { size: getHumanReadableByteString(quota.remainingBytes, true) })}</strong>
    </div>
  )
}

const StorageStat = ({ storage, low }: { storage: StorageUsage, low: boolean }) => {
  const intl = useIntl()
  return (
    <div className={'stat storage' + (low ? ' low' : '')}>
      <label>{intl.formatMessage({ id: 'Storage', defaultMessage: 'Storage' })}</label>
      <strong>
        {intl.formatMessage({ id: '{done} / {total}', defaultMessage: '{done} / {total}' }, { done: getHumanReadableByteString(storage.usedBytes, true), total: getHumanReadableByteString(storage.limitBytes, true) })}
      </strong>
    </div>
  )
}

const SYNC_DETAIL = defineMessages({
  'signed-out': { id: 'Connect an account to sync your library.', defaultMessage: 'Connect an account to sync your library.' },
  'no-storage-grant': { id: 'Storage did not answer. Retrying.', defaultMessage: 'Storage did not answer. Retrying.' },
  'broker-timeout': { id: 'FKN did not respond. Retrying.', defaultMessage: 'FKN did not respond. Retrying.' },
  'account-unknown': { id: 'Waiting for your account.', defaultMessage: 'Waiting for your account.' },
  locked: { id: 'Your storage is locked. Unlock it to sync.', defaultMessage: 'Your storage is locked. Unlock it to sync.' },
  'read-failed': { id: 'Could not read your saved library. Retrying.', defaultMessage: 'Could not read your saved library. Retrying.' },
  'read-timeout': { id: 'FKN did not respond. Retrying.', defaultMessage: 'FKN did not respond. Retrying.' },
  'switch-unverified': { id: 'Waiting for this account\'s library.', defaultMessage: 'Waiting for this account\'s library.' },
  'write-failed': { id: 'Could not save your library. Retrying on the next change.', defaultMessage: 'Could not save your library. Retrying on the next change.' },
})

const SyncStat = ({ state }: { state: SyncState }) => {
  const intl = useIntl()
  const { status, reason } = state
  // every state but signed out is shown: a library that is quietly not backed up looks exactly like one that is
  if (status === 'off') return null
  const label = status === 'syncing' ? intl.formatMessage({ id: 'Syncing…', defaultMessage: 'Syncing…' })
    : status === 'error' ? intl.formatMessage({ id: 'Sync failed', defaultMessage: 'Sync failed' })
    : intl.formatMessage({ id: 'Synced', defaultMessage: 'Synced' })
  return (
    <div className={'stat sync' + (status === 'error' ? ' error' : '')} {...hint(reason ? intl.formatMessage(SYNC_DETAIL[reason]) : undefined)}>
      <label>{intl.formatMessage({ id: 'Library', defaultMessage: 'Library' })}</label>
      <strong className={status === 'synced' ? 'ok' : undefined}>{label}</strong>
    </div>
  )
}

/** Exported for its own test: a stat that throws takes the whole route with it. */
export const ConnectionStat = ({ reachable, inboundNow = NO_INBOUND, account }: {
  reachable: Reachability | null
  /** Peers dialled in RIGHT NOW. None by default, so an older engine renders the port and no count. */
  inboundNow?: InboundNow
  /** `useAccount()`'s answer: the offer to sign in waits for it to say no account is connected. */
  account?: Pick<Account, 'ready' | 'info'>
}) => {
  const intl = useIntl()
  if (!reachable) return null
  const { port, inbound, listenFailed } = reachable
  // An engine older than 0.3.13 sends neither, and during a rollout a new page can be served by an old engine, from the
  // service worker's cache or another tab. `portOpen` is then true, since a missing field is no evidence of a closed port.
  const listeners = reachable.listeners ?? []
  const portOpen = reachable.portOpen ?? true
  const failed = listenFailed.length > 0
  const detail = inboundLabel(inboundNow)
  // the relays refuse a TCP listener without an account, while the UDP socket keeps the port and `portOpen` true
  const needsAccount = !!account?.ready && !account.info && listeners.some((l) => l.authRequired)
  // the port is fixed for the session and its sockets are not: after a dropped tunnel `portOpen` is false until they heal
  const healing = !!port && !portOpen && listeners.some((l) => l.healing)
  // its colon ahead of its digits in a right to left line too, as a message's `:{port}` gets from src/i18n
  const colonPort = `:${port}`
  const portText = <span dir="ltr">{colonPort}</span>
  // The live count, not `reachable.inbound`, which totals every connection accepted this session and goes in the tooltip.
  // Split by transport, since uTP and TCP fail independently.
  const label =
    failed ? intl.formatMessage({ id: 'Failed', defaultMessage: 'Failed' })
    : !port ? intl.formatMessage({ id: 'Unreachable', defaultMessage: 'Unreachable' })
    : healing ? intl.formatMessage({ id: ':{port} · reconnecting', defaultMessage: ':{port} · reconnecting' }, { port })
    : !portOpen ? intl.formatMessage({ id: ':{port} · closed', defaultMessage: ':{port} · closed' }, { port })
    : !detail ? portText
    : <>{portText}{` · ${detail}`}</>
  const withTotal = (sentence: string) => inbound > 0
    ? intl.formatMessage({ id: '{sentence} {count} accepted this session.', defaultMessage: '{sentence} {count} accepted this session.' }, { sentence, count: inbound })
    : sentence
  const title =
    needsAccount ? intl.formatMessage({ id: 'Connect an FKN account so peers can connect to you while seeding.', defaultMessage: 'Connect an FKN account so peers can connect to you while seeding.' })
    : failed ? listenFailed.join('\n')
    : healing ? intl.formatMessage({ id: 'Connection dropped. Reconnecting.', defaultMessage: 'Connection dropped. Reconnecting.' })
    : port && !portOpen ? intl.formatMessage({ id: 'Port {port} is closed. Reload to get a new one.', defaultMessage: 'Port {port} is closed. Reload to get a new one.' }, { port })
    : !port ? undefined
    : withTotal(inboundNow.total > 0
      ? intl.formatMessage({ id: '{count, plural, one {{count} peer connected in on port {port}: {detail}.} other {{count} peers connected in on port {port}: {detail}.}}', defaultMessage: '{count, plural, one {{count} peer connected in on port {port}: {detail}.} other {{count} peers connected in on port {port}: {detail}.}}' }, { count: inboundNow.total, port, detail })
      : intl.formatMessage({ id: 'Nobody connected in on port {port}.', defaultMessage: 'Nobody connected in on port {port}.' }, { port }))
  return (
    <div className={'stat inbound' + (failed || (!!port && !portOpen) ? ' error' : '')} {...hint(title)}>
      <label>{intl.formatMessage({ id: 'Inbound', defaultMessage: 'Inbound' })}</label>
      {/* the port stays once peers arrive: it is what a person checks against a router or a firewall */}
      {/* in the value's line box, so the cell keeps the height of its neighbours and its label stays level with theirs */}
      {needsAccount
        ? <strong><button type="button" {...hint(title)} onClick={() => { connect().catch(() => {}) }}>{intl.formatMessage({ id: 'Sign in to FKN', defaultMessage: 'Sign in to FKN' })}</button></strong>
        : <strong className={inbound > 0 && portOpen ? 'ok' : undefined}>{label}</strong>}
    </div>
  )
}

export const DhtStat = ({ nodes }: { nodes: number }) => {
  const intl = useIntl()
  return (
    <div className="stat dht">
      <label>{intl.formatMessage({ id: 'DHT nodes', defaultMessage: 'DHT nodes' })}</label>
      <strong>{nodes}</strong>
    </div>
  )
}

export const SpeedStat = ({ dir, big, bps, room, label }: { dir: 'down' | 'up', big?: boolean, bps: number, room: string, label: string }) => (
  <div className={'stat' + (big ? ' big' : '') + ` rate ${dir}` + (bps > 0 ? ' live' : '')}>
    <label>{label}</label>
    <strong data-room={room}>{speed(bps)}</strong>
  </div>
)

// Exported for tests that measure a row: every rule is scoped to this element, so a row outside it has no styles.
//
// [data-room]: the texts a live figure can show, one per line, so it keeps the room of the widest in any font. A fixed width
// does not: 5.4em holds 999.9 MB/s in Noto Sans Bold (5.35em), not in DejaVu Sans Bold (6.23em). Its ::after needs
// min-width, since overflow makes it a scroll container, whose automatic minimum in a grid is 0.
// .logo img filter: the file's own blues are 1.8:1 on the bar.
// .file-button input: sized to nothing, since display: none would take the file picker out of the tab order.
// .fades: drawn over the line, since a mask also cut away the quota offer the VPN switch raises under it.
// .line padding: or the scroll cuts the VPN switch's overhanging target and the focus rings.
// .vpn strong::after: no room kept for its widest word, which would be a gap before the next readout, 73px in English.
// .inbound button line-height: normal makes room for a fallback font, 0.7px taller (Devanagari, WebKit on macOS 15).
// svg.graph: a class, never a bare svg, which has the specificity of the VPN readout's own glyph rule: the later one inserted
// wins, and Emotion inserts in the order pages are visited.
// main margin-top: a scroller's padding scrolls away with its content.
// main min-height: a card, or the column names and two rows, when the details take the rest of a short window.
// .bar .fill: no width transition. The width moves on every engine tick, so one never ends (23 against 9 ms/s of main thread).
// footer .on:hover: the outline, since CONTROL_HOVER_BG is darker than CONTROL_ACTIVE_BG and would dim an active toggle.
// .bulk-bar: sticky for a phone, where the page scrolls and the list ends below the window.
// Phone, iframe: fkn.app's pill cannot narrow, since its words wrap, so it is scaled down under 360px.
// Phone, data-folded: the controls the open field covers stay in the row, hidden, so its measured room holds, and in the tab
// order. A field typed in the other direction than the page's has the glyph at its end.
// Phone, main: room for a row, unless the details are open (a later sibling, maybe after the bulk bar): they would open
// below the fold.
export const style = css`
  height: calc(100dvh - var(--fkn-inset-top, 0px));
  display: flex;
  flex-direction: column;
  background: ${PAGE_BG};
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;

  ${stateHues}

  a {
    text-decoration: none;
  }

  [data-room] {
    display: inline-grid;

    &::after {
      content: attr(data-room);
      height: 0;
      overflow: hidden;
      visibility: hidden;
      white-space: pre;
      min-width: max-content;
    }
  }

  button {
    font-family: inherit;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, transform 120ms ease, box-shadow 120ms ease;

    &:active {
      transform: scale(0.98);
    }
  }

  header {
    flex: none;
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 18px;
    padding-top: max(12px, var(--fkn-cover-height, 0px));
    background: ${SURFACE_BG};
    border-bottom: 1px solid ${BORDER};

    .logo {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      text-decoration: none;
      transition: opacity 120ms ease;

      .wordmark {
        display: none;
        font-size: 1.2rem;
        font-weight: 900;
        letter-spacing: 0.06em;
        color: ${TEXT};
        white-space: nowrap;
      }

      img {
        height: 30px;
        width: auto;
        flex: none;
        filter: invert(1) hue-rotate(180deg);
      }

      &:hover { opacity: 0.75; }

      &:focus-visible {
        outline: none;
        border-radius: 4px;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }
    }

    @media (width >= ${WORDMARK_MIN}px) {
      .logo {
        img {
          height: 26px;
        }

        .wordmark {
          display: inline;
        }
      }
    }

    form {
      flex: 1;
      display: flex;
      min-width: ${FIELD_FLOOR}px;
    }

    .field {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 2px;
      padding-block: 3px;
      padding-inline: 18px 5px;
      border-radius: 999px;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER_INTERACTIVE};
      transition: border-color 120ms ease, box-shadow 120ms ease, background 120ms ease;

      &:focus-within {
        border-color: ${FOCUS_RING};
        box-shadow: 0 0 0 3px ${FOCUS_RING};
      }

      &[data-drop] {
        border-color: ${EMPHASIS};
        border-style: dashed;
        background: ${HOVER_WASH};
        box-shadow: 0 0 0 3px ${EMPHASIS};
      }

      .glyph {
        display: none;
      }

      input:not([type='file']) {
        flex: 1;
        min-width: 0;
        background: none;
        border: none;
        outline: none;
        padding: 9px 0;
        color: ${TEXT};
        font-family: inherit;
        font-size: 0.9rem;
        text-overflow: ellipsis;

        &::placeholder { color: ${TEXT_MUTED}; }
      }

      .sep {
        flex: none;
        width: 1px;
        height: 20px;
        margin: 0 5px;
        background: ${BORDER_STRONG};
      }
    }

    .icon {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: none;
      color: ${TEXT_MUTED};
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;

      svg { width: 17px; height: 17px; }

      &:hover:not(:disabled):not([aria-disabled='true']) {
        background: ${HOVER_WASH};
        color: ${TEXT};
      }

      &:focus-visible {
        outline: none;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }

      &:disabled,
      &[aria-disabled='true'] {
        opacity: 0.35;
        cursor: default;
      }

      &.go:not(:disabled) { color: ${TEXT}; }

      &.file-button {
        position: relative;
        overflow: hidden;

        input[type='file'] {
          position: absolute;
          inset-block-start: 0;
          inset-inline-start: 0;
          width: 1px;
          height: 1px;
          opacity: 0;
          pointer-events: none;
        }
      }
    }

    .tool {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 38px;
      height: 38px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};

      svg { width: 17px; height: 17px; }

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }

      &:focus-visible {
        outline: none;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }
    }

    .tool.create span {
      display: none;
    }

    &[data-plugins-wrapped] {
      padding-bottom: calc(12px + 38px + 12px);

      > .plugins {
        position: absolute;
        bottom: 12px;
        inset-inline-end: 18px;
      }
    }

    @media (width >= ${CREATE_WORDS_MIN}px) {
      .tool.create {
        width: auto;
        gap: 7px;
        padding: 0 14px;
        font: inherit;
        font-size: 0.85rem;
        font-weight: 700;

        span { display: inline; }
      }
    }
  }

  .surface {
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER};
  }

  .storage-warning {
    flex: none;
    margin: 14px 16px 0;
    padding: 14px 18px;
    border-radius: 8px;
    border: 1px solid ${WARN};
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-wrap: anywhere;

    strong { color: ${WARN}; font-size: 0.95rem; }
    span { color: ${TEXT_MUTED}; font-size: 0.85rem; line-height: 1.6; }

    button {
      align-self: flex-start;
      margin-top: 6px;
      border-radius: 6px;
      padding: 6px 16px;
      font-size: 0.8rem;
      font-weight: 700;
      text-align: start;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }
    }

    .source {
      display: flex;
      gap: 8px;

      button:last-child { flex: none; }
    }

    &.offline {
      border-color: ${BORDER_STRONG};

      strong { color: ${TEXT}; }
    }
  }

  .stats {
    flex: none;
    display: flex;
    align-items: stretch;
    gap: 24px;
    margin: 14px 16px 0;
    padding: 14px 18px;
    border-radius: 8px;

    .readouts {
      flex: 0 1 auto;
      min-width: 0;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 14px 26px;
    }

    .fades {
      position: relative;
      min-width: 0;
      margin: -4px -8px;

      &::before, &::after {
        content: '';
        position: absolute;
        top: 0;
        bottom: 0;
        width: 28px;
        pointer-events: none;
        visibility: hidden;
      }

      &::before { inset-inline-start: 0; background: linear-gradient(to var(--inline-end, right), ${SURFACE_BG}, transparent); }
      &::after { inset-inline-end: 0; background: linear-gradient(to var(--inline-start, left), ${SURFACE_BG}, transparent); }
      &[data-more-start]::before, &[data-more-end]::after { visibility: visible; }
    }

    .line {
      display: flex;
      align-items: center;
      gap: 26px;
      padding: 4px 8px;
      overflow-x: auto;
      scrollbar-width: none;

      &::-webkit-scrollbar { display: none; }

      > * { flex: none; }
    }

    .vpn strong::after {
      content: none;
    }

    .stat {
      display: flex;
      flex-direction: column;
      gap: 2px;

      label {
        font-size: 0.65rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: ${TEXT_MUTED};
      }

      strong {
        font-size: 1.05rem;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      &.storage.low strong {
        color: ${WARN};
      }

      &.big strong {
        font-size: 1.7rem;
        line-height: 1.1;
        color: ${TEXT};
      }

      &.down.live strong { color: ${STATE_DOWN}; }
      &.up.live strong { color: ${STATE_UP}; }

      &.quota strong.ok {
        color: ${OK};
      }

      &.quota.throttled strong {
        color: ${WARN};
      }

      &.quota a, &.inbound button {
        font-size: 0.62rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: ${TEXT_MUTED};
        text-decoration: underline;
      }

      &.quota a:hover, &.inbound button:hover {
        color: ${TEXT};
      }

      &.inbound button {
        padding: 0;
        border: none;
        background: none;
        font-family: inherit;
        line-height: 1.2;
        cursor: pointer;

        &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 2px; }
      }

      &.sync strong.ok {
        color: ${OK};
      }

      &.sync.error strong {
        color: ${WARN};
      }
    }

    svg.graph {
      flex: 1;
      min-width: 120px;
      height: 52px;
      align-self: center;

      polyline {
        fill: none;
        stroke: ${CHART_PRIMARY};
        stroke-width: 1.2;
        vector-effect: non-scaling-stroke;
      }
    }
  }

  main {
    flex: 1;
    overflow-x: hidden;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 14px;
    padding: 0 16px 14px;
    min-height: 8rem;

    &:has(> .torrent-table) {
      scroll-padding-top: 38px;
    }
  }

  .group-head {
    flex: none;
    margin: 4px 0 0;
    padding: 0;
    border-radius: 6px;
    background: ${GROUP_BAND};
    color: ${GROUP_TEXT};
    font-size: 1.05rem;
    font-weight: 600;
    letter-spacing: 0.01em;

    button {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 10px;
      border: none;
      border-radius: inherit;
      background: none;
      color: inherit;
      font: inherit;
      letter-spacing: inherit;
      text-align: start;
      cursor: pointer;
      transition: background 120ms ease;

      &:hover { background: ${HOVER_WASH}; }

      &:focus-visible { outline: none; box-shadow: inset 0 0 0 2px ${FOCUS_RING}; }

      &[aria-expanded='false'] .chev { transform: rotate(-90deg); }

      &[aria-expanded='false']:dir(rtl) .chev { transform: rotate(90deg); }
    }

    .chev {
      flex: none;
      color: ${TEXT_MUTED};
      transition: transform 120ms ease;
    }

    .count {
      flex: none;
      padding: 1px 9px;
      border-radius: 999px;
      background: ${GROUP_COUNT_BG};
      font-size: 0.75rem;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
  }

  .torrent[data-dragging='true'], .group-row[data-dragging='true'] { opacity: 0.55; }
  .torrent[tabindex]:focus-visible, .group-row[tabindex]:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: -2px; }
  .torrent[data-drop='before'], .group-row[data-drop='before'] { box-shadow: 0 -2px 0 0 ${FOCUS_RING}; }
  .torrent[data-drop='after'], .group-row[data-drop='after'] { box-shadow: 0 2px 0 0 ${FOCUS_RING}; }
  .torrent[data-drop='into'], .group-row[data-drop='into'] { border-color: ${FOCUS_RING}; box-shadow: 0 0 0 2px ${FOCUS_RING}; }

  .torrent.group-row {
    cursor: pointer;

    .poster.group-poster {
      background: none;
      border: none;
      border-radius: 0;
    }

    &:not([data-expanded='true']):not([data-drop='after']):not([data-drop='into'])::after {
      content: '';
      position: absolute;
      inset-inline: 10px;
      bottom: -5px;
      height: 4px;
      border-end-start-radius: 6px;
      border-end-end-radius: 6px;
      background: ${SURFACE_BG};
      border: 1px solid ${BORDER_STRONG};
      border-top: none;
      pointer-events: none;
    }

    .title {
      align-items: center;
      gap: 8px;
    }

    .expand-btn {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      padding: 0;
      border: 1px solid ${BORDER};
      border-radius: 5px;
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};
      cursor: pointer;
      align-self: center;

      &:hover { color: ${TEXT}; background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
      &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 1px; }

      svg { flex: none; transition: transform 120ms ease; }
    }

    &:not([data-expanded='true']):dir(rtl) .expand-btn svg {
      transform: rotate(180deg);
    }

    &[data-expanded='true'] .expand-btn svg {
      transform: rotate(90deg);
    }

    .group-count {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      background: ${GROUP_COUNT_BG};
      color: ${GROUP_TEXT};
      font-size: 0.75rem;
      font-weight: 700;
      line-height: 1.2;
      font-variant-numeric: tabular-nums;

      svg { flex: none; }
    }
  }

  .group-children {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-inline-start: 20px;
    padding-inline-start: 12px;
    border-inline-start: 2px solid ${BORDER_STRONG};
  }

  .group-empty {
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px dashed ${BORDER};
    color: ${TEXT_MUTED};
    font-size: 0.82rem;
  }

  .torrent, .sample {
    &.selected {
      border-color: ${BORDER_INTERACTIVE};
      background: ${CONTROL_BG};
    }

    &.picked { ${pickedRowStyle} }

    cursor: default;

    flex: none;
    position: relative;
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    align-items: stretch;
    gap: 12px;
    transition: border-color 120ms ease, background 120ms ease;

    &::before {
      content: '';
      position: absolute;
      inset-inline-start: -1px;
      top: 12px;
      bottom: 12px;
      width: 4px;
      border-start-end-radius: 4px;
      border-end-end-radius: 4px;
      background: var(--edge, transparent);
    }

    &.picked::before { content: none; }

    &:hover {
      border-color: ${BORDER_STRONG};
    }

    .content {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 8px;
    }

    .main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-height: 62px;
    }

    .poster {
      flex: none;
      align-self: stretch;
      box-sizing: border-box;
      width: 150px;
      min-height: 84px;
      max-height: 148px;
      border-radius: 8px;
      object-fit: cover;
      background: ${SUNKEN_BG};
      border: 1px solid ${BORDER};
    }

    > .row-check {
      position: absolute;
      top: 7px;
      inset-inline-start: 9px;
      z-index: 1;
    }

    .poster.placeholder {
      display: grid;
      place-items: center;
      align-content: center;
      gap: 4px;
      border-color: ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};

      svg { width: 20px; height: 20px; }
      .ext { font-size: 11px; font-weight: 600; line-height: 1; letter-spacing: 0.04em; }
    }

    .body {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 6px;
    }

    .title {
      display: flex;
      align-items: baseline;
      gap: 10px;

      strong {
        flex: 1;
        font-size: 0.95rem;
        font-weight: 600;
        overflow-wrap: anywhere;
      }

      .pct {
        flex: none;
        font-size: 0.85rem;
        font-variant-numeric: tabular-nums;
        color: ${TEXT_MUTED};
      }
    }

    .side .pct {
      color: var(--hue, ${TEXT});
      font-weight: 600;
    }

    ${badgeRules}

    .retry {
      color: ${TEXT};
      overflow-wrap: anywhere;
    }

    .unavailable {
      color: ${WARN};
      overflow-wrap: anywhere;
    }

    .bar {
      height: 4px;
      border-radius: 2px;
      background: var(--tint, ${SUNKEN_BG});
      overflow: hidden;

      .fill {
        height: 100%;
        border-radius: 2px;
        background: var(--hue, ${EMPHASIS});
      }
    }

    .meta {
      flex: 1;
      display: flex;
      flex-wrap: wrap;
      gap: 3px 14px;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      font-variant-numeric: tabular-nums;

      .rate.down.live { color: ${STATE_DOWN}; }
      .rate.up.live { color: ${STATE_UP}; }

      .temp {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 0 6px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT_MUTED};
        font: inherit;
        font-size: inherit;
        cursor: pointer;

        svg { width: 11px; height: 11px; }

        &:hover { color: ${TEXT}; border-color: ${BORDER_STRONG}; }
      }

      .limit {
        padding: 0 6px;
        border-radius: 4px;
        color: ${TEXT_MUTED};
        background: ${CONTROL_BG};
        border: 1px solid ${BORDER};
      }
    }

    .spark {
      flex: none;
      width: 84px;
      height: 26px;
      align-self: center;

      .down-fill { fill: ${CHART_PRIMARY_FILL}; }

      .down-line {
        fill: none;
        stroke: ${CHART_PRIMARY};
        stroke-width: 1.2;
        vector-effect: non-scaling-stroke;
      }

      .up-line {
        fill: none;
        stroke: ${CHART_SECONDARY};
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
      }
    }

    .side {
      flex: none;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .actions {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 6px;

      a, button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        padding: 0;
      }

      svg {
        display: block;
      }

      .saving {
        font-size: 0.68rem;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }

      a, button {
        border-radius: 4px;
        font-size: 0.8rem;
        font-weight: 700;
      }

      .primary,
      button {
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT};

        &:hover {
          background: ${CONTROL_HOVER_BG};
          border-color: ${BORDER_STRONG};
        }

        &:disabled {
          opacity: 0.6;
          cursor: default;
        }
      }
    }
  }

  .sample .actions button {
    width: auto;
    padding: 0 12px;
  }

  .link {
    border: none;
    background: none;
    padding: 0;
    margin-inline-start: 8px;
    font: inherit;
    font-size: inherit;
    color: ${TEXT};
    text-decoration: underline;
    cursor: pointer;
  }

  .bulk-bar {
    position: sticky;
    bottom: 8px;
    z-index: 2;
    margin: 0 16px 8px;
  }

  .hidden-note {
    flex: none;
    margin-top: 4px;
    padding: 8px 2px;
    color: ${TEXT_MUTED};
    font-size: 0.8rem;
  }

  .empty {
    position: relative;
    margin: auto;
    text-align: center;
    color: ${TEXT_MUTED};
    font-size: 0.95rem;
    line-height: 1.7;
    padding: 24px;

    h1 {
      margin: 0 0 12px;
      font-size: clamp(1.7rem, 4.5vw, 2.6rem);
      font-weight: 900;
      letter-spacing: -0.01em;
      line-height: 1.15;
      color: ${TEXT};

      em {
        font-style: normal;
      }
    }

    .hints {
      display: flex;
      justify-content: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 22px;

      span {
        padding: 6px 14px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${SURFACE_BG};
        font-size: 0.78rem;
        color: ${TEXT_MUTED};
      }
    }
  }

  .drop {
    position: fixed;
    inset: 12px;
    z-index: 20;
    display: grid;
    place-items: center;
    border: 2px dashed ${EMPHASIS};
    border-radius: 8px;
    pointer-events: none;
    opacity: 0;
    transition: opacity 150ms ease;

    span {
      padding: 10px 22px;
      border-radius: 8px;
      background: ${ELEVATED_BG};
      border: 1px solid ${BORDER_STRONG};
      color: ${TEXT};
      font-size: 1rem;
      font-weight: 800;
      letter-spacing: 0.02em;
    }
  }

  &[data-drag] .drop {
    opacity: 1;
  }

  footer {
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 18px;
    padding: 8px 16px;
    background: ${SURFACE_BG};
    border-top: 1px solid ${BORDER};
    font-size: 0.78rem;
    color: ${TEXT_MUTED};

    a {
      color: ${TEXT_MUTED};
      transition: color 120ms ease;

      &:hover {
        color: ${TEXT};
      }
    }

    .source {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .github {
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      margin-inline-start: -4px;
      border-radius: 4px;

      &:focus-visible { outline: 2px solid ${FOCUS_RING}; }
    }

    .build {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
      opacity: 0.85;
    }

    .controls {
      margin-inline-start: auto;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 18px;
    }

    .folder {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 7px;

      button {
        font-size: 0.75rem;
        padding: 4px 12px;
        border-radius: 4px;
        border: 1px solid ${BORDER};
        background: ${CONTROL_BG};
        color: ${TEXT_MUTED};

        &:hover {
          background: ${CONTROL_HOVER_BG};
          color: ${TEXT};
          border-color: ${BORDER_STRONG};
        }

        &.on {
          background: ${CONTROL_ACTIVE_BG};
          color: ${TEXT};
          border-color: ${BORDER_INTERACTIVE};
        }

        &.on:hover {
          border-color: ${TEXT};
        }
      }
    }
  }

  @media (max-width: ${PHONE_MAX}px) {
    header {
      --gap: 8px;
      gap: var(--gap);
      padding: 8px;
      padding-top: max(8px, var(--fkn-cover-height, 0px));

      .logo img {
        height: 24px;
      }

      form {
        min-width: 100px;
      }

      .field {
        padding-block: 3px;

        input:not([type='file']) {
          box-sizing: border-box;
          height: 30px;
          padding-block: 0;
        }
      }

      .icon, .tool {
        width: 30px;
        height: 30px;
      }

      @media (width < 375px) {
        --gap: 4px;
      }

      &[data-plugins-wrapped] {
        padding-bottom: calc(8px + 30px + 4px);

        > .plugins {
          bottom: 8px;
          inset-inline-end: 8px;
        }
      }

      @media (width < 360px) {
        iframe, .account-pending {
          transform: scale(0.78);
          margin: 0 -15px;
        }
      }

      &[data-folded] {
        .field {
          flex: none;
          position: relative;
          padding-inline: 2px;

          .glyph {
            display: block;
            position: absolute;
            inset-inline-start: 9px;
            top: calc(50% - 8px);
            width: 16px;
            height: 16px;
            color: ${TEXT_MUTED};
            pointer-events: none;
          }

          input:not([type='file']) {
            flex: 0 0 30px;
            width: 30px;
            padding-inline: 30px 0;

            &::placeholder { color: transparent; }
          }

          &:dir(rtl) input:not([type='file']):dir(ltr), &:dir(ltr) input:not([type='file']):dir(rtl) {
            padding-inline: 0 30px;
          }

          .sep {
            margin: 0 1px;
          }
        }

        &:not([data-searching]) .field {
          .clear, .sep, .plugin, .plugin-more { display: none; }

          &[data-held] {
            .glyph { color: ${TEXT}; }

            &::after {
              content: '';
              position: absolute;
              top: 5px;
              inset-inline-start: 22px;
              width: 8px;
              height: 8px;
              border-radius: 50%;
              background: ${EMPHASIS};
              box-shadow: 0 0 0 2px ${SUNKEN_BG};
              pointer-events: none;
            }
          }
        }

        &[data-searching] {
          .field {
            position: absolute;
            top: max(8px, var(--fkn-cover-height, 0px));
            bottom: 8px;
            inset-inline: calc(8px + 24px + var(--gap)) 8px;

            input:not([type='file']) {
              flex: 1 1 auto;

              &::placeholder { color: ${TEXT_MUTED}; }
            }
          }

          > :not(.logo, form) {
            opacity: 0;
            pointer-events: none;
          }

          &[data-plugins-wrapped] > .plugins {
            top: auto;
            inset-inline-start: auto;
            opacity: 1;
            pointer-events: auto;
          }
        }
      }
    }

    main:not(:has(~ section)) {
      min-height: 24rem;
    }

    .stats {
      margin: 10px 16px 0;
      padding: 10px 12px;

      .readouts {
        gap: 6px 16px;
      }

      .line {
        gap: 16px;
      }

      .stat label, .stat .name {
        font-size: 0.6rem;
      }

      .stat strong {
        font-size: 0.85rem;
      }

      .stat.big strong {
        font-size: 1.15rem;
      }

      .graph, .inbound, .dht {
        display: none;
      }
    }

    footer {
      column-gap: 10px;

      .folder > span {
        flex: 1 1 0;
        min-width: 2em;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .folder button {
        flex: none;
        > span { display: none; }
        &::before { content: attr(data-arrow); }
      }
    }

    .torrent .main, .sample .main {
      flex-wrap: wrap;
    }

    .torrent .spark {
      display: none;
    }

    .torrent .side, .sample .side {
      flex-basis: 100%;
      flex-wrap: wrap;
      justify-content: flex-start;
    }

    .torrent .actions, .sample .actions {
      justify-content: flex-start;
    }

    .sample .actions {
      flex: 1;
    }

    .torrent .poster, .sample .poster {
      width: 96px;
      min-height: 64px;
    }

    .torrent.group-row .poster.group-poster {
      padding-top: 6px;

      .folder-tab {
        height: 7px;
      }
    }

    .group-children {
      margin-inline-start: 10px;
      padding-inline-start: 8px;
    }
  }
`

const SpeedGraph = ({ history }: { history: number[] }) => {
  const w = 100
  const h = 30
  const max = Math.max(...history, 1)
  const offset = HISTORY - history.length
  const points = history
    .map((v, i) => `${(((offset + i) / (HISTORY - 1)) * w).toFixed(2)},${(h - 1 - (v / max) * (h - 4)).toFixed(2)}`)
    .join(' ')
  if (!points) return null
  return (
    <svg className="graph" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polygon fill={CHART_PRIMARY_FILL} points={`${((offset / (HISTORY - 1)) * w).toFixed(2)},${h} ${points} ${w},${h}`}/>
      <polyline points={points}/>
    </svg>
  )
}

// Both directions, unlike the page's graph: a finished torrent's downloads are a flat line while it seeds. No gradient, mask
// or filter in here: each needs an id, and one repeated in every row resolves to the first.
const RowGraph = ({ down, up }: { down: number[], up: number[] }) => {
  const w = 100
  const h = 26
  // one peak for both series: each on its own would draw 20 kB/s as high as 20 MB/s
  const max = Math.max(...down, ...up, 1)
  const at = (values: number[]) => {
    const offset = ROW_HISTORY - values.length
    return values
      .map((v, i) => `${(((offset + i) / (ROW_HISTORY - 1)) * w).toFixed(2)},${(h - 1 - (v / max) * (h - 3)).toFixed(2)}`)
      .join(' ')
  }
  if (!down.length) return null
  const downPoints = at(down)
  const offset = ROW_HISTORY - down.length
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polygon
        className="down-fill"
        points={`${((offset / (ROW_HISTORY - 1)) * w).toFixed(2)},${h} ${downPoints} ${w},${h}`}
      />
      <polyline className="down-line" points={downPoints}/>
      {up.some((v) => v > 0) && <polyline className="up-line" points={at(up)}/>}
    </svg>
  )
}

// a fileIndex of -1 is the save of the whole torrent as a zip
const savingKey = (id: string, fileIndex: number) => `${id}:${fileIndex}`
const rowSavingKey = (t: Torrent) => savingKey(t.id, onlyChosenFile(t)?.index ?? -1)

type RowProps = {
  t: Torrent
  saving?: number
  onToggle: (t: Torrent) => void
  onSave: (t: Torrent, fileIndex: number) => void
  onSaveZip: (t: Torrent) => void
  onStart: (t: Torrent) => void
  /** Without a point, the options dialog opens rather than the menu. */
  onOptions: (t: Torrent, at: MenuPosition | null, parentGroupId?: string) => void
  selected: boolean
  onSelect: (t: Torrent) => void
  /** Ticked for a bulk action, apart from `selected`. */
  checked: boolean
  /** With `shift`, the run from the box clicked before. Ignores a row that cannot be ticked. */
  onPick: (t: Torrent, shift: boolean) => void
  /** Hides the save button. */
  savedToUserStorage: boolean
  /** Newest last. */
  rates?: { down: number[], up: number[] }
  transport?: EngineTransport | null
  dragKey?: string
  parentGroupId?: string
  dropPlace?: DropPlace
  isDragging?: boolean
  dragActions?: RowDragActions
}

/** A break chance after each dot, underscore and dash, so a release name wraps between its parts. */
const Name = ({ name }: { name: string }) => (
  <strong dir="auto">{name.split(/(?<=[._-])/u).flatMap((part, i) => (i ? [<wbr key={i}/>, part] : [part]))}</strong>
)

const Poster = ({ url, t }: { url: string | null, t: Torrent }) =>
  url
    // decorative: the name is right beside it
    ? <img className="poster" src={url} alt="" />
    : <div className="poster placeholder"><FileGlyph name={t.name} files={t.files}/></div>

/** No handlers and no controls: this row's id gives no engine handle, so any command from it would name no torrent. */
const StartingRow = ({ t, poster }: { t: Torrent, poster: string | null }) => {
  const intl = useIntl()
  return (
    <div className="torrent surface starting" data-state={t.state}>
      <Poster url={poster} t={t}/>
      <div className="content">
        <div className="main">
          <div className="body">
            <div className="title"><Name name={t.name}/></div>
            <div className="meta"><span>{intl.formatMessage({ id: 'Connecting', defaultMessage: 'Connecting' })}</span></div>
          </div>
          <div className="side">
            <span className={`badge ${t.state}`}>{intl.formatMessage(STATE_LABEL[t.state])}</span>
          </div>
        </div>
      </div>
    </div>
  )
}

const MissingRow = ({
  t, poster, onStart, onOptions, selected, onSelect, checked, onPick,
  dragKey, parentGroupId, dropPlace, isDragging, dragActions,
}: Pick<RowProps, 't' | 'onStart' | 'onOptions' | 'selected' | 'onSelect' | 'checked' | 'onPick' | 'dragKey' | 'parentGroupId' | 'dropPlace' | 'isDragging' | 'dragActions'> & { poster: string | null }) => {
  const intl = useIntl()
  const openOptions = (at: MenuPosition | null) => (parentGroupId ? onOptions(t, at, parentGroupId) : onOptions(t, at))
  const payload: DragPayload | null = t.infoHash
    ? (parentGroupId ? { kind: 'member', groupId: parentGroupId, infoHash: t.infoHash } : { kind: 'top', key: `t:${t.infoHash}` })
    : null
  const dragProps = rowDragAttrs({ dragActions, dragKey, payload, allowInto: !parentGroupId && !!t.infoHash, isDragging, dropPlace })
  return (
    <div
      className={'torrent surface missing' + (selected ? ' selected' : '') + (checked ? ' picked' : '')}
      data-state={t.state}
      aria-current={selected || undefined}
      {...dragProps}
      {...rowClicks((shift) => onPick(t, shift), (e) => {
        if ((e.target as HTMLElement).closest('button, a')) return
        onSelect(t)
      })}
      onContextMenu={(e) => {
        if (dragActions?.isDraggingActive?.()) { e.preventDefault(); return }
        if (e.shiftKey || e.ctrlKey) return
        e.preventDefault()
        openOptions({ x: e.clientX, y: e.clientY })
      }}
    >
      {pickable(t) && <RowCheck name={t.name} checked={checked} onChange={(shift) => onPick(t, shift)} overPicture/>}
      {/* the files are gone from this device, but the picture was cached here */}
      <Poster url={poster} t={t}/>
      <div className="content">
        <div className="main">
          <div className="body">
            <div className="title"><Name name={t.name}/></div>
            <div className="meta">
              {/* a created source was never in a swarm: this device was the only seed, so there is nobody to fetch it from */}
              {/* otherwise the size: the chip, and the heading where there is one, already say the files are not here */}
              {t.saveTo === 'source'
                ? <span>{intl.formatMessage({ id: 'Source files unavailable. Create it again from the same files.', defaultMessage: 'Source files unavailable. Create it again from the same files.' })}</span>
                : t.size > 0 && <span>{getHumanReadableByteString(t.size, true)}</span>}
            </div>
          </div>
          <div className="side">
            <span className={`badge ${t.state}`}>{intl.formatMessage(STATE_LABEL[t.state])}</span>
            {/* A created source has no Download: `start` would add it at its /source path with no handles registered, which is a
                fatal disk error on the first read, and write its entry back as started, which hides it here and its Remove. */}
            <div className="actions">
              {t.saveTo !== 'source' && (
                <button
                  className="primary"
                  onClick={() => onStart(t)}
                  {...hint(intl.formatMessage({ id: 'Download to this device', defaultMessage: 'Download to this device' }))}
                  aria-label={intl.formatMessage({ id: 'Download {name}', defaultMessage: 'Download {name}' }, { name: t.name })}
                >
                  <Download size={16} aria-hidden="true"/>
                </button>
              )}
              <button
                className="more"
                aria-haspopup="dialog"
                aria-label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: t.name })}
                {...hint(intl.formatMessage({ id: 'Options', defaultMessage: 'Options' }))}
                onClick={() => openOptions(null)}
              >
                <Ellipsis size={16} aria-hidden="true"/>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The widest a speed is written in each unit. 999.95e6 is written 1,000 MB/s, since the unit is picked before the rounding,
 * and a comma can be wider than a point.
 */
const WIDEST_SPEEDS = [999.9, 999.9e3, 999.9e6, 999.95e6, 9.99e9]

const WIDEST_SIZES = [999.9, 999.9e3, 999.9e6, 999.99e9, 999.99e12]

/** One per line, as data-room takes them. */
const room = (write: (figure: number) => string, figures: number[]) => figures.map(write).join('\n')

/** `chosen` is the size of the chosen files where some are left out, whose total then carries the whole `size` in brackets. */
const rowFigures = (intl: IntlShape, size: number, chosen?: number) => {
  const whole = getHumanReadableByteString(size, true)
  const total = chosen === undefined ? whole : withWhole(intl, getHumanReadableByteString(chosen, true), whole)
  const pair = (done: number) => intl.formatMessage({ id: '{done} / {total}', defaultMessage: '{done} / {total}' }, { done: getHumanReadableByteString(done, true), total })
  const down = (bps: number) => intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: speed(bps) })
  const up = (bps: number) => intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: speed(bps) })
  const peers = (count: number) => intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count })
  return {
    pair, down, up, peers,
    rooms: {
      pair: room(pair, WIDEST_SIZES),
      down: room(down, WIDEST_SPEEDS),
      up: room(up, WIDEST_SPEEDS),
      peers: peers(999),
    },
  }
}

/**
 * Every engine tick rebuilds every row's data, and a row whose values did not move skips its render: at 500 idle torrents, 297
 * against 32 ms/s of main thread. A function compares by identity, so one row prop made on each render turns the skip off for
 * every row.
 */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/** Exported for its own test: the page around it needs the whole engine, and the row does not. */
export const TorrentRow = memo(({
  t, saving, onToggle, onSave, onSaveZip, onStart, onOptions, selected, onSelect, checked, onPick,
  savedToUserStorage, rates, transport,
  dragKey, parentGroupId, dropPlace, isDragging, dragActions,
}: RowProps) => {
  const intl = useIntl()
  const openOptions = (at: MenuPosition | null) => (parentGroupId ? onOptions(t, at, parentGroupId) : onOptions(t, at))
  // before the branches below, or a torrent that goes missing at runtime changes the count of hooks
  const poster = useThumbnail(t.infoHash)
  const chosen = chosenBytes(t)
  const figures = useMemo(() => rowFigures(intl, t.size, chosen?.size), [intl, t.size, chosen?.size])
  if (t.state === 'starting') return <StartingRow t={t} poster={poster}/>
  if (t.state === 'missing') {
    return (
      <MissingRow
        t={t} poster={poster} onStart={onStart}
        onOptions={onOptions} selected={selected} onSelect={onSelect}
        checked={checked} onPick={onPick}
        dragKey={dragKey} parentGroupId={parentGroupId} dropPlace={dropPlace} isDragging={isDragging}
        dragActions={dragActions}
      />
    )
  }
  const href = watchHref(t)
  const only = onlyChosenFile(t)
  const complete = t.progress >= 1
  // 'retrying' waits out a backoff and is not stopped, so the control still offers to pause it
  const running = !stopped(t)
  const isFinished = finished(t)
  const payload: DragPayload | null = t.infoHash
    ? (parentGroupId ? { kind: 'member', groupId: parentGroupId, infoHash: t.infoHash } : { kind: 'top', key: `t:${t.infoHash}` })
    : null
  const dragProps = rowDragAttrs({ dragActions, dragKey, payload, allowInto: !parentGroupId && !!t.infoHash, isDragging, dropPlace })
  return (
    <div
      className={'torrent surface' + (selected ? ' selected' : '') + (checked ? ' picked' : '')}
      data-state={t.state}
      aria-current={selected || undefined}
      {...dragProps}
      {...rowClicks((shift) => onPick(t, shift), (e) => {
        const el = e.target as HTMLElement
        if (el.closest('button, a, input, summary')) return
        if (window.getSelection()?.toString()) return
        onSelect(t)
      })}
      onContextMenu={(e) => {
        if (dragActions?.isDraggingActive?.()) { e.preventDefault(); return }
        // a held modifier asks for the browser's own menu (Inspect, Copy)
        if (e.shiftKey || e.ctrlKey) return
        e.preventDefault()
        // Opens the menu and nothing else: selecting too would open the dock, or swap what it shows. The menu has its own subject.
        openOptions({ x: e.clientX, y: e.clientY })
      }}
    >
      {pickable(t) && <RowCheck name={t.name} checked={checked} onChange={(shift) => onPick(t, shift)} overPicture/>}
      <Poster url={poster} t={t}/>
      <div className="content">
        <div className="main">
          <div className="body">
            <div className="title">
              <Name name={t.name}/>
            </div>
            <div className="meta">
              {/* first, since it changes what the numbers mean, and a button, so a touch device reaches the options */}
              {t.ephemeral === true && (
                <button
                  type="button" className="temp"
                  onClick={() => openOptions(null)}
                  aria-label={intl.formatMessage({ id: 'Temporary download: options for {name}', defaultMessage: 'Temporary download: options for {name}' }, { name: t.name })}
                  {...hint(reclaimable(t) ? intl.formatMessage(TEMPORARY_HINT) : null)}
                >
                  <Clock aria-hidden="true"/>{intl.formatMessage({ id: 'Temporary', defaultMessage: 'Temporary' })}
                </button>
              )}
              {isIncomplete(t) && (
                <button
                  type="button" className="temp incomplete"
                  onClick={() => openOptions(null)}
                  aria-label={intl.formatMessage({ id: 'Incomplete download: options for {name}', defaultMessage: 'Incomplete download: options for {name}' }, { name: t.name })}
                  {...hint(intl.formatMessage(INCOMPLETE_HINT))}
                >
                  <CircleDashed aria-hidden="true"/>{intl.formatMessage({ id: 'Incomplete', defaultMessage: 'Incomplete' })}
                </button>
              )}
              <span className="pair" data-room={figures.rooms.pair}>{figures.pair(chosen?.done ?? t.downloaded)}</span>
              <span className={'rate down' + (t.down > 0 ? ' live' : '')} data-room={figures.rooms.down}>{figures.down(t.down)}</span>
              <span className={'rate up' + (t.up > 0 ? ' live' : '')} data-room={figures.rooms.up}>{figures.up(t.up)}</span>
              <span className="peers" data-room={figures.rooms.peers}>{figures.peers(t.peers)}</span>
              {t.state === 'downloading' && t.eta !== '-' && <span>{t.etaSeconds === undefined ? intl.formatMessage({ id: 'queued', defaultMessage: 'queued' }) : intl.formatMessage({ id: '{eta} left', defaultMessage: '{eta} left' }, { eta: t.eta })}</span>}
              {isFinished && (t.stats?.seedingSeconds ?? 0) > 0 && (
                <span className="seeded">
                  {intl.formatMessage({ id: 'seeded for {duration}', defaultMessage: 'seeded for {duration}' }, { duration: formatDuration(t.stats?.seedingSeconds ?? 0) })}
                </span>
              )}
              {/* its own limit only: the session's is in the footer */}
              {isLimit(t.downloadLimit) && t.downloadLimit > 0 && (
                <span className="limit">
                  {intl.formatMessage({ id: '↓ max {limit}', defaultMessage: '↓ max {limit}' }, { limit: formatLimit(t.downloadLimit, intl) })}
                </span>
              )}
              {isLimit(t.uploadLimit) && t.uploadLimit > 0 && (
                <span className="limit">
                  {intl.formatMessage({ id: '↑ max {limit}', defaultMessage: '↑ max {limit}' }, { limit: formatLimit(t.uploadLimit, intl) })}
                </span>
              )}
              {/* with the VPN off alone: behind the relay, a download with nobody is retried from 2 minutes in, and that line says
                  so */}
              {t.retry
                ? <span className="retry">{retryLine(t, t.retry)}</span>
                : t.unavailable
                  ? <span className="unavailable" role="status">{unavailableLine()}</span>
                  : t.noPeers && transport === 'direct' && <span className="retry">{noPeersLine(transport)}</span>}
            </div>
            {/* at 100% the bar would only repeat the percentage */}
            {(t.progress < 1 || t.state === 'checking') && (
              <div className="bar">
                <div className="fill" style={{ width: `${Math.min(100, t.progress * 100)}%` }}/>
              </div>
            )}
          </div>
          {/* beside the text and not the controls, so it reads as a report and not as something to click */}
          {rates && <RowGraph down={rates.down} up={rates.up}/>}
          <div className="side">
            <span className={`badge ${t.state}`}>{intl.formatMessage(STATE_LABEL[t.state])}</span>
            <span className="pct">{writePercent(t.progress, t.progress < 1 ? 1 : 0)}</span>
            {/* the constant actions only: the occasional and the destructive ones are in the menu */}
            <div className="actions">
              {href && (
                <Link
                  className="primary" to={href}
                  {...hint(intl.formatMessage({ id: 'Watch', defaultMessage: 'Watch' }))}
                  aria-label={intl.formatMessage({ id: 'Watch {name}', defaultMessage: 'Watch {name}' }, { name: t.name })}
                >
                  <CirclePlay size={16} aria-hidden="true"/>
                </Link>
              )}
              {/* not when the files are already in the person's own folder */}
              {!!t.files?.length && complete && !savedToUserStorage && (
                <button
                  onClick={() => only ? onSave(t, only.index) : onSaveZip(t)}
                  disabled={saving != null}
                  {...hint(only ? intl.formatMessage({ id: 'Save to disk', defaultMessage: 'Save to disk' }) : intl.formatMessage({ id: 'Save as a zip', defaultMessage: 'Save as a zip' }))}
                  aria-label={only
                    ? intl.formatMessage({ id: 'Save {name} to disk', defaultMessage: 'Save {name} to disk' }, { name: t.name })
                    : intl.formatMessage({ id: 'Save {name} as a zip', defaultMessage: 'Save {name} as a zip' }, { name: t.name })}
                >
                  {saving != null
                    ? <span className="saving">{writePercent(saving)}</span>
                    : <Download size={16} aria-hidden="true"/>}
                </button>
              )}
              {t.state !== 'checking' && (
                <button
                  onClick={() => onToggle(t)}
                  {...hint(running
                    ? (isFinished ? intl.formatMessage({ id: 'Stop', defaultMessage: 'Stop' }) : intl.formatMessage({ id: 'Pause', defaultMessage: 'Pause' }))
                    : isFinished ? intl.formatMessage({ id: 'Start', defaultMessage: 'Start' }) : intl.formatMessage({ id: 'Resume', defaultMessage: 'Resume' }))}
                  aria-label={running
                    ? (isFinished
                      ? intl.formatMessage({ id: 'Stop {name}', defaultMessage: 'Stop {name}' }, { name: t.name })
                      : intl.formatMessage({ id: 'Pause {name}', defaultMessage: 'Pause {name}' }, { name: t.name }))
                    : isFinished
                      ? intl.formatMessage({ id: 'Start {name}', defaultMessage: 'Start {name}' }, { name: t.name })
                      : intl.formatMessage({ id: 'Resume {name}', defaultMessage: 'Resume {name}' }, { name: t.name })}
                >
                  {running ? (isFinished ? <Square size={16} aria-hidden="true"/> : <Pause size={16} aria-hidden="true"/>) : <Play size={16} aria-hidden="true"/>}
                </button>
              )}
              <button
                className="more"
                aria-haspopup="dialog"
                aria-label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: t.name })}
                {...hint(intl.formatMessage({ id: 'Options', defaultMessage: 'Options' }))}
                onClick={() => openOptions(null)}
              >
                <Ellipsis size={16} aria-hidden="true"/>
              </button>
            </div>
          </div>
        </div>

      </div>
    </div>
  )
}, same)

const GroupRow = ({
  group,
  summary,
  icon,
  expanded,
  onToggleExpand,
  onStartMany,
  onOptions,
  dropPlace,
  isDragging,
  dragActions,
  children,
}: {
  group: TorrentGroup
  summary: GroupSummary
  icon: GroupIcon
  expanded: boolean
  onToggleExpand: (groupId: string) => void
  onStartMany: (rows: readonly Torrent[]) => void
  onOptions: (group: TorrentGroup, at: MenuPosition | null) => void
  dropPlace?: DropPlace
  isDragging?: boolean
  dragActions?: RowDragActions
  children?: ReactNode
}) => {
  const intl = useIntl()
  const entryKey = `g:${group.id}` as const
  const active = summary.state !== 'missing' && summary.state !== 'starting'
  const showBar = summary.count > 0 && (summary.progress < 1 || summary.state === 'checking')
  const dragProps = rowDragAttrs({ dragActions, dragKey: entryKey, payload: { kind: 'top', key: entryKey }, allowInto: true, isDragging, dropPlace })
  return (
    <>
      <div
        className="torrent surface group-row"
        data-state={summary.state}
        data-expanded={expanded || undefined}
        {...dragProps}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('button, a, input, summary')) return
          if (window.getSelection()?.toString()) return
          onToggleExpand(group.id)
        }}
        onContextMenu={(e) => {
          if (dragActions?.isDraggingActive?.()) { e.preventDefault(); return }
          if (e.shiftKey || e.ctrlKey) return
          e.preventDefault()
          onOptions(group, { x: e.clientX, y: e.clientY })
        }}
      >
        <GroupPoster groupId={group.id} icon={icon} previewHashes={summary.previewHashes}/>
        <div className="content">
          <div className="main">
            <div className="body">
              <div className="title">
                <button
                  type="button"
                  className="expand-btn"
                  aria-expanded={expanded}
                  aria-label={expanded
                    ? intl.formatMessage({ id: 'Collapse {name}', defaultMessage: 'Collapse {name}' }, { name: group.name })
                    : intl.formatMessage({ id: 'Expand {name}', defaultMessage: 'Expand {name}' }, { name: group.name })}
                  onClick={(e) => { e.stopPropagation(); onToggleExpand(group.id) }}
                >
                  <ChevronRight size={16} aria-hidden="true"/>
                </button>
                <Name name={group.name}/>
                <span className="group-count">
                  <Folder size={12} strokeWidth={2} aria-hidden="true"/>
                  {summary.count}
                </span>
              </div>
              <div className="meta">
                <span>{intl.formatMessage({ id: '{count, plural, one {{count} torrent} other {{count} torrents}}', defaultMessage: '{count, plural, one {{count} torrent} other {{count} torrents}}' }, { count: summary.count })}</span>
                {summary.size > 0 && <span>{getHumanReadableByteString(summary.size, true)}</span>}
                {active && (
                  <>
                    <span className={'rate down' + (summary.down > 0 ? ' live' : '')}>
                      {intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: speed(summary.down) })}
                    </span>
                    <span className={'rate up' + (summary.up > 0 ? ' live' : '')}>
                      {intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: speed(summary.up) })}
                    </span>
                    <span>
                      {intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count: summary.peers })}
                    </span>
                    {summary.state === 'downloading' && summary.etaSeconds !== undefined && (
                      <span>
                        {intl.formatMessage({ id: '{eta} left', defaultMessage: '{eta} left' }, { eta: formatDuration(summary.etaSeconds) })}
                      </span>
                    )}
                  </>
                )}
              </div>
              {showBar && (
                <div className="bar">
                  <div className="fill" style={{ width: `${Math.min(100, summary.progress * 100)}%` }}/>
                </div>
              )}
            </div>
            <div className="side">
              <span className={`badge ${summary.state}`}>{intl.formatMessage(STATE_LABEL[summary.state])}</span>
              {summary.count > 0 && <span className="pct">{writePercent(summary.progress, summary.progress < 1 ? 1 : 0)}</span>}
              <div className="actions">
                {summary.fetchable.length > 0 && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => onStartMany(summary.fetchable)}
                    {...hint(intl.formatMessage({ id: 'Download all', defaultMessage: 'Download all' }))}
                    aria-label={intl.formatMessage({ id: 'Download all in {name}', defaultMessage: 'Download all in {name}' }, { name: group.name })}
                  >
                    <Download size={16} aria-hidden="true"/>
                  </button>
                )}
                <button
                  type="button"
                  className="more"
                  aria-haspopup="dialog"
                  aria-label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: group.name })}
                  {...hint(intl.formatMessage({ id: 'Options', defaultMessage: 'Options' }))}
                  onClick={() => onOptions(group, null)}
                >
                  <Ellipsis size={16} aria-hidden="true"/>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      {expanded && (
        <div className="group-children">
          {summary.members.length > 0
            ? children
            : <div className="group-empty">{intl.formatMessage({ id: 'No torrents in this group', defaultMessage: 'No torrents in this group' })}</div>}
        </div>
      )}
    </>
  )
}

/**
 * Headings and cards are siblings in one list, so a card that changes group is moved rather than mounted again. Exported for
 * its own test.
 */
export const CardList = <T,>({
  groups,
  row,
  collapsed = NO_COLLAPSED,
  onToggleGroup,
}: {
  groups: CardGroup<T>[]
  row: (item: T) => ReactNode
  collapsed?: ReadonlySet<string>
  onToggleGroup?: (group: ListGroup) => void
}) => {
  const intl = useIntl()
  return (
    <>
      {groups.flatMap(({ group, rows }) => {
        const folded = !!group && collapsed.has(group)
        return [
          group && (
            <h2 className="group-head" key={'group:' + group} data-collapsed={folded || undefined}>
              <button
                type="button"
                aria-expanded={!folded}
                onClick={onToggleGroup ? () => onToggleGroup(group) : undefined}
              >
                <ChevronDown className="chev" size={16} aria-hidden="true"/>
                <span>{intl.formatMessage(GROUP_LABEL[group])}</span>
                <span className="count">{rows.length}</span>
              </button>
            </h2>
          ),
          ...(folded ? [] : rows.map(row)),
        ]
      })}
    </>
  )
}

const ReadoutLine = ({ children }: { children: ReactNode }) => {
  const ref = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ start: false, end: false })
  const read = useCallback(() => {
    const box = ref.current
    if (!box) return
    // right to left, a line scrolled from its start reads a negative scrollLeft
    const scrolled = Math.abs(box.scrollLeft)
    const start = scrolled > 1
    const end = scrolled + box.clientWidth < box.scrollWidth - 1
    setMore((was) => (was.start === start && was.end === end ? was : { start, end }))
  }, [])
  // a readout's words change with every engine tick, and a resize moves the end, so each render reads it again
  useLayoutEffect(read)
  useEffect(() => {
    addEventListener('resize', read)
    return () => removeEventListener('resize', read)
  }, [read])
  return (
    <div className="fades" data-more-start={more.start || undefined} data-more-end={more.end || undefined}>
      <div ref={ref} className="line" onScroll={read}>{children}</div>
    </div>
  )
}

const WORDLESS = `(width < ${CREATE_WORDS_MIN}px)`
const onWordlessChange = (changed: () => void) => {
  const query = matchMedia(WORDLESS)
  query.addEventListener('change', changed)
  return () => query.removeEventListener('change', changed)
}

/** Keeps the focus where it is through a press, so the add field neither folds nor unfolds under a button in it. */
const keepFocus = (e: ReactMouseEvent) => e.preventDefault()

const Home = () => {
  const intl = useIntl()
  const wordless = useSyncExternalStore(onWordlessChange, () => matchMedia(WORDLESS).matches)
  const rowPlugins = usePlaced('row-menu')
  const { torrents, list, inboundNow, dhtNodes, addMagnet, addTorrentFile, start, startMany, storageUnavailable, workerError, reachable, transport, sampleOffered, answerSample, client } = useTorrents()
  const { pause, resume, retry, recheck, remove, removeMissing } = client
  const [input, setInput] = useState('')
  const [toast, setToast] = useState<string | null>(null)
  const [saving, setSaving] = useState<Record<string, number>>({})
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const toastTimer = useRef<number | undefined>(undefined)
  const { confirm, confirmElement, confirmOpen } = useConfirm()
  const navigate = useNavigate()

  const fieldRef = useRef<HTMLInputElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  // A phone's field unfolds while it or one of its buttons has the focus. Read from the document rather than from the form's
  // blur, which also fires when the window loses the focus, as the file picker opening does.
  const [searching, setSearching] = useState(false)
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false)
  useEffect(() => {
    const read = () => setSearching(!!formRef.current?.contains(document.activeElement))
    document.addEventListener('focusin', read)
    document.addEventListener('focusout', read)
    return () => {
      document.removeEventListener('focusin', read)
      document.removeEventListener('focusout', read)
    }
  }, [])
  // Measured on the form, since the account's width decides its room as much as the window's. Folding moves nothing in the
  // row, so the measure holds in every state.
  const [folded, setFolded] = useState(false)
  useLayoutEffect(() => {
    const form = formRef.current
    if (!form) return
    const read = () => setFolded(form.getBoundingClientRect().width < FIELD_FLOOR)
    read()
    const observer = new ResizeObserver(read)
    observer.observe(form)
    return () => observer.disconnect()
  }, [])
  const [embedOpen, setEmbedOpen] = useState(false)
  const [shareSubject, setShareSubject] = useState<ShareSubject | null>(null)

  // Owned by the engine, which reads the limits back at startup and broadcasts them: one kept in a page would be lost once the
  // engine moves to another tab
  const [sessionLimits, setSessionLimits] = useState<RateLimits>(NO_LIMITS)
  useEffect(() => client.onRateLimits(setSessionLimits), [client])

  // up here with `naming` and `received`, since the paste listener below stands down while one of them is open
  const [rateEdit, setRateEdit] = useState<
    { scope: 'session' | { torrent: string }, direction: 'down' | 'up' } | null
  >(null)
  const [naming, setNaming] = useState<{ title: string, groupId?: string, name?: string, icon?: GroupIcon, save: (result: GroupSaveResult) => void } | null>(null)
  const [received, setReceived] = useState<LinkedGroup | null>(null)
  const torrentsRef = useRef(torrents)
  torrentsRef.current = torrents
  const listRef = useRef(list)
  listRef.current = list
  // before the engine's first list nothing can tell whether a link's torrent is already here
  const [listed, setListed] = useState(false)
  useEffect(() => client.onList(() => setListed(true)), [client])
  /** The library's entry of a torrent, not its row, which does not say it is temporary while it starts. */
  const entryOf = useCallback((infoHash: string | null) => listRef.current.find((e) => sameInfoHash(e.infoHash, infoHash)), [])
  /** In the library to stay, on this device or not. */
  const isKept = useCallback((infoHash: string | null) => {
    const entry = entryOf(infoHash)
    return !!entry && !entry.ephemeral
  }, [entryOf])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 2600)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  /** Refused inside a frame, as an /add link is (see that effect). */
  const receive = useCallback((fragment: string) => {
    if (isFramed()) return
    const group = receivable(readGroupLink(fragment))
    if (group) setReceived(group)
    else showToast(intl.formatMessage({ id: 'That link could not be read', defaultMessage: 'That link could not be read' }))
  }, [showToast, intl])

  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])

  useEffect(() => client.onAddFailed(showToast), [client, showToast])

  // once here, not per row: every job opens a libav worker, and one owner runs them one at a time
  useThumbnailGeneration(client)
  useFinishNotice(torrents)

  const [addDialog, setAddDialog] = useState(() => dialogEnabled((k) => localStorage.getItem(k)))
  const chooseAddDialog = (on: boolean) => {
    setAddDialog(on)
    void setSetting('addDialog', on)
  }

  const [pendingAdd, setPendingAdd] = useState<PendingAdd | null>(null)
  const pendingRef = useRef(pendingAdd)
  pendingRef.current = pendingAdd
  /** What the person changed in the dialog, null while that is nothing. */
  const [choices, setChoices] = useState<AddChoices | null>(null)

  const beginAdd = useCallback((magnet: string, external: boolean, from: string | null = null, settle?: (outcome: AddOutcome) => void): boolean => {
    const request = describeAddRequest({ magnet })
    if (!request.ok) { showToast(request.problem); return false }
    const entry = entryOf(request.infoHash)
    if (entry && !entry.ephemeral && (settle || entry.started !== false)) {
      if (settle) settle('already')
      else showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return false
    }
    const next: PendingAdd = { magnet: request.magnet, infoHash: entry?.infoHash ?? request.infoHash, name: request.name, external, from, settle }
    pendingRef.current = next
    setPendingAdd(next)
    setChoices(null)
    return true
  }, [entryOf, showToast, intl])

  // the magnets and .torrent files still to ask about, after the one the dialog shows
  const addQueue = useRef<(QueuedMagnet | PendingAdd)[]>([])
  const askNext = useCallback(() => {
    for (let next = addQueue.current.shift(); next; next = addQueue.current.shift()) {
      if ('infoHash' in next) {
        if (next.settle && isKept(next.infoHash)) {
          next.settle('already')
          continue
        }
        pendingRef.current = next
        setPendingAdd(next)
        setChoices(null)
        return
      }
      if (beginAdd(next.magnet, next.external, next.from, next.settle)) return
    }
  }, [beginAdd, isKept])

  const commitMagnet = useCallback((raw: string): boolean => {
    const magnets = readMagnets(raw)
    if (!magnets.length) return false
    // Re-adding would start the download, and a synced "Files missing" torrent starts only from its own Download button
    const fresh = magnets.filter((m) => !isKept(magnetInfoHash(m)))
    if (!fresh.length) {
      showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
      return true
    }
    if (addDialog) {
      addQueue.current.push(...fresh.map((magnet) => ({ magnet, external: false, from: null })))
      if (!pendingRef.current) askNext()
      return true
    }
    for (const magnet of fresh) addMagnet(magnet)
    showToast(fresh.length === 1
      ? intl.formatMessage({ id: 'Magnet added', defaultMessage: 'Magnet added' })
      : intl.formatMessage({ id: '{count, plural, one {{count} magnet added} other {{count} magnets added}}', defaultMessage: '{count, plural, one {{count} magnet added} other {{count} magnets added}}' }, { count: fresh.length }))
    return true
  }, [addMagnet, showToast, addDialog, askNext, isKept, intl])

  const addTorrentFiles = useCallback(async (files: Iterable<File>) => {
    const all = [...files]
    const torrents = all.filter((file) => /\.torrent$/i.test(file.name))
    // said, since a drop that reports nothing looks like one the page never received
    if (!torrents.length) {
      if (all.length) {
        showToast(all.length === 1
          ? intl.formatMessage({ id: 'That is not a .torrent file', defaultMessage: 'That is not a .torrent file' })
          : intl.formatMessage({ id: 'No .torrent file in what you dropped', defaultMessage: 'No .torrent file in what you dropped' }))
      }
      return
    }
    for (const file of torrents) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const read = await readTorrentFile(bytes)
      const ih = read && magnetInfoHash(read.magnet)
      const entry = entryOf(ih)
      // a private torrent that is not on this device needs this file, and its Download asks for it. One made here has no Download
      const wantsFile = entry?.private && entry.started === false && entry.saveTo !== 'source'
      if (isKept(ih) && !wantsFile) {
        showToast(intl.formatMessage({ id: 'Already in your list', defaultMessage: 'Already in your list' }))
        continue
      }
      if (addDialog && read?.files && ih) {
        addQueue.current.push({ infoHash: ih, name: read.name, external: false, from: null, bytes, files: read.files })
        continue
      }
      addTorrentFile(bytes, { savePath: savePathFor(ih) })
      showToast(intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: file.name }))
    }
    if (!pendingRef.current) askNext()
  }, [addTorrentFile, showToast, addDialog, askNext, entryOf, isKept, intl])

  // The share dialog's two inputs are read in the page and never added: a person after a link did not ask for a download
  const shareMagnet = useCallback((raw: string) => {
    const subject = readMagnet(raw)
    if (!subject) { showToast(intl.formatMessage({ id: 'Not a magnet link', defaultMessage: 'Not a magnet link' })); return }
    setShareSubject(subject)
  }, [showToast, intl])

  const shareFiles = useCallback((files: Iterable<File>) => {
    const torrent = [...files].find((file) => /\.torrent$/i.test(file.name))
    if (!torrent) { showToast(intl.formatMessage({ id: 'That is not a .torrent file', defaultMessage: 'That is not a .torrent file' })); return }
    void (async () => {
      const subject = await readTorrentFile(new Uint8Array(await torrent.arrayBuffer()))
      if (!subject) { showToast(intl.formatMessage({ id: 'That .torrent could not be read', defaultMessage: 'That .torrent could not be read' })); return }
      setShareSubject(subject)
    })()
  }, [showToast, intl])

  // Shared by the window and the magnet field, which stops the drop, so only one of the two handlers runs. While the share
  // dialog waits for a torrent the drop is its alone, and adds nothing to the library.
  const acceptDrop = useCallback((data: DataTransfer | null) => {
    const forShareDialog = embedOpen && !shareSubject
    if (data?.files?.length) {
      if (forShareDialog) { shareFiles(data.files); return }
      void addTorrentFiles(data.files)
      return
    }
    const text = data?.getData('text') ?? ''
    if (!text.trim()) return
    if (forShareDialog) { shareMagnet(text); return }
    if (!commitMagnet(text)) showToast(intl.formatMessage({ id: 'Not a magnet link', defaultMessage: 'Not a magnet link' }))
  }, [addTorrentFiles, commitMagnet, embedOpen, shareSubject, shareFiles, shareMagnet, showToast, intl])

  const openEmbed = useCallback((subject: ShareSubject | null) => {
    setShareSubject(subject)
    setEmbedOpen(true)
  }, [])

  const closeEmbed = useCallback(() => {
    setShareSubject(null)
    setEmbedOpen(false)
  }, [])

  const subjectOf = useCallback(async (t: Torrent): Promise<ShareSubject> => {
    // a row no engine runs has the list its library entry kept, cut at this many: a choice made in it would leave out the rest
    const cut = (t.state === 'missing' || t.state === 'starting') && t.files?.length === SYNCED_FILE_CAP
    const files = cut ? undefined : t.files
    return {
      magnet: (await shareableMagnet(t)) ?? '',
      name: t.name,
      size: t.size,
      // no pads, which a share link would offer to watch. The dialog names files by their ENGINE index, never their position.
      files: files ? contentFiles(files).map((f) => ({ name: f.name, size: f.size, index: f.index })) : null,
      // not the length: the list a library entry kept has no pads
      fileCount: (files?.at(-1)?.index ?? -1) + 1,
      private: t.private === true || await knownPrivate(t.infoHash),
    }
  }, [])

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // a modal makes the page inert to pointers and not to window listeners, so a paste would add a torrent behind it
      if (confirmOpen || rateEdit || pendingAdd || naming || received) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      const text = e.clipboardData?.getData('text') ?? ''
      if (readMagnets(text).length) { e.preventDefault(); commitMagnet(text) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [commitMagnet, confirmOpen, rateEdit, pendingAdd, naming, received])

  // dragenter/dragleave fire per element, so a depth counter keeps the overlay from flickering while the drag crosses children
  const [dragging, setDragging] = useState(false)
  // a ref, since the magnet field has to clear it too: it stops the drop, so the window's listener never runs
  const dragDepth = useRef(0)
  // no depth counter for the field: an <input> is void, so its dragenter/dragleave cannot nest
  const [fieldDrag, setFieldDrag] = useState(false)
  const endDrag = useCallback(() => { dragDepth.current = 0; setDragging(false); setFieldDrag(false) }, [])
  useEffect(() => {
    const asking = pendingAdd || received
    const onDragEnter = (e: DragEvent) => {
      if (asking || !droppable(e.dataTransfer)) return
      if (++dragDepth.current === 1) setDragging(true)
    }
    const onDragLeave = (e: DragEvent) => {
      if (!droppable(e.dataTransfer)) return
      if (--dragDepth.current <= 0) endDrag()
    }
    const onDragOver = (e: DragEvent) => e.preventDefault()
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      endDrag()
      if (!asking) acceptDrop(e.dataTransfer)
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    // `dragleave` does not fire for a drag cancelled with Escape, dropped on another window or ended outside the viewport
    window.addEventListener('dragend', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragend', endDrag)
      window.removeEventListener('blur', endDrag)
      window.removeEventListener('drop', onDrop)
    }
  }, [acceptDrop, endDrag, pendingAdd, received])

  useEffect(() => {
    if (!listed) return
    // a launch's address is read as the router reads a path, so /Add and /add/ are /add, as they are in a tab
    const at = (route: Route, url: URL) => matchPath(getRouterRoutePath(route), url.pathname)
    const addFromLaunchUrl = (rawUrl: string | undefined) => {
      if (!rawUrl) return
      try {
        const url = new URL(rawUrl, window.location.origin)
        const magnet = at(Route.HOME, url) && url.searchParams.get('magnet')
        if (magnet) commitMagnet(magnet)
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
        addQueue.current.push({ magnet, external: true, from: null })
        if (!pendingRef.current) askNext()
        return true
      } catch { return false }
    }

    // protocol-handler launches arrive as /?magnet=..., and never in a frame, whose page wrote the address
    if (!isFramed()) addFromLaunchUrl(window.location.href)
    // left in place, a removed torrent would come back on the next reload, and the list sync would send it to every device
    if (window.location.search.includes('magnet=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.hash)
    }

    const queue = window.launchQueue
    if (!queue) return
    try {
      queue.setConsumer(async (params: LaunchParams) => {
        if (!askAboutLaunchedLink(params.targetURL)) addFromLaunchUrl(params.targetURL)
        if (params.files?.length) {
          const files = await Promise.all(params.files.map((handle) => handle.getFile()))
          await addTorrentFiles(files)
        }
      })
    } catch {}
  }, [listed, addTorrentFiles, askNext, commitMagnet, receive])

  const onToggle = useCallback((t: Torrent) => stopped(t) ? resume(Number(t.id)) : pause(Number(t.id)), [resume, pause])

  const onStart = useCallback((t: Torrent) => { if (t.infoHash) start(t.infoHash) }, [start])

  // Found again by info hash after a confirmation: an engine replaced meanwhile gave every row a new handle, and the old one
  // may name another torrent
  const rowNow = (t: Torrent) => torrentsRef.current.find((row) => pickable(row) && row.infoHash === t.infoHash)

  const onRemove = async (t: Torrent) => {
    // nothing here to delete, so it goes without a question
    if (t.state === 'missing') { removeRow(t); return }
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Remove {name}?', defaultMessage: 'Remove {name}?' }, { name: t.name }),
      ...removalWords([t], inFolder),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (now) removeRow(now)
  }

  // asked every time, never remembered: a click meant for Save beside it must not delete a file unasked
  const onDeleteFile = async (t: Torrent, f: TorrentFile, bytes: number) => {
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete {name}?', defaultMessage: 'Delete {name}?' }, { name: isolated(f.name.split('/').pop() ?? f.name) }),
      body: (!t.wantedFiles || t.wantedFiles.includes(f.index)) && inFolder(t)
        ? intl.formatMessage({ id: 'The files stay in your folder.', defaultMessage: 'The files stay in your folder.' })
        : intl.formatMessage({ id: 'This deletes the {size} already downloaded.', defaultMessage: 'This deletes the {size} already downloaded.' }, { size: getHumanReadableByteString(bytes, true) }),
      confirmLabel: intl.formatMessage({ id: 'Delete', defaultMessage: 'Delete' }),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (!now) return false
    client.deleteFile(Number(now.id), f.index)
    return true
  }

  const onDownloadAllFiles = (t: Torrent) => {
    const handle = Number(t.id)
    if (!Number.isFinite(handle)) return
    if (t.ephemeral && t.infoHash) client.setTemporary(t.infoHash, false)
    client.setPlan(handle, { wanted: undefined, firstLast: t.firstLast })
    if (stopped(t)) resume(handle)
  }

  const onDeleteLocalFiles = async (t: Torrent) => {
    if (!Number.isFinite(Number(t.id))) return
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete local files for {name}?', defaultMessage: 'Delete local files for {name}?' }, { name: t.name }),
      body: inFolder(t)
        ? intl.formatMessage({ id: 'The files stay in your folder.', defaultMessage: 'The files stay in your folder.' })
        : intl.formatMessage({ id: 'This deletes the {size} already downloaded. You can download it again later.', defaultMessage: 'This deletes the {size} already downloaded. You can download it again later.' }, { size: getHumanReadableByteString(t.downloaded ?? 0, true) }),
      confirmLabel: intl.formatMessage({ id: 'Delete local files', defaultMessage: 'Delete local files' }),
      tone: 'danger',
    })
    const now = ok && rowNow(t)
    if (now) client.deleteLocalFiles(Number(now.id))
  }

  const removeRow = (t: Torrent, deleteFiles = true, pruneOrder = true) => {
    // nothing else would collect the picture: the worker deletes only its own keys on removal
    if (t.infoHash) {
      void forgetThumbnail(t.infoHash)
      if (pruneOrder) void removeFromListOrder({ hashes: [t.infoHash] })
    }
    if (t.state === 'missing') { if (t.infoHash) removeMissing(t.infoHash) }
    else remove(Number(t.id), deleteFiles)
  }

  const onRecheck = (t: Torrent) => {
    recheck(Number(t.id))
    showToast(intl.formatMessage({ id: 'Checking {name}', defaultMessage: 'Checking {name}' }, { name: t.name }))
  }

  // still asked, since the library entry, the resume data and the thumbnail go for good
  const onRemoveKeepingFiles = async (t: Torrent) => {
    if (t.state === 'missing') { removeRow(t); return }
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Remove {name} from the library?', defaultMessage: 'Remove {name} from the library?' }, { name: t.name }),
      body: intl.formatMessage({ id: 'The downloaded files stay, but its progress is forgotten.', defaultMessage: 'The downloaded files stay, but its progress is forgotten.' }),
      confirmLabel: intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' }),
    })
    const now = ok && rowNow(t)
    if (now) removeRow(now, false)
  }


  const [menu, setMenu] = useState<{ key: string, at: MenuPosition, groupId?: string } | null>(null)
  const [optionsTarget, setOptionsTarget] = useState<{ key: string, groupId?: string } | null>(null)
  const [groupMenu, setGroupMenu] = useState<{ id: string, at: MenuPosition } | null>(null)
  const [groupOptionsId, setGroupOptionsId] = useState<string | null>(null)
  // the dialog does not close while a pass runs: only its own Cancel ends one
  const create = useCreateTorrent(client)
  const [createOpen, setCreateOpen] = useState(false)
  const closeCreate = useCallback(() => setCreateOpen(false), [])
  const { waiting: waitingSources, allow: allowSource } = useCreatedSources(client, list, torrents)

  // a second click on its row keeps it selected: the dock's own button and Escape close it
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const onSelect = useCallback((t: Torrent) => setSelectedKey(rowKey(t)), [])

  const onOptions = useCallback((t: Torrent, at: MenuPosition | null, parentGroupId?: string) => {
    setGroupMenu(null)
    setGroupOptionsId(null)
    if (at) { setOptionsTarget(null); setMenu({ key: rowKey(t), at, groupId: parentGroupId }) }
    else { setMenu(null); setOptionsTarget({ key: rowKey(t), groupId: parentGroupId }) }
  }, [])

  const onGroupOptions = useCallback((g: TorrentGroup, at: MenuPosition | null) => {
    setMenu(null)
    setOptionsTarget(null)
    if (at) { setGroupOptionsId(null); setGroupMenu({ id: g.id, at }) }
    else { setGroupMenu(null); setGroupOptionsId(g.id) }
  }, [])

  const copy = (text: string, copied: string, failed: string) => {
    navigator.clipboard.writeText(text).then(() => showToast(copied)).catch(() => showToast(failed))
  }
  const magnetsCopied = (count: number, left: number) => (left
    ? intl.formatMessage({ id: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}, {left, plural, one {{left} private torrent left out} other {{left} private torrents left out}}', defaultMessage: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}, {left, plural, one {{left} private torrent left out} other {{left} private torrents left out}}' }, { count, left })
    : intl.formatMessage({ id: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}', defaultMessage: '{count, plural, one {{count} magnet copied} other {{count} magnets copied}}' }, { count }))

  const optionActions = (t: Torrent, magnet: string | undefined | null, parentGroupId?: string): TorrentOptionActions => {
    const moveTarget: DragPayload | null = t.infoHash
      ? (parentGroupId ? { kind: 'member', groupId: parentGroupId, infoHash: t.infoHash } : { kind: 'top', key: `t:${t.infoHash}` })
      : null
    const canCustomMove = listSort.key === 'custom' && moveTarget
    const upStep = canCustomMove ? stepMoveFor(moveTarget, 'up') : null
    const downStep = canCustomMove ? stepMoveFor(moveTarget, 'down') : null
    return {
    setFlags: (flags, mask) => client.setFlags(Number(t.id), flags, mask),
    reannounce: () => {
      client.reannounce(Number(t.id))
      showToast(intl.formatMessage({ id: 'Reannouncing {name}', defaultMessage: 'Reannouncing {name}' }, { name: t.name }))
    },
    moveInQueue: (where) => client.moveInQueue(Number(t.id), where),
    copyMagnet: () => {
      if (magnet === null) { showToast(magnetsCopied(0, 1)); return }
      if (!magnet) return
      copy(
        magnet,
        intl.formatMessage({ id: 'Copied {name}\'s magnet', defaultMessage: 'Copied {name}\'s magnet' }, { name: t.name }),
        intl.formatMessage({ id: 'Could not copy the magnet', defaultMessage: 'Could not copy the magnet' }),
      )
    },
    copyName: () => copy(
      t.name,
      intl.formatMessage({ id: 'Copied {name}', defaultMessage: 'Copied {name}' }, { name: t.name }),
      intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }),
    ),
    copyInfoHash: () => {
      if (!t.infoHash) return
      copy(
        hexInfoHash(t.infoHash),
        intl.formatMessage({ id: 'Copied {name}\'s info hash', defaultMessage: 'Copied {name}\'s info hash' }, { name: t.name }),
        intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }),
      )
    },
    saveTorrentFile: () => {
      if (!t.magnet || !t.infoHash) return
      // `flushResume` makes a resume blob, to rebuild the .torrent from, for a torrent the engine has not persisted yet
      void saveSyncedTorrentFile({ infoHash: t.infoHash, magnet: t.magnet, name: t.name, flush: () => client.flushResume() })
        .then((result) => showToast(
          result === 'saved' ? intl.formatMessage({ id: 'Saved {name}.torrent', defaultMessage: 'Saved {name}.torrent' }, { name: t.name })
            : result === 'no-metadata' ? intl.formatMessage({ id: '{name} has no metadata yet', defaultMessage: '{name} has no metadata yet' }, { name: t.name })
              : intl.formatMessage({ id: 'The .torrent for {name} could not be built', defaultMessage: 'The .torrent for {name} could not be built' }, { name: t.name }),
        ))
    },
    recheck: () => onRecheck(t),
    pause: () => pause(Number(t.id)),
    resume: () => resume(Number(t.id)),
    forceStart: () => client.forceStart(Number(t.id)),
    remove: () => { void onRemoveKeepingFiles(t) },
    removeWithFiles: () => { void onRemove(t) },
    downloadAllFiles: () => onDownloadAllFiles(t),
    deleteLocalFiles: () => { void onDeleteLocalFiles(t) },
    setLocation: (location) => onSetLocation(t, location),
    setKept: (kept) => { void onSetKept(t, kept) },
    setFirstLast: (on) => client.setPlan(Number(t.id), { wanted: t.wantedFiles, firstLast: on }),
    pickFolder,
    limitRate: (direction) => setRateEdit({ scope: { torrent: rowKey(t) }, direction }),
    watch: () => { const href = watchHref(t); if (href) void navigate(href) },
    save: () => { const only = onlyChosenFile(t); if (only) onSave(t, only.index); else onSaveZip(t) },
    embed: () => { void subjectOf(t).then(openEmbed) },
    retryNow: () => retry(Number(t.id)),
    start: () => { if (t.infoHash) start(t.infoHash) },
    ...(folderSupported ? { findFiles: () => { void onFindFiles(t) } } : {}),
    setInGroup: (id, on) => { const g = groups?.find((one) => one.id === id); if (g && t.infoHash) putIn(g, [t.infoHash], on) },
    newGroup: () => newGroup(() => (t.infoHash ? [t.infoHash] : [])),
    ...(upStep ? { moveUp: () => arrange(upStep) } : {}),
    ...(downStep ? { moveDown: () => arrange(downStep) } : {}),
    }
  }

  // looked up on every render rather than captured when a surface opens, which would freeze its toggles at that moment
  const rowOf = (key: string | null | undefined) => torrents.find((t) => rowKey(t) === key)
  const selectedTorrent = rowOf(selectedKey)
  const dockSaving: Record<number, number> = {}
  selectedTorrent?.files?.forEach((_, i) => {
    const at = saving[savingKey(selectedTorrent.id, i)]
    if (at != null) dockSaving[i] = at
  })

  const menuTorrent = rowOf(menu?.key)
  const optionsTorrent = rowOf(optionsTarget?.key)
  // one of the two is open at a time, and both offer Copy magnet, so neither opens before this is read
  const shared = useShareableMagnet(menuTorrent ?? optionsTorrent)

  // called synchronously from the click, so showSaveFilePicker keeps the user gesture
  const onSave = useCallback((t: Torrent, fileIndex: number) => {
    const file = t.files?.[fileIndex]
    if (!file) return
    const key = savingKey(t.id, fileIndex)
    setSaving((s) => ({ ...s, [key]: 0 }))
    saveTorrentFileToDisk(client, Number(t.id), fileIndex, file.name, file.size, (f) => setSaving((s) => ({ ...s, [key]: f })))
      .catch((error) => { if (!isSaveCancelled(error)) showToast(intl.formatMessage({ id: 'Saving {name} failed', defaultMessage: 'Saving {name} failed' }, { name: file.name })) })
      .finally(() => setSaving((s) => { const { [key]: _, ...rest } = s; return rest }))
  }, [client, intl, showToast])

  const onSaveZip = useCallback((t: Torrent) => {
    const files = chosenFiles(t)
    if (!files.length) return
    const key = savingKey(t.id, -1)
    setSaving((s) => ({ ...s, [key]: 0 }))
    saveTorrentAsZipToDisk(client, Number(t.id), t.name, files, (f) => setSaving((s) => ({ ...s, [key]: f })))
      .catch((error) => { if (!isSaveCancelled(error)) showToast(intl.formatMessage({ id: 'Saving {name} failed', defaultMessage: 'Saving {name} failed' }, { name: t.name })) })
      .finally(() => setSaving((s) => { const { [key]: _, ...rest } = s; return rest }))
  }, [client, intl, showToast])

  const { supported: folderSupported, folder, permitted, asks, pick: pickFolder, allow: allowFolder } = useFolder()

  // called synchronously from the click, so the picker keeps the user gesture
  const onFindFiles = async (t: Torrent) => {
    if (!t.infoHash) return
    const found = await findFiles({ client, infoHash: t.infoHash, files: t.lost ?? [], startIn: folder })
    if (found === false) showToast(intl.formatMessage({ id: 'No matching files', defaultMessage: 'No matching files' }))
  }

  // a torrent headed for the folder still lands in browser storage first, and moves when it finishes
  const [defaultLocation, setDefaultLocation] = useState<SaveLocation>(() => {
    try { return readGlobalDefault((k) => localStorage.getItem(k)) } catch { return 'browser' }
  })
  const [listFilter, setListFilter] = useState<ListFilter>(() => readFilter((k) => localStorage.getItem(k)))
  const [listView, setListView] = useState<ViewMode>(() => readView((k) => localStorage.getItem(k)))
  const [listSort, setListSort] = useState(() => readSort((k) => localStorage.getItem(k)))
  const [collapsedGroups, setCollapsedGroups] = useState<CollapsedGroups>(() => readCollapsed((k) => localStorage.getItem(k)))
  // the headings and the groups alike, whose ids are never a heading's name
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(NO_COLLAPSED)
  const prevSearch = useRef('')

  const chooseFilter = (filter: ListFilter) => {
    setListFilter(filter)
    void setSetting('listFilter', filter)
  }
  const chooseView = (view: ViewMode) => {
    setListView(view)
    void setSetting('listView', view)
  }
  const chooseSort = (key: SortKey, dir: SortDir) => {
    setListSort({ key, dir })
    void setSetting('listSort', { key, dir })
  }

  const [params, setParams] = useSearchParams()

  // `?torrent=<info hash>` opens it once, as soon as it is listed: from then on the panel is the person's to close
  const applied = useRef<string | null>(null)
  const wanted = params.get('torrent')
  useEffect(() => {
    if (!wanted || applied.current === wanted) return
    const row = torrents.find((t) => sameInfoHash(t.infoHash, wanted))
    if (!row) return
    applied.current = wanted
    setSelectedKey(rowKey(row))
  }, [wanted, torrents])

  // the same torrent from the player that opened this tab, or the add dialog for the link's magnet
  useTakeFromPlayer(wanted, () => {
    const magnet = decodeMagnetParam(params)
    if (magnet) setParams((now) => { now.set('add', magnet); return now }, { replace: true })
  })

  const chooseDefaultLocation = (location: SaveLocation) => {
    setDefaultLocation(location)
    if (location === 'browser' || location === 'folder') void setSetting('saveLocation', location)
  }
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      // a null key is the whole storage cleared
      if (event.key !== SAVE_LOCATION_KEY && event.key !== null) return
      try { setDefaultLocation(readGlobalDefault((k) => localStorage.getItem(k))) } catch {}
    }
    window.addEventListener('storage', changed)
    const offAdd = onSettingApplied('addDialog', setAddDialog)
    const offLoc = onSettingApplied('saveLocation', setDefaultLocation)
    const offFilter = onSettingApplied('listFilter', setListFilter)
    const offView = onSettingApplied('listView', setListView)
    const offSort = onSettingApplied('listSort', setListSort)
    const offCollapsed = onSettingApplied('listCollapsed', (groups) => setCollapsedGroups(new Set(groups)))
    return () => {
      window.removeEventListener('storage', changed)
      offAdd(); offLoc(); offFilter(); offView(); offSort(); offCollapsed()
    }
  }, [])

  const rateEditTorrent = rateEdit && typeof rateEdit.scope === 'object' ? rowOf(rateEdit.scope.torrent) : undefined

  const applyRateEdit = (bytesPerSecond: number) => {
    if (!rateEdit) return
    const side = rateEdit.direction === 'down' ? 'down' : 'up'
    if (rateEdit.scope === 'session') {
      client.setSessionLimits({ [side]: bytesPerSecond })
      void recordRateLimitsPatch({ [side]: bytesPerSecond }, sessionLimits)
    } else if (rateEditTorrent) client.setLimits(Number(rateEditTorrent.id), { [side]: bytesPerSecond })
    setRateEdit(null)
  }

  const locationOf = (t: Torrent) => ({
    intended: intendedLocation(t, defaultLocation),
    current: currentLocation(t.stats?.savePath),
  })

  // moves asked for in this tab and made by the tab running the engine, by info hash, with where each goes
  const askedRef = useRef(new Map<string, SaveLocation>())
  useEffect(() => {
    for (const t of torrents) {
      const at = currentLocation(t.stats?.savePath)
      // a row with no engine report, as every row is while an engine starts, reads browser storage
      if (!t.infoHash || !t.stats || askedRef.current.get(t.infoHash) !== at) continue
      askedRef.current.delete(t.infoHash)
      showToast(movedNews(intl, t.name, at, folder?.name ?? ''))
    }
  }, [torrents, folder, showToast, intl])

  // recorded always: a folder chosen for a torrent still downloading is acted on when it finishes
  const onSetLocation = (t: Torrent, location: SaveLocation) => {
    if (!t.infoHash) return
    client.setLocation(t.infoHash, location)
    askedRef.current.delete(t.infoHash)
    const { current } = locationOf(t)
    const readiness = moveReadiness({
      current,
      intended: location,
      complete: t.progress >= 1 && holdsChosen(t),
      folderReady: !!folder && permitted,
      leavesFilesOut: leavesFilesOut(t),
    })
    if (!readiness.move) {
      const waiting = pendingLabel(readiness, folder?.name, intl)
      if (waiting) showToast(waiting)
      return
    }
    // the tab running the engine says so once the move lands, and this one once its row reports the new place
    if (!client.owns()) askedRef.current.set(t.infoHash, location)
  }

  // Asks only before un-keeping a torrent the budget pass may then take: its files can go later, without another click or a
  // warning. For any other it changes a mark, and says nothing.
  const onSetKept = async (t: Torrent, kept: boolean) => {
    if (!t.infoHash) return
    const deletable = reclaimable(t)
    if (!kept && deletable) {
      const ok = await confirm({
        title: intl.formatMessage({ id: 'Let Ripple delete {name}?', defaultMessage: 'Let Ripple delete {name}?' }, { name: t.name }),
        body: intl.formatMessage({ id: 'Ripple may delete its files when storage runs low.', defaultMessage: 'Ripple may delete its files when storage runs low.' }),
        confirmLabel: intl.formatMessage({ id: 'Let Ripple delete it', defaultMessage: 'Let Ripple delete it' }),
      })
      if (!ok) return
    }
    client.setTemporary(t.infoHash, !kept)
    if (kept || deletable) showToast(kept
      ? intl.formatMessage({ id: '{name} is yours to keep', defaultMessage: '{name} is yours to keep' }, { name: t.name })
      : intl.formatMessage({ id: '{name} can be deleted to free space', defaultMessage: '{name} can be deleted to free space' }, { name: t.name }))
  }

  const savedToFolder = useSavedToFolder()
  useEffect(() => onFolderNews(showToast), [showToast])

  // The person's own adds ask only where the setting says so, a link from another site always. Nothing is added before the
  // answer, so turning it down undoes nothing.
  const pendingFiles = pendingAdd?.files ?? []
  const chosen = choices ?? defaultChoices({ files: pendingFiles, location: defaultLocation })

  const closeAdd = useCallback((outcome: AddOutcome) => {
    // this answer is for its copies still waiting too: an Add has not reached the list yet, so one would be asked again
    const current = pendingRef.current
    const answered = current?.infoHash
    current?.settle?.(outcome)
    const remaining: (QueuedMagnet | PendingAdd)[] = []
    for (const next of addQueue.current) {
      const ih = 'infoHash' in next ? next.infoHash : magnetInfoHash(next.magnet)
      if (sameInfoHash(ih, answered)) next.settle?.(outcome)
      else remaining.push(next)
    }
    addQueue.current = remaining
    pendingRef.current = null
    setPendingAdd(null)
    setChoices(null)
    // the link is spent once it has been answered, so a reload does not ask again
    if (params.get('add')) setParams(new URLSearchParams(), { replace: true })
    askNext()
  }, [params, setParams, askNext])
  // by a ref, or a link that arrives while the dialog asks has the engine asked again
  const closeAddRef = useRef(closeAdd)
  closeAddRef.current = closeAdd

  useEffect(() => {
    const { magnet, infoHash, bytes: known } = pendingAdd ?? {}
    if (!pendingAdd || !magnet || !infoHash || known) return
    const asking = new AbortController()
    void (async () => {
      // as Download does: the account may have the .torrent of a row not on this device, which a private or rare one needs
      if (entryOf(infoHash)?.started === false) await keepSyncedTorrentFile(infoHash)
      const bytes = await client.readMagnet(magnet, asking.signal)
      const files = bytes && (await readTorrentFile(bytes))?.files
      if (asking.signal.aborted) return
      if (!bytes || !files) { closeAddRef.current('failed'); return }
      setPendingAdd({ ...pendingAdd, bytes, files })
      // changed while the list was loading, which says nothing of the files
      setChoices((given) => given && selectAll(given, files))
    })()
    return () => asking.abort()
  }, [pendingAdd, client, entryOf])

  const cancelAdd = useCallback(() => {
    if (pendingAdd && pendingRef.current === pendingAdd) closeAdd('declined')
  }, [pendingAdd, closeAdd])

  const confirmAdd = () => {
    if (!pendingAdd?.bytes || pendingRef.current !== pendingAdd) return
    // the engine has nothing of it yet, or has it for a player alone, so the answers go with the add
    addTorrentFile(pendingAdd.bytes, {
      magnet: pendingAdd.magnet, savePath: savePathFor(pendingAdd.infoHash), ...planFor(chosen, pendingFiles),
      // left at the default it is no choice, and follows a default chosen later
      saveTo: chosen.location === defaultLocation ? undefined : chosen.location,
      sequential: chosen.sequential, paused: !chosen.start, top: chosen.topOfQueue,
    })
    showToast(chosen.start
      ? intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: pendingAdd.name })
      : intl.formatMessage({ id: '{name} added, paused', defaultMessage: '{name} added, paused' }, { name: pendingAdd.name }))
    closeAdd('added')
  }

  const askNextRef = useRef(askNext)
  askNextRef.current = askNext
  useEffect(() => {
    const unregister = registerSuggester((proposal) => new Promise((resolve) => {
      if (isKept(proposal.infoHash)) {
        resolve({ infoHash: proposal.infoHash, outcome: 'already' })
        return
      }
      const settle = (outcome: AddOutcome) => resolve({ infoHash: proposal.infoHash, outcome })
      addQueue.current.push(proposal.bytes
        ? { infoHash: proposal.infoHash, name: proposal.name, external: true, from: proposal.from, bytes: proposal.bytes, files: proposal.files, settle }
        : { magnet: proposal.magnet, external: true, from: proposal.from, settle })
      if (!pendingRef.current) askNextRef.current()
    }))
    return () => {
      unregister()
      pendingRef.current?.settle?.('declined')
      for (const next of addQueue.current.splice(0)) next.settle?.('declined')
    }
  }, [isKept])

  // Refused inside a frame: a page can put an invisible one under the visitor's cursor, and nothing drawn inside it helps,
  // since the page around it chooses what is visible
  useEffect(() => {
    const magnet = params.get('add')
    if (!magnet) return
    if (isFramed()) { setParams(new URLSearchParams(), { replace: true }); return }
    if (!listed) return
    let from: string | null = null
    try { from = document.referrer ? new URL(document.referrer).origin : null } catch { from = null }
    if (from === window.location.origin) from = null
    addQueue.current.push({ magnet, external: true, from })
    if (!pendingRef.current) askNext()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.get('add'), listed])

  // read before anything updates the address, which drops the fragment, and spent once read, so a reload asks nothing again
  useEffect(() => {
    if (!params.has('group')) return
    const fragment = window.location.hash.slice(1)
    setParams(new URLSearchParams(), { replace: true })
    receive(fragment)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // moved there, which the engine's save path says without a live grant, or copied there whole: removing never deletes there
  const inFolder = (t: Torrent) => locationOf(t).current === 'folder' || (!!folder && permitted && savedToFolder.has(copyKey(t)))

  // the grant has to be live: a restored folder comes back without one, and what was copied there under it may be gone since
  const optionContext = (t: Torrent): TorrentOptionContext => {
    const { intended, current } = locationOf(t)
    return {
      savedToUserStorage: inFolder(t),
      intended,
      current,
      folderName: folder?.name,
      folderReady: !!folder && permitted,
      sessionLimits,
      transport,
      groups: t.infoHash ? holding([t.infoHash]) : undefined,
    }
  }

  const totalDown = torrents.reduce((n, t) => n + t.down, 0)
  const totalUp = torrents.reduce((n, t) => n + t.up, 0)
  const { history, peak, rows: rowRates } = useRates(torrents, totalDown)
  const speedRoom = room(speed, WIDEST_SPEEDS)

  // The order is held still for a moment at a time, so rows do not swap under a cursor. The stats strip keeps counting
  // `torrents`: a filter must not make it read 0 B/s while something downloads.
  const { groups, expanded: storedExpanded, toggle: toggleExpandGroup, expand: expandGroup } = useExpandedGroups()
  const groupIconMap = useGroupAppearance()
  const listOrder = useListOrder()
  const filterCount = filterCounts(torrents)
  // the add field, when what it holds adds nothing, narrows the list instead
  const adds = readMagnets(input).length > 0
  const search = adds ? '' : input.trim()
  /** A magnet waiting in the field narrows nothing, and stays there. */
  const showAll = () => {
    chooseFilter('all')
    if (search) setInput('')
  }
  const { entries, groupOf: groupOfEntry, interaction } = useOrderedEntries(
    torrents, groups ?? [], listFilter, search, listSort.key, listSort.dir, listOrder,
  )
  const effectiveExpanded = useMemo(
    () => (search ? new Set(entries.flatMap((e) => (e.kind === 'group' && !searchCollapsed.has(e.group.id) ? [e.group.id] : []))) : storedExpanded),
    [search, entries, searchCollapsed, storedExpanded],
  )
  const entryGroups = cardEntryGroups(entries, listFilter, groupOfEntry)
  // a search opens every category and group without touching the saved folds, and a new query drops the folds made in the last
  if (prevSearch.current !== search) {
    prevSearch.current = search
    if (searchCollapsed.size > 0) setSearchCollapsed(NO_COLLAPSED)
  }
  const collapsed = search ? searchCollapsed : collapsedGroups
  const foldInSearch = useCallback((key: string) => setSearchCollapsed((was) => toggleCollapsed(was, key)), [])
  const onToggleExpand = search ? foldInSearch : toggleExpandGroup
  const toggleGroup = useCallback((group: ListGroup) => {
    const next = toggleCollapsed(collapsedGroups, group)
    setCollapsedGroups(next)
    void setSetting('listCollapsed', LIST_GROUPS.filter((g) => next.has(g)))
  }, [collapsedGroups])
  const visibleRows = useMemo(() => visibleEntryTorrents(entryGroups, collapsed, effectiveExpanded), [entryGroups, collapsed, effectiveExpanded])
  const tableBulkRows = useMemo(
    () => visibleEntryTorrents([{ group: null, rows: entries }], NO_COLLAPSED, effectiveExpanded),
    [entries, effectiveExpanded],
  )
  const bulk = useBulkSelection(listView === 'table' ? tableBulkRows : visibleRows)
  /** Read again after a confirmation: a handover while it was open gives every row a new handle. */
  const pickedNow = () => torrentsRef.current.filter((t) => pickable(t) && bulk.picked.has(t.infoHash))
  const pausePicked = () => { for (const t of toPause(pickedNow())) pause(Number(t.id)) }
  const resumePicked = () => { for (const t of toResume(pickedNow())) resume(Number(t.id)) }
  const startRows = useCallback((rows: readonly Torrent[]) => startMany(rows.flatMap((t) => (t.infoHash ? [t.infoHash] : []))), [startMany])
  const startPicked = () => startRows(toStart(pickedNow()))
  const pickedMagnets = useShareableMagnets(bulk.rows)
  const copyPicked = ({ magnets, left }: ShareableMagnets) => {
    const copied = magnetsCopied(magnets.length, left)
    if (magnets.length) copy(magnets.join('\n'), copied, intl.formatMessage({ id: 'Could not copy', defaultMessage: 'Could not copy' }))
    else showToast(copied)
  }
  const removePicked = async () => {
    const ok = await confirm({
      title: intl.formatMessage({ id: '{count, plural, one {Remove {count} torrent?} other {Remove {count} torrents?}}', defaultMessage: '{count, plural, one {Remove {count} torrent?} other {Remove {count} torrents?}}' }, { count: bulk.rows.length }),
      ...removalWords(bulk.rows.filter((t) => t.state !== 'missing'), inFolder),
      tone: 'danger',
    })
    if (!ok) return
    // a row still reconnecting after a handover is sent nothing and stays ticked, so the removal does not look done
    const pickedHashesToPrune: string[] = []
    for (const t of pickedNow()) {
      if (t.infoHash) pickedHashesToPrune.push(t.infoHash)
      removeRow(t, true, false)
      bulk.toggle(t)
    }
    if (pickedHashesToPrune.length) void removeFromListOrder({ hashes: pickedHashesToPrune })
  }

  const anyPicked = bulk.rows.length > 0

  const putIn = useCallback((g: TorrentGroup, hashes: string[], put: boolean) => {
    void (put ? putInGroup : takeOutOfGroup)(g.id, hashes).then(() => showToast(put
      ? intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(g.name) })
      : intl.formatMessage({ id: 'Taken out of {name}', defaultMessage: 'Taken out of {name}' }, { name: isolated(g.name) })))
  }, [intl, showToast])
  const moveBetweenGroups = useCallback((from: TorrentGroup | undefined, to: TorrentGroup, hash: string) => {
    void (async () => {
      await putInGroup(to.id, [hash])
      if (from && from.id !== to.id) await takeOutOfGroup(from.id, [hash])
      expandGroup(to.id)
      showToast(intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(to.name) }))
    })()
  }, [expandGroup, intl, showToast])
  const newGroup = (hashes: () => string[], afterCreate?: (id: string) => Promise<void> | void) => setNaming({
    title: intl.formatMessage({ id: 'New group', defaultMessage: 'New group' }),
    save: ({ name, icon, imageFile }) => {
      const held = hashes()
      void (async () => {
        const id = await createGroup(name, held, expandGroup)
        if (!id) return
        if (imageFile) await saveGroupImage(id, imageFile)
        else if (icon.kind === 'preset') await setGroupIcon(id, icon)
        await afterCreate?.(id)
        expandGroup(id)
        // a narrowed list leaves an empty group out, and the whole one has it under Done, which may be folded
        if (!held.length) showAll()
        showToast(held.length
          ? intl.formatMessage({ id: 'Added to {name}', defaultMessage: 'Added to {name}' }, { name: isolated(name) })
          : intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: isolated(name) }))
      })()
    },
  })
  const openEditGroup = useCallback((g: TorrentGroup) => setNaming({
    title: g.name,
    groupId: g.id,
    name: g.name,
    icon: groupIconMap.get(g.id) ?? DEFAULT_ICON,
    save: ({ name, icon, imageFile }) => {
      void (async () => {
        if (name !== g.name) await renameGroup(g.id, name)
        let staleKey: string | null = null
        if (imageFile) staleKey = (await saveGroupImage(g.id, imageFile)).previousKey
        else staleKey = await setGroupIcon(g.id, icon)
        if (staleKey) void forgetSyncedThumbnails([staleKey]).catch(() => {})
      })()
    },
  }), [groupIconMap])
  const holding = (hashes: string[]) => (groups ?? []).map((g) => {
    const held = torrentsIn(g)
    return { id: g.id, name: g.name, holds: hashes.every((hash) => held.has(hash)) }
  })
  const deleteShown = useCallback(async (g: TorrentGroup) => {
    const ok = await confirm({
      title: intl.formatMessage({ id: 'Delete {name}?', defaultMessage: 'Delete {name}?' }, { name: isolated(g.name) }),
      body: intl.formatMessage({ id: 'Its torrents stay in your list.', defaultMessage: 'Its torrents stay in your list.' }),
      confirmLabel: intl.formatMessage({ id: 'Delete group', defaultMessage: 'Delete group' }),
      tone: 'danger',
    })
    if (!ok) return
    const staleKey = await clearGroupAppearance(g.id)
    if (staleKey) void forgetSyncedThumbnails([staleKey]).catch(() => {})
    await deleteGroup(g.id)
    await removeFromListOrder({ groupIds: [g.id] })
  }, [confirm, intl])
  const addReceived = (linked: LinkedGroup) => {
    setReceived(null)
    void addLinkedGroup(linked, groups ?? [], client.importList).then((id) => {
      // its rows are not on this device, which a remembered state such as Downloading would hide
      if (id) { showAll(); expandGroup(id) }
      showToast(intl.formatMessage({ id: '{name} added', defaultMessage: '{name} added' }, { name: isolated(linked.name) }))
    }, () => showToast(intl.formatMessage({ id: 'Could not add the group', defaultMessage: 'Could not add the group' })))
  }
  const activeGroupEntry = useMemo((): GroupEntry | undefined => {
    const gid = groupMenu?.id ?? groupOptionsId
    if (!gid) return undefined
    const g = groups?.find((one) => one.id === gid)
    if (!g) return undefined
    const held = torrentsIn(g)
    const raw = torrents.filter((t) => !!t.infoHash && held.has(t.infoHash))
    return { kind: 'group', key: `g:${g.id}`, group: g, summary: summarizeGroup(g, raw, listSort.key, listSort.dir) }
  }, [groupMenu?.id, groupOptionsId, groups, torrents, listSort.key, listSort.dir])
  const emptyMembers = useMemo<Torrent[]>(() => [], [])
  const activeGroupLink = useGroupLink(activeGroupEntry?.group.name ?? '', activeGroupEntry?.summary.members ?? emptyMembers)
  const copyGroupLink = ({ link, privateLeftOut: left }: { link: string | null, privateLeftOut: number }) => {
    if (!link) {
      showToast(intl.formatMessage({ id: 'Links hold up to {max} torrents', defaultMessage: 'Links hold up to {max} torrents' }, { max: MAX_LINK_TORRENTS }))
      return
    }
    copy(
      link,
      left
        ? intl.formatMessage({ id: '{count, plural, one {Link copied, {count} private torrent left out} other {Link copied, {count} private torrents left out}}', defaultMessage: '{count, plural, one {Link copied, {count} private torrent left out} other {Link copied, {count} private torrents left out}}' }, { count: left })
        : intl.formatMessage({ id: 'Link copied', defaultMessage: 'Link copied' }),
      intl.formatMessage({ id: 'Could not copy the link', defaultMessage: 'Could not copy the link' }),
    )
  }
  const custom = listSort.key === 'custom'
  /** The lists arranged by hand, and the others as they are `drawn`, with the rows a search or a filter hides. */
  const startOfMove = () => {
    const drawn = unarrangedLists(buildLibraryEntries({
      torrents, groups: groups ?? [], filter: 'all', searchText: '', sortKey: listSort.key, sortDir: listSort.dir, order: listOrder,
    }), listOrder)
    return { drawn, order: { ...listOrder, ...drawn, groups: { ...listOrder.groups, ...drawn.groups } } }
  }
  const stepMoveFor = (payload: DragPayload, direction: 'up' | 'down', start = startOfMove()) => {
    const topKeys = payload.kind === 'top' && listView === 'cards'
      ? entryGroups.find((c) => c.rows.some((r) => r.key === payload.key))?.rows.map((r) => r.key)
      : undefined
    return moveEntryByStep({ target: payload, direction, entries, listOrder: start.order, topKeys })
  }
  const arrange = (moved: { top: OrderKey[] } | { groupId: string, members: string[] }, { drawn } = startOfMove()) => {
    // Custom draws a list nobody arranged newest first, so one that another sort drew is saved along, or it would jump
    const others: Partial<ListOrder> = custom ? {} : drawn
    void saveListOrder('top' in moved ? { ...others, top: moved.top } : { ...others, groups: { ...others.groups, [moved.groupId]: moved } })
      // not before it is saved, or Custom draws the old order first
      .then(() => chooseSort('custom', 'asc'))
  }

  const buildGroupOptions = (entry: GroupEntry): OptionGroup[] => {
    const upStep = custom ? stepMoveFor({ kind: 'top', key: entry.key }, 'up') : null
    const downStep = custom ? stepMoveFor({ kind: 'top', key: entry.key }, 'down') : null
    return [
      {
        id: 'group',
        label: entry.group.name,
        typed: true,
        items: [
          ...(entry.summary.fetchable.length > 0 ? [{
            kind: 'action' as const,
            id: 'download-all',
            label: intl.formatMessage({ id: 'Download all', defaultMessage: 'Download all' }),
            run: () => startRows(entry.summary.fetchable),
          }] : []),
          ...(activeGroupLink?.count ? [{
            kind: 'action' as const,
            id: 'copy-link',
            label: intl.formatMessage({ id: 'Copy link', defaultMessage: 'Copy link' }),
            run: () => copyGroupLink(activeGroupLink),
          }] : []),
          {
            kind: 'action' as const,
            id: 'edit',
            label: intl.formatMessage({ id: 'Edit...', defaultMessage: 'Edit...' }),
            run: () => openEditGroup(entry.group),
          },
          {
            kind: 'action' as const,
            id: 'delete',
            label: intl.formatMessage({ id: 'Delete group', defaultMessage: 'Delete group' }),
            danger: true,
            run: () => { void deleteShown(entry.group) },
          },
        ],
      },
      ...(upStep || downStep ? [{
        id: 'list-order',
        label: intl.formatMessage({ id: 'List order', defaultMessage: 'List order' }),
        items: [
          ...(upStep ? [{ kind: 'action' as const, id: 'list-move-up', label: intl.formatMessage({ id: 'Move up', defaultMessage: 'Move up' }), run: () => arrange(upStep) }] : []),
          ...(downStep ? [{ kind: 'action' as const, id: 'list-move-down', label: intl.formatMessage({ id: 'Move down', defaultMessage: 'Move down' }), run: () => arrange(downStep) }] : []),
        ],
      }] : []),
    ]
  }

  const activeDragRef = useRef<{ payload: DragPayload, key: string } | null>(null)
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator>(null)
  const dragCtxRef = useRef({ entries, listOrder, groups, custom, startOfMove, stepMoveFor, arrange, expandGroup, putIn, moveBetweenGroups, newGroup })
  dragCtxRef.current = { entries, listOrder, groups, custom, startOfMove, stepMoveFor, arrange, expandGroup, putIn, moveBetweenGroups, newGroup }

  const dragActions = useMemo<RowDragActions>(() => ({
    onStart: (payload, key, e) => {
      activeDragRef.current = { payload, key }
      setDraggingKey(key)
      setDropIndicator(null)
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(ROW_DRAG_MIME, encodeDrag(payload))
      }
    },
    onEnd: () => {
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)
    },
    onOver: (targetKey, allowInto, e) => {
      const active = activeDragRef.current
      const hasMime = !!e.dataTransfer?.types && [...e.dataTransfer.types].includes(ROW_DRAG_MIME)
      if (!active && !hasMime) return
      e.preventDefault()
      e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      if (active && active.key === targetKey) {
        setDropIndicator((prev) => (prev ? null : prev))
        return
      }
      const canInto = canDropInto(active?.payload ?? null, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      setDropIndicator((prev) => (prev?.targetKey === targetKey && prev.place === place ? prev : { targetKey, place }))
    },
    onLeave: (targetKey) => {
      setDropIndicator((prev) => (prev?.targetKey === targetKey ? null : prev))
    },
    onDrop: (targetKey, allowInto, e) => {
      const payload = decodeDrag(e.dataTransfer?.getData(ROW_DRAG_MIME)) ?? activeDragRef.current?.payload
      if (!payload) return
      e.preventDefault()
      e.stopPropagation()
      activeDragRef.current = null
      setDraggingKey(null)
      setDropIndicator(null)

      const cur = dragCtxRef.current
      const canInto = canDropInto(payload, targetKey, allowInto)
      const place = computeDropPlace(e.clientY, (e.currentTarget as HTMLElement).getBoundingClientRect(), canInto)
      const start = cur.startOfMove()
      const action = resolveDrop({
        payload,
        targetKey,
        place,
        entries: cur.entries,
        groups: cur.groups ?? [],
        listOrder: start.order,
      })
      if (!action) return

      if (action.kind === 'new-group') {
        cur.newGroup(() => [action.targetHash, action.draggedHash], async (id) => {
          if (action.removeFromGroupId) await takeOutOfGroup(action.removeFromGroupId, [action.draggedHash])
          const top = buildNewGroupTopOrder(cur.entries, cur.listOrder.top, action.targetHash, action.draggedHash, id)
          // under another sort the group reads as that sort has it, and nobody arranged it
          const groups = cur.custom ? { [id]: { members: [action.targetHash, action.draggedHash] } } : {}
          await saveListOrder({ ...(top && { top }), groups })
        })
        return
      }
      if (action.kind === 'add-to-group') {
        const targetGroup = cur.groups?.find((g) => g.id === action.groupId)
        if (targetGroup) {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.groupId)
        }
        return
      }
      if (action.kind === 'move-between-groups') {
        const targetGroup = cur.groups?.find((g) => g.id === action.toGroupId)
        if (!targetGroup) return
        const fromGroup = action.fromGroupId ? cur.groups?.find((g) => g.id === action.fromGroupId) : undefined
        if (action.fromGroupId) cur.moveBetweenGroups(fromGroup, targetGroup, action.infoHash)
        else {
          cur.putIn(targetGroup, [action.infoHash], true)
          cur.expandGroup(action.toGroupId)
        }
        if (action.membersOrder) cur.arrange({ groupId: action.toGroupId, members: action.membersOrder }, start)
        return
      }
      if (action.kind === 'reorder-members') {
        cur.arrange(action, start)
        return
      }
      const removedFrom = action.removeFromGroup
      if (removedFrom) {
        const fromGroup = cur.groups?.find((g) => g.id === removedFrom.groupId)
        if (fromGroup) cur.putIn(fromGroup, [removedFrom.infoHash], false)
      }
      cur.arrange(action, start)
    },
    onKeyDown: (payload, e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      const target = e.target
      if (target instanceof Element && target.closest('textarea, select, input:not([type="checkbox"]):not([type="radio"]), [contenteditable], [role="dialog"], [role="menu"]')) return
      const cur = dragCtxRef.current
      const start = cur.startOfMove()
      const step = cur.stepMoveFor(payload, e.key === 'ArrowUp' ? 'up' : 'down', start)
      if (!step) return
      e.preventDefault()
      e.stopPropagation()
      cur.arrange(step, start)
    },
    isDraggingActive: () => activeDragRef.current !== null,
  }), [])

  const pickedHashes = () => pickedNow().flatMap((t) => (t.infoHash ? [t.infoHash] : []))

  const toolbar = {
    filter: listFilter, onFilter: chooseFilter,
    onNewGroup: () => newGroup(() => []),
    sortKey: listSort.key, sortDir: listSort.dir, onSort: chooseSort,
    view: listView, onView: chooseView,
    counts: filterCount,
    picked: bulk.all ? 'all' as const : anyPicked ? 'some' as const : 'none' as const,
    canPick: bulk.canPick,
    onPickAll: bulk.toggleAll,
  }
  const clearPicked = bulk.clear
  useEffect(() => {
    if (!anyPicked) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const target = e.target
      // a field, a dialog and a menu each use Escape for themselves; a box in the list does not
      if (target instanceof Element && target.closest('textarea, input:not([type="checkbox"]), [role="dialog"], [role="menu"]')) return
      // claimed, so the detail panel's own Escape leaves it open: one press does one thing
      e.preventDefault()
      clearPicked()
    }
    // capture, so this runs before the detail panel's listener on the same window
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [anyPicked, clearPicked])
  const shownUniqueCount = useMemo(() => {
    const seen = new Set<string>()
    for (const e of entries) {
      if (e.kind === 'torrent') seen.add(rowKey(e.torrent))
      else for (const m of e.summary.members) seen.add(rowKey(m))
    }
    return seen.size
  }, [entries])
  const hiddenByFilter = Math.max(0, torrents.length - shownUniqueCount)

  const hasLive = torrents.some((t) => t.state !== 'missing')
  const quota = useQuota(hasLive)
  const syncState = useCloudBackup()
  const account = useAccount()
  const retrying = torrents.filter((t) => t.state === 'retrying').length
  // A grant moves the limit: from 12 GB to 3.97 TB on an 8.03 TB device in Firefox (2026-09-01). `refreshKey` has the reading
  // follow at once, where the poll takes up to 30 seconds.
  const persistence = usePersistentStorage()
  const storage = useStorageUsage(`${torrents.length}:${persistence.refreshKey}`)
  const lowStorage = !!storage && storage.limitBytes - storage.usedBytes < LOW_STORAGE_BYTES

  const relief = storageRelief({
    supported: folderSupported,
    folderName: folder?.name,
    permitted,
    defaultLocation,
  })

  const asksFolder = !!folder && !permitted
  const stored = useStoredKeys(asksFolder)
  // One at a time. The folder new ones go to comes first, also for a torrent that finished and goes there or was never copied,
  // but not while the storage warning is up, which has the same button.
  const waitingFor = (!asksFolder || (stored && !lowStorage)) && torrents.some((t) => {
    const { current, intended } = locationOf(t)
    return current === 'folder'
      || (stored && finished(t) && (intended === 'folder' || (mirrorsToFolder(t, current) && !stored.has(copiedKey(t.infoHash ?? '')))))
  }) ? asks[0] : undefined

  // Choosing a folder from the storage warning also makes it the default: a copy there beside the browser's would write more
  // into the storage that just ran out. Only when a folder was really picked, which `pick` reports.
  const takeRelief = async () => {
    if (relief.kind === 'choose') {
      if (await pickFolder()) chooseDefaultLocation('folder')
      return
    }
    if (relief.kind === 'allow') { await allowFolder(); return }
    // the default is the whole action: the moves run off every state tick, so finished torrents go on the next one
    if (relief.kind === 'move') chooseDefaultLocation('folder')
  }

  const createLabel = intl.formatMessage({ id: 'Create a torrent', defaultMessage: 'Create a torrent' })
  const settingsLabel = intl.formatMessage({ id: 'Settings', defaultMessage: 'Settings' })
  const downLimit = formatLimit(sessionLimits.down, intl)
  const upLimit = formatLimit(sessionLimits.up, intl)
  const downWords = intl.formatMessage({ id: '{limit} down', defaultMessage: '{limit} down' }, { limit: downLimit })
  const upWords = intl.formatMessage({ id: '{limit} up', defaultMessage: '{limit} up' }, { limit: upLimit })

  const target = dropTarget({
    dragging,
    overField: fieldDrag,
    shareOpen: embedOpen && !shareSubject,
  })

  return (
    <div css={style} data-drag={target === 'page' || undefined}>
      {/* here rather than beside the row that asks: it portals to the body, and one instance serves every caller */}
      {confirmElement}
      {/* neither opens inside a row: each sits above all of them, and only one is open at a time */}
      {menu && menuTorrent && shared && (
        <ContextMenu
          groups={[...buildTorrentOptions(menuTorrent, optionActions(menuTorrent, shared.magnet, menu.groupId), optionContext(menuTorrent)), ...rowMenuGroups(rowPlugins, menuTorrent.infoHash)]}
          at={menu.at}
          label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: menuTorrent.name })}
          onClose={() => setMenu(null)}
        />
      )}
      {optionsTorrent && shared && (
        <TorrentOptionsDialog
          title={optionsTorrent.name}
          groups={[...buildTorrentOptions(optionsTorrent, optionActions(optionsTorrent, shared.magnet, optionsTarget?.groupId), optionContext(optionsTorrent)), ...rowMenuGroups(rowPlugins, optionsTorrent.infoHash)]}
          onClose={() => setOptionsTarget(null)}
        />
      )}
      {groupMenu && activeGroupEntry && (activeGroupEntry.summary.members.length === 0 || activeGroupLink) && (
        <ContextMenu
          groups={buildGroupOptions(activeGroupEntry)}
          at={groupMenu.at}
          label={intl.formatMessage({ id: 'Options for {name}', defaultMessage: 'Options for {name}' }, { name: activeGroupEntry.group.name })}
          onClose={() => setGroupMenu(null)}
        />
      )}
      {groupOptionsId && activeGroupEntry && (activeGroupEntry.summary.members.length === 0 || activeGroupLink) && (
        <TorrentOptionsDialog
          title={activeGroupEntry.group.name}
          groups={buildGroupOptions(activeGroupEntry)}
          onClose={() => setGroupOptionsId(null)}
        />
      )}
      <div className="drop"><span>{intl.formatMessage({ id: 'Drop a .torrent or a magnet link to add it', defaultMessage: 'Drop a .torrent or a magnet link to add it' })}</span></div>
      <header data-searching={searching || fieldMenuOpen || undefined} data-folded={folded || undefined}>
        <Link className="logo" to="/" aria-label={WORDMARK}>
          <img src={LOGO} alt="" width={553} height={561}/>
          <span className="wordmark">{WORDMARK}</span>
        </Link>
        <form
          ref={formRef}
          onSubmit={(e) => {
            e.preventDefault()
            if (commitMagnet(input)) setInput('')
          }}
        >
          {/* the drop handlers are on the wrapper, so the whole control is the target. The drop stops here, so `endDrag` clears
              the window's depth count, whose own listener never runs */}
          <div
            className="field"
            data-drop={target === 'field' || undefined}
            data-held={!!input || undefined}
            onDragEnter={() => { if (!storageUnavailable) setFieldDrag(true) }}
            onDragOver={(e) => e.preventDefault()}
            onDragLeave={() => setFieldDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              endDrag()
              if (!storageUnavailable) acceptDrop(e.dataTransfer)
            }}
          >
            {/* drawn over the start of the text, which is all a phone shows of it while it is folded */}
            <Search className="glyph" aria-hidden="true"/>
            <input
              ref={fieldRef}
              value={input}
              // each entry in its own direction, and the placeholder in the page's, which auto with nothing typed is not
              dir={input ? 'auto' : undefined}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setInput('') }}
              placeholder={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
              aria-label={intl.formatMessage({ id: 'Add a magnet link, or search', defaultMessage: 'Add a magnet link, or search' })}
              spellCheck={false}
              disabled={storageUnavailable}
            />

            {input && (
              <button
                className="icon clear"
                type="button"
                onMouseDown={keepFocus}
                {...hint(intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' }))}
                aria-label={intl.formatMessage({ id: 'Clear', defaultMessage: 'Clear' })}
                onClick={() => { setInput(''); fieldRef.current?.focus() }}
              >
                <X/>
              </button>
            )}

            <span className="sep" aria-hidden="true"/>
            <AddFieldButtons text={input} onMouseDown={keepFocus} onMenuOpenChange={setFieldMenuOpen}/>

            <label
              className="icon file-button"
              onMouseDown={keepFocus}
              {...hint(intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' }))}
              aria-label={intl.formatMessage({ id: 'Open a .torrent file', defaultMessage: 'Open a .torrent file' })}
              aria-disabled={storageUnavailable || undefined}
            >
              <FilePlus/>
              <input
                type="file"
                accept=".torrent,application/x-bittorrent"
                multiple
                disabled={storageUnavailable}
                onChange={(e) => {
                  const picked = e.currentTarget.files
                  if (picked?.length) void addTorrentFiles(picked)
                  // cleared so choosing the SAME file again still fires a change event
                  e.currentTarget.value = ''
                }}
              />
            </label>

            {/* disabled on an empty field rather than accepting the click and doing nothing with it */}
            <button
              className="icon go"
              type="submit"
              onMouseDown={keepFocus}
              {...hint(intl.formatMessage({ id: 'Add this magnet link', defaultMessage: 'Add this magnet link' }))}
              aria-label={intl.formatMessage({ id: 'Add', defaultMessage: 'Add' })}
              disabled={storageUnavailable || !adds}
            >
              <Plus/>
            </button>
          </div>
        </form>
        <HeaderButtons/>
        {create.supported && (
          <button
            className="tool create"
            type="button"
            aria-label={createLabel}
            aria-expanded={createOpen}
            {...hint(wordless ? createLabel : null)}
            onClick={() => (createOpen ? closeCreate() : setCreateOpen(true))}
          >
            <SquarePen/>
            <span>{createLabel}</span>
          </button>
        )}
        <Link className="tool settings" to={getRoutePath(Route.SETTINGS)} aria-label={settingsLabel} {...hint(settingsLabel)}><Gear/></Link>
        <AccountWidget onToast={showToast} account={account}/>
      </header>

      {embedOpen && (
        <ShareLinkDialog
          torrent={shareSubject}
          dragging={target === 'share'}
          onMagnet={shareMagnet}
          onFiles={shareFiles}
          onClear={() => setShareSubject(null)}
          onClose={closeEmbed}
          onToast={showToast}
        />
      )}

      {createOpen && (
        <CreateTorrentDialog
          create={create}
          onClose={closeCreate}
          onShare={(subject) => { closeCreate(); openEmbed(subject) }}
          onToast={showToast}
        />
      )}

      {waitingSources.length > 0 && (
        <div className="storage-warning surface" role="status">
          <strong>
            {intl.formatMessage({ id: '{count, plural, one {A torrent you created needs access to its files again} other {{count} torrents you created need access to their files again}}', defaultMessage: '{count, plural, one {A torrent you created needs access to its files again} other {{count} torrents you created need access to their files again}}' }, { count: waitingSources.length })}
          </strong>
          {/* one press per source: `requestPermission` consumes the transient activation, so a loop over several folders prompts
              once and silently fails for the rest */}
          {waitingSources.map(({ entry, name }) => (
            <div className="source" role="group" aria-label={name} key={entry.infoHash}>
              <button
                type="button"
                onClick={() => {
                  void allowSource(entry.infoHash).then((ok) => {
                    if (ok) showToast(intl.formatMessage({ id: 'Sharing {name} again', defaultMessage: 'Sharing {name} again' }, { name: entry.name ?? name }))
                    else showToast(intl.formatMessage({ id: 'Ripple still cannot read {name}', defaultMessage: 'Ripple still cannot read {name}' }, { name }))
                  })
                }}
              >
                {intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name })}
              </button>
              {/* no row carries it, so this is the only way out once its files are gone */}
              <button type="button" onClick={() => { void onRemove(ghostToTorrent(entry)) }}>
                {intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' })}
              </button>
            </div>
          ))}
        </div>
      )}

      {waitingFor && (
        <div className="storage-warning surface" role="status">
          <strong>{intl.formatMessage({ id: 'Waiting for access to {folder}', defaultMessage: 'Waiting for access to {folder}' }, { folder: waitingFor.name })}</strong>
          <button type="button" onClick={() => { void allowFolder(waitingFor) }}>{intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name: waitingFor.name })}</button>
        </div>
      )}

      {storageUnavailable && (
        <div className="storage-warning surface" role="alert">
          <strong>{intl.formatMessage({ id: 'Ripple can\'t run in this window', defaultMessage: 'Ripple can\'t run in this window' })}</strong>
          <span>{intl.formatMessage({ id: 'Open Ripple in a normal window, with site storage allowed.', defaultMessage: 'Open Ripple in a normal window, with site storage allowed.' })}</span>
        </div>
      )}

      {workerError && (
        <div className="storage-warning surface" role="alert">
          <strong>{intl.formatMessage({ id: 'The download engine stopped', defaultMessage: 'The download engine stopped' })}</strong>
          <button onClick={() => window.location.reload()}>{intl.formatMessage({ id: 'Reload', defaultMessage: 'Reload' })}</button>
        </div>
      )}

      {offline && !storageUnavailable && !workerError && (
        <div className="storage-warning surface offline" role="status">
          <strong>{intl.formatMessage({ id: 'You\'re offline', defaultMessage: 'You\'re offline' })}</strong>
        </div>
      )}

      {!offline && retrying > 0 && !workerError && (
        <div className="storage-warning surface offline" role="status">
          <strong>{intl.formatMessage({ id: '{count, plural, one {A download hit a problem, retrying} other {{count} downloads hit a problem, retrying}}', defaultMessage: '{count, plural, one {A download hit a problem, retrying} other {{count} downloads hit a problem, retrying}}' }, { count: retrying })}</strong>
        </div>
      )}

      {storage && lowStorage && !storageUnavailable && (
        <StorageWarning
          storage={storage}
          relief={relief}
          onAct={() => void takeRelief()}
          persist={persistence}
          onAskPersist={() => void persistence.request()}
        />
      )}

      {/* before the first torrent too, for the VPN's switch: one more header item would put the header on two rows at the
          commonest laptop widths */}
      {(torrents.length > 0 || vpnOffAvailable()) && (
        <section className="stats surface">
          <div className="readouts">
            {torrents.length > 0 && (
              <ReadoutLine>
                <SpeedStat dir="down" big bps={totalDown} room={speedRoom} label={intl.formatMessage({ id: 'Download#a speed', defaultMessage: 'Download', description: 'a speed' })}/>
                <SpeedStat dir="up" bps={totalUp} room={speedRoom} label={intl.formatMessage({ id: 'Upload#a speed', defaultMessage: 'Upload', description: 'a speed' })}/>
                {/* its direction has to be said: `history` samples download alone, so a library that only seeds shows a flat 0 */}
                <div className="stat rate">
                  <label>{intl.formatMessage({ id: 'Peak down', defaultMessage: 'Peak down' })}</label>
                  <strong data-room={speedRoom}>{speed(peak)}</strong>
                </div>
              </ReadoutLine>
            )}
            {/* the VPN's switch first, so it is never past the end of a line that scrolls */}
            <ReadoutLine>
              <VpnSwitch reachable={reachable} transport={transport} quota={quota}/>
              {torrents.length > 0 && (
                <>
                  {/* with the VPN off nothing passes through the relay, so nobody can dial in through it, and the DHT is off */}
                  {transport !== 'direct' && <ConnectionStat reachable={reachable} inboundNow={inboundNow} account={account}/>}
                  {transport !== 'direct' && dhtNodes !== null && <DhtStat nodes={dhtNodes}/>}
                  {storage && <StorageStat storage={storage} low={lowStorage}/>}
                  {quota && <QuotaStat quota={quota}/>}
                  <SyncStat state={syncState}/>
                </>
              )}
            </ReadoutLine>
          </div>
          {torrents.length > 0 && <SpeedGraph history={history}/>}
        </section>
      )}

      {torrents.length > 0 && <ListToolbar {...toolbar}/>}

      <main {...interaction}>
        {sampleOffered && torrents.length === 0 && <SampleOffer onAnswer={answerSample}/>}
        {torrents.length === 0
          ? (
            <div className="empty">
              <h1>{intl.formatMessage({ id: 'Download. Stream.', defaultMessage: 'Download. Stream.' })}<br/><em>{intl.formatMessage({ id: 'In your browser.', defaultMessage: 'In your browser.' })}</em></h1>
              <div className="hints">
                <span>{intl.formatMessage({ id: 'Paste a magnet link above', defaultMessage: 'Paste a magnet link above' })}</span>
                <span>{intl.formatMessage({ id: 'Or drop a magnet or a .torrent anywhere', defaultMessage: 'Or drop a magnet or a .torrent anywhere' })}</span>
              </div>
            </div>
          )
          : entries.length === 0
            ? (
              // Not while a row is starting before the engine's first report: a remembered filter would read empty for a second
              // after every reload. A row still starting after that report may never start, and must not blank the list.
              (reachable || !torrents.some((t) => t.state === 'starting')) && <div className="empty">
                {intl.formatMessage({ id: 'Nothing matches this filter.', defaultMessage: 'Nothing matches this filter.' })}
                <div className="hints">
                  <button type="button" className="link" onClick={showAll}>
                    {intl.formatMessage({ id: 'Show everything', defaultMessage: 'Show everything' })}
                  </button>
                </div>
              </div>
            )
          : listView === 'table'
            ? (
              <TorrentTable
                entries={entries}
                expandedGroups={effectiveExpanded}
                groupIcons={groupIconMap}
                onToggleExpand={onToggleExpand}
                onGroupOptions={onGroupOptions}
                transport={transport}
                sortKey={listSort.key} sortDir={listSort.dir} onSort={chooseSort}
                selectedKey={selectedKey}
                onSelect={onSelect}
                onOptions={onOptions}
                picked={bulk.picked}
                onPick={bulk.toggle}
                draggingKey={draggingKey}
                dropIndicator={dropIndicator}
                dragActions={dragActions}
              />
            )
            : (
              <CardList
                groups={entryGroups}
                collapsed={collapsed}
                onToggleGroup={search ? foldInSearch : toggleGroup}
                row={(entry) => {
                  const renderRow = (t: Torrent, key: string, dragKey: string, parentGroupId?: string) => (
                    <TorrentRow
                      key={key}
                      t={t}
                      // its own alone: the whole map would have each chunk of one save redraw every row
                      saving={saving[rowSavingKey(t)]}
                      onToggle={onToggle}
                      onSave={onSave}
                      onSaveZip={onSaveZip}
                      onStart={onStart}
                      onOptions={onOptions}
                      selected={rowKey(t) === selectedKey}
                      onSelect={onSelect}
                      checked={!!t.infoHash && bulk.picked.has(t.infoHash)}
                      onPick={bulk.toggle}
                      savedToUserStorage={inFolder(t)}
                      rates={rowRates[t.id]}
                      transport={transport}
                      dragKey={dragKey}
                      parentGroupId={parentGroupId}
                      dropPlace={dropIndicator?.targetKey === dragKey ? dropIndicator.place : undefined}
                      isDragging={draggingKey === dragKey}
                      dragActions={dragActions}
                    />
                  )
                  if (entry.kind === 'torrent') return renderRow(entry.torrent, entry.torrent.id, entry.key)
                  const { group: g, summary } = entry
                  const expanded = effectiveExpanded.has(g.id)
                  return (
                    <GroupRow
                      key={entry.key}
                      group={g}
                      summary={summary}
                      icon={groupIconMap.get(g.id) ?? DEFAULT_ICON}
                      expanded={expanded}
                      onToggleExpand={onToggleExpand}
                      onStartMany={startRows}
                      onOptions={onGroupOptions}
                      dropPlace={dropIndicator?.targetKey === entry.key ? dropIndicator.place : undefined}
                      isDragging={draggingKey === entry.key}
                      dragActions={dragActions}
                    >
                      {expanded && summary.members.map((m) => renderRow(m, `group:${g.id}:${m.id}`, `child:${g.id}:${rowKey(m)}`, g.id))}
                    </GroupRow>
                  )
                }}
              />
            )}
        {/* said, since a remembered filter outlives its session and would leave a library missing torrents without a word */}
        {/* not while the list is empty: the empty state above offers the same way back */}
        {hiddenByFilter > 0 && entries.length > 0 && (
          <div className="hidden-note" role="status">
            {intl.formatMessage({ id: '{count, plural, one {{count} torrent hidden} other {{count} torrents hidden}}', defaultMessage: '{count, plural, one {{count} torrent hidden} other {{count} torrents hidden}}' }, { count: hiddenByFilter })}
            <button type="button" className="link" onClick={showAll}>{intl.formatMessage({ id: 'Show#verb', defaultMessage: 'Show', description: 'verb' })}</button>
          </div>
        )}
      </main>

      {anyPicked && (
        <BulkBar
          count={bulk.rows.length}
          infoHashes={pickedHashes()}
          canPause={toPause(bulk.rows).length > 0}
          canResume={toResume(bulk.rows).length > 0}
          finished={bulk.rows.every(finished)}
          canDownload={toStart(bulk.rows).length > 0}
          onDownload={startPicked}
          onCopyMagnets={pickedMagnets ? () => copyPicked(pickedMagnets) : undefined}
          groups={holding(bulk.rows.map((t) => t.infoHash))}
          onGroup={(id, put) => { const g = groups?.find((one) => one.id === id); if (g) putIn(g, pickedHashes(), put) }}
          onNewGroup={() => newGroup(pickedHashes)}
          onPause={pausePicked}
          onResume={resumePicked}
          onRemove={() => { void removePicked() }}
          onClear={bulk.clear}
        />
      )}

      {selectedTorrent && (
        <TorrentDetailDock
          t={selectedTorrent}
          handle={Number.isFinite(Number(selectedTorrent.id)) ? Number(selectedTorrent.id) : null}
          saving={dockSaving}
          onSave={(i) => onSave(selectedTorrent, i)}
          onDelete={(f, bytes) => onDeleteFile(selectedTorrent, f, bytes)}
          onClose={() => setSelectedKey(null)}
        />
      )}

      {pendingAdd && (
        <AddTorrentDialog
          key={pendingAdd.infoHash}
          name={pendingAdd.name}
          from={pendingAdd.from}
          external={pendingAdd.external}
          files={pendingFiles}
          choices={chosen}
          onChoices={setChoices}
          folderName={folder?.name}
          folderReady={!!folder && permitted}
          storage={storage}
          persist={persistence}
          onAskPersist={() => void persistence.request()}
          onConfirm={confirmAdd}
          onCancel={cancelAdd}
          // offered for the person's OWN adds only: no setting may silence the consent step for links from anywhere
          onNeverAsk={pendingAdd.external ? undefined : () => {
            chooseAddDialog(false)
            // the setting is for their own adds, so a waiting link is still asked about
            for (const next of addQueue.current.splice(0)) {
              if (next.external) addQueue.current.push(next)
              else if (!('infoHash' in next)) addMagnet(next.magnet)
              else if (next.bytes) addTorrentFile(next.bytes, { savePath: savePathFor(next.infoHash) })
            }
          }}
        />
      )}

      {naming && (
        <GroupNameDialog
          title={naming.title}
          groupId={naming.groupId}
          name={naming.name}
          icon={naming.icon}
          onCancel={() => setNaming(null)}
          onSave={(result) => { setNaming(null); naming.save(result) }}
        />
      )}

      {received && (
        <GroupLinkDialog
          name={received.name}
          count={received.torrents.length}
          onCancel={() => setReceived(null)}
          onAdd={() => addReceived(received)}
        />
      )}

      {rateEdit && (rateEdit.scope === 'session' || rateEditTorrent) && (
        <RateLimitDialog
          title={rateEdit.direction === 'down'
            ? (rateEdit.scope === 'session' ? intl.formatMessage({ id: 'Total download rate limit', defaultMessage: 'Total download rate limit' }) : intl.formatMessage({ id: 'Download rate limit', defaultMessage: 'Download rate limit' }))
            : (rateEdit.scope === 'session' ? intl.formatMessage({ id: 'Total upload rate limit', defaultMessage: 'Total upload rate limit' }) : intl.formatMessage({ id: 'Upload rate limit', defaultMessage: 'Upload rate limit' }))}
          subject={rateEdit.scope === 'session'
            ? intl.formatMessage({ id: 'All torrents', defaultMessage: 'All torrents' })
            : rateEditTorrent?.name}
          value={rateEdit.scope === 'session'
            ? (rateEdit.direction === 'down' ? sessionLimits.down : sessionLimits.up)
            : (rateEdit.direction === 'down' ? rateEditTorrent?.downloadLimit : rateEditTorrent?.uploadLimit)}
          // only for a torrent, whose own limit cannot lift the session's
          note={rateEdit.scope === 'session'
            ? null
            : limitNote(
              rateEdit.direction === 'down' ? rateEditTorrent?.downloadLimit : rateEditTorrent?.uploadLimit,
              rateEdit.direction === 'down' ? sessionLimits.down : sessionLimits.up,
              intl,
            )}
          onCancel={() => setRateEdit(null)}
          onApply={applyRateEdit}
        />
      )}

      <footer>
        <a href="https://fkn.app" target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Powered by FKN', defaultMessage: 'Powered by FKN' })}</a>
        <Link to="/legal">{intl.formatMessage({ id: 'Legal', defaultMessage: 'Legal' })}</Link>
        <Link to="/privacy">{intl.formatMessage({ id: 'Privacy', defaultMessage: 'Privacy' })}</Link>
        <span className="source">
          <a className="github" href={REPOSITORY} target="_blank" rel="noreferrer" aria-label={GITHUB} {...hint(GITHUB)}>
            <Github size={16} aria-hidden="true"/>
          </a>
          <a
            className="build"
            href={`${REPOSITORY}/commit/${__COMMIT_HASH__}`}
            target="_blank"
            rel="noreferrer"
            {...hint(intl.formatMessage({ id: 'commit {hash}', defaultMessage: 'commit {hash}' }, { hash: __COMMIT_HASH__ }))}
          >
            {BUILD}
          </a>
        </span>
        <div className="controls">
          <div className="folder">
            <span>{intl.formatMessage({ id: 'Speed', defaultMessage: 'Speed' })}</span>
            <button
              className={sessionLimits.down > 0 ? 'on' : undefined}
              aria-label={downWords}
              data-arrow={intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: downLimit })}
              onClick={() => setRateEdit({ scope: 'session', direction: 'down' })}
            >
              <span>{downWords}</span>
            </button>
            <button
              className={sessionLimits.up > 0 ? 'on' : undefined}
              aria-label={upWords}
              data-arrow={intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: upLimit })}
              onClick={() => setRateEdit({ scope: 'session', direction: 'up' })}
            >
              <span>{upWords}</span>
            </button>
          </div>
        </div>
      </footer>

      {toast && createPortal(<div role="status" className="toast" css={toastStyle}>{toast}</div>, document.body)}
    </div>
  )
}

export default Home
