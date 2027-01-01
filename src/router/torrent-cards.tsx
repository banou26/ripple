import type { Torrent } from '../torrent/types'
import { memo, useMemo, type ReactNode } from 'react'
import { useIntl, type IntlShape } from 'react-intl'
import { Link } from 'react-router-dom'
import type { EngineTransport } from '../torrent/vpn-config'
import { ChevronDown, ChevronRight, CircleDashed, CirclePlay, Clock, Download, Ellipsis, Folder, Pause, Play, Square } from 'lucide-react'
import { formatLimit, isLimit, lowLimitWarning } from '../torrent/rate-limits'
import { watchHref } from '../torrent/watch'
import { useThumbnail } from '../torrent/use-thumbnails'
import { getHumanReadableByteString, writePercent } from '../utils/bytes'
import { fmtEta, formatDuration } from '../torrent/uptime'
import { hint } from '../components/hint'
import { finished, isIncomplete, onlyChosenFile, stopped } from '../torrent/types'
import { noPeersLine } from '../torrent/no-peers'
import { unavailableLine } from '../torrent/unavailable'
import type { MenuPosition } from '../components/menu'
import { FileGlyph } from './file-glyph'
import { DriveMark } from './drive'
import { STATE_LABEL, chosenBytes, retryLine, speed, withWhole } from './torrent-format'
import { ROW_HISTORY } from './use-rates'
import { rowDragAttrs, type DragPayload, type DropPlace, type RowDragActions } from './list-drag'
import { RowCheck, rowClicks } from '../components/bulk-actions'
import { GroupPoster } from '../components/group-icon'
import { pickable } from './bulk-selection'
import type { TorrentGroup } from '../torrent/groups'
import type { GroupIcon } from '../torrent/group-appearance'
import { rowKey, type GroupSummary } from '../torrent/group-rows'
import { GROUP_LABEL, INCOMPLETE_HINT, NO_COLLAPSED, TEMPORARY_HINT, reclaimable } from '../torrent/list-view'
import type { CardGroup, ListGroup } from '../torrent/list-view'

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
export const savingKey = (t: Torrent, fileIndex: number) => `${rowKey(t)}:${fileIndex}`

export const rowSavingKey = (t: Torrent) => savingKey(t, onlyChosenFile(t)?.index ?? -1)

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

// What a row goes through by itself: in the room of the widest a badge keeps its width, and the buttons beside it their place
const RUNNING = ['queued', 'checking', 'downloading', 'paused', 'seeding', 'completed'] as const

const Badge = ({ state }: { state: Torrent['state'] }) => {
  const intl = useIntl()
  return (
    <span className={`badge ${state}`}>
      <span data-room={RUNNING.map((one) => intl.formatMessage(STATE_LABEL[one])).join('\n')}>{intl.formatMessage(STATE_LABEL[state])}</span>
    </span>
  )
}

const Percent = ({ progress }: { progress: number }) => (
  <span className="pct" data-room={writePercent(1, 1)}>{writePercent(progress, progress < 1 ? 1 : 0)}</span>
)

/** No controls: this row's id gives no engine handle, so any command from it would name no torrent. */
const StartingRow = ({ t, poster, selected, onSelect, onPick }: Pick<RowProps, 't' | 'selected' | 'onSelect' | 'onPick'> & { poster: string | null }) => {
  const intl = useIntl()
  return (
    <div
      className={'torrent surface starting' + (selected ? ' selected' : '')}
      data-state={t.state}
      aria-current={selected || undefined}
      {...rowClicks((shift) => onPick(t, shift), () => onSelect(t))}
    >
      <Poster url={poster} t={t}/>
      <div className="content">
        <div className="main">
          <div className="body">
            <div className="title"><Name name={t.name}/></div>
            <div className="meta"><span>{intl.formatMessage({ id: 'Connecting', defaultMessage: 'Connecting' })}</span></div>
          </div>
          <div className="side">
            <Badge state={t.state}/>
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
            <Badge state={t.state}/>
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
export const WIDEST_SPEEDS = [999.9, 999.9e3, 999.9e6, 999.95e6, 9.99e9]
const WIDEST_SIZES = [999.9, 999.9e3, 999.9e6, 999.99e9, 999.99e12]
const WIDEST_TIMES = [59, 3599, 3_599_940]
// The longest digit count for each plural form in the catalogues. In Arabic, one peer can be wider than 999.
const WIDEST_PEERS = [0, 1, 2, 101, 103, 999]

/** One per line, as data-room takes them. */
export const room = (write: (figure: number) => string, figures: number[]) => figures.map(write).join('\n')

/** `chosen` is the size of the chosen files where some are left out, whose total then carries the whole `size` in brackets. */
const rowFigures = (intl: IntlShape, size: number, chosen?: number) => {
  const whole = getHumanReadableByteString(size, true)
  const total = chosen === undefined ? whole : withWhole(intl, getHumanReadableByteString(chosen, true), whole)
  const pair = (done: number) => intl.formatMessage({ id: '{done} / {total}', defaultMessage: '{done} / {total}' }, { done: getHumanReadableByteString(done, true), total })
  const down = (bps: number) => intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: speed(bps) })
  const up = (bps: number) => intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: speed(bps) })
  const peers = (count: number) => intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count })
  const left = (eta: string) => intl.formatMessage({ id: '{eta} left', defaultMessage: '{eta} left' }, { eta })
  return {
    pair, down, up, peers, left,
    rooms: {
      pair: room(pair, WIDEST_SIZES),
      down: room(down, WIDEST_SPEEDS),
      up: room(up, WIDEST_SPEEDS),
      peers: room(peers, WIDEST_PEERS),
      left: room((seconds) => left(fmtEta(seconds)), WIDEST_TIMES),
    },
  }
}
type Figures = ReturnType<typeof rowFigures>

const Speeds = ({ figures, down, up, peers }: { figures: Figures, down: number, up: number, peers: number }) => (
  <>
    <span className={'rate down' + (down > 0 ? ' live' : '')} data-room={figures.rooms.down}>{figures.down(down)}</span>
    <span className={'rate up' + (up > 0 ? ' live' : '')} data-room={figures.rooms.up}>{figures.up(up)}</span>
    <span className="peers" data-room={figures.rooms.peers}>{figures.peers(peers)}</span>
  </>
)

/** Drawn with no `eta` too: a line that comes and goes moves the buttons under it. */
const TimeLeft = ({ figures, eta }: { figures: Figures, eta: string | null }) => (
  <span data-room={figures.rooms.left}>{eta && figures.left(eta)}</span>
)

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
  if (t.state === 'starting') return <StartingRow t={t} poster={poster} selected={selected} onSelect={onSelect} onPick={onPick}/>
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
              <DriveMark t={t}/>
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
              <Speeds figures={figures} down={t.down} up={t.up} peers={t.peers}/>
              {isFinished && (t.stats?.seedingSeconds ?? 0) > 0 && (
                <span className="seeded">
                  {intl.formatMessage({ id: 'seeded for {duration}', defaultMessage: 'seeded for {duration}' }, { duration: formatDuration(t.stats?.seedingSeconds ?? 0) })}
                </span>
              )}
              {/* its own limit only: the session's is in the footer */}
              {isLimit(t.downloadLimit) && t.downloadLimit > 0 && (() => {
                const warning = lowLimitWarning(t.downloadLimit, 'down', intl)
                return (
                  <span className={warning ? 'limit low' : 'limit'} {...hint(warning)}>
                    {intl.formatMessage({ id: '↓ max {limit}', defaultMessage: '↓ max {limit}' }, { limit: formatLimit(t.downloadLimit, intl) })}
                  </span>
                )
              })()}
              {isLimit(t.uploadLimit) && t.uploadLimit > 0 && (() => {
                const warning = lowLimitWarning(t.uploadLimit, 'up', intl)
                return (
                  <span className={warning ? 'limit low' : 'limit'} {...hint(warning)}>
                    {intl.formatMessage({ id: '↑ max {limit}', defaultMessage: '↑ max {limit}' }, { limit: formatLimit(t.uploadLimit, intl) })}
                  </span>
                )
              })()}
              {/* with the VPN off alone: behind the relay, a download with nobody is retried from 2 minutes in, and that line says
                  so */}
              {t.retry
                ? <span className="retry">{retryLine(t, t.retry)}</span>
                : t.unavailable
                  ? <span className="unavailable" role="status">{unavailableLine()}</span>
                  : t.noPeers && transport === 'direct'
                    ? <span className="retry">{noPeersLine(transport)}</span>
                    : !isFinished && <TimeLeft figures={figures} eta={t.state === 'downloading' && t.eta !== '-' ? t.eta : null}/>}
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
            <Badge state={t.state}/>
            <Percent progress={t.progress}/>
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
              <button
                onClick={() => onToggle(t)}
                disabled={t.state === 'checking'}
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

export const GroupRow = ({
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
  const figures = useMemo(() => rowFigures(intl, summary.size), [intl, summary.size])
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
                    <Speeds figures={figures} down={summary.down} up={summary.up} peers={summary.peers}/>
                    {!finished(summary) && (
                      <TimeLeft figures={figures} eta={summary.state === 'downloading' && summary.etaSeconds !== undefined ? formatDuration(summary.etaSeconds) : null}/>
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
              <Badge state={summary.state}/>
              {summary.count > 0 && <Percent progress={summary.progress}/>}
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

/** Headings and cards are siblings in one list, so a card that changes group is moved rather than mounted again. */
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
