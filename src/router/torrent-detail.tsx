import type { Torrent, TorrentFile, TorrentStats } from '../torrent/types'
import type { NntpServerConfig, PeerInfo, TrackerInfo, WebSeedInfo } from '../torrent/worker'
import type { PieceBitfield } from 'libtorrent-wasm'

import { css } from '@emotion/react'

import {
  BORDER, BORDER_INTERACTIVE, BORDER_STRONG, CONTROL_ACTIVE_BG, CONTROL_BG, CONTROL_HOVER_BG, DANGER, ELEVATED_BG,
  EMPHASIS, FOCUS_RING, OK, SUNKEN_BG, TEXT, TEXT_MUTED, WARN,
} from '../theme'
import { Children, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { defineMessages, useIntl, type IntlShape } from 'react-intl'

import { PEER_FLAG, PEER_SOURCE } from 'libtorrent-wasm'

import { isInbound, peerTransport } from '../torrent/inbound'

import { getTorrentClient } from '../torrent/client'
import { DriveFileButton } from './drive'
import { isGrantedSavePath } from '../torrent/hybrid-storage'
import {
  DEFAULT_DOCK_HEIGHT, DOCK_HEIGHT_KEY, MAX_DOCK_HEIGHT, MIN_DOCK_HEIGHT, clampDockHeight,
  onSettingApplied, setSetting,
} from '../torrent/settings-sync'
import { useTorrentDetail } from '../torrent/use-torrent-detail'
import { unitLocale } from '../i18n/languages'
import { getHumanReadableByteString, numberFormat, writePercent } from '../utils/bytes'
import { writeDuration } from '../torrent/uptime'
import { speed } from './torrent-format'
import { contentFiles } from '../torrent/types'
import { hasPiece, heldBytes, heldShare } from '../torrent/downloaded-ranges'
import { reclaimable } from '../torrent/list-view'
import { ownPieces } from '../torrent/piece-plan'
import { hexInfoHash } from '../torrent/magnet'
import { Blocks } from '../components/blocks'
import { hint, typedHint } from '../components/hint'
import { useBack } from '../components/use-back'
import { unavailableLine } from '../torrent/unavailable'
import { DetailButtons, FileButtons } from '../plugins/plugin-buttons'
import { PeerGlobe } from './peer-globe'

const TABS = ['general', 'files', 'peers', 'trackers'] as const
type Tab = (typeof TABS)[number]

const TAB_LABEL = defineMessages<Tab>({
  general: { id: 'General', defaultMessage: 'General' },
  files: { id: 'Content', defaultMessage: 'Content' },
  peers: { id: 'Peers', defaultMessage: 'Peers' },
  trackers: { id: 'Trackers', defaultMessage: 'Trackers' },
})

const UNKNOWN = '-'

const bytes = (n: number) => getHumanReadableByteString(n, true)
// both round by toFixed first: Intl reads 0.285 as written and rounds it up, toFixed down
const pct = (fraction: number) => {
  const digits = fraction > 0 && fraction < 0.01 ? 2 : 0
  return writePercent(Number((fraction * 100).toFixed(digits)) / 100, digits)
}
const twoPlaces = (n: number) => numberFormat(unitLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false })
  .format(Number(n.toFixed(2)))

const splitPath = (path: string): [string, string] => {
  const cut = path.lastIndexOf('/')
  return cut < 0 ? ['', path] : [path.slice(0, cut + 1), path.slice(cut + 1)]
}

const seconds = (s: number): string => {
  if (s < 0) return UNKNOWN
  if (s < 60) return writeDuration({ seconds: s })
  if (s < 3600) return writeDuration({ minutes: Math.round(s / 60) })
  if (s < 86_400) return writeDuration({ hours: Math.floor(s / 3600), minutes: Math.round((s % 3600) / 60) })
  return writeDuration({ days: Math.floor(s / 86_400), hours: Math.round((s % 86_400) / 3600) })
}

/** Unix SECONDS, where 0 means it has not happened. */
const when = (unixSeconds: number, intl: IntlShape): string => unixSeconds > 0
  ? intl.formatDate(unixSeconds * 1000, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
  : intl.formatMessage({ id: 'Not yet', defaultMessage: 'Not yet' })

const ratio = (s: TorrentStats): string => {
  if (s.allTimeDownload === 0) return s.allTimeUpload > 0 ? '∞' : twoPlaces(0)
  return twoPlaces(s.allTimeUpload / s.allTimeDownload)
}

const Fact = ({ label, value, mono, children }: { label: string, value: React.ReactNode, mono?: boolean, children?: React.ReactNode }) => (
  <div className={Children.toArray(children).length ? 'fact has-bar' : 'fact'}>
    <label>{label}</label>
    <span className={mono ? 'mono' : undefined}>{value}</span>
    {children}
  </div>
)

/** One column per device pixel, each as bright as `shade` (0 to 1) of the pieces it covers. */
const PieceColumns = ({ pieces, shade, label }: { pieces: number, shade: (from: number, to: number) => number, label?: string }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context) return
    const width = canvas.width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio))
    canvas.height = 1
    context.fillStyle = EMPHASIS
    for (let x = 0; x < width; x++) {
      const from = Math.floor(x * pieces / width)
      context.globalAlpha = shade(from, Math.max(from + 1, Math.floor((x + 1) * pieces / width)))
      context.fillRect(x, 0, 1, 1)
    }
  })
  return <canvas ref={ref} aria-hidden="true" {...hint(label)}/>
}

const PiecesBar = ({ bitfield }: { bitfield: PieceBitfield }) => (
  <PieceColumns
    pieces={bitfield.numPieces}
    shade={(from, to) => {
      let held = 0
      for (let p = from; p < to; p++) if (hasPiece(bitfield, p)) held++
      return held / (to - from)
    }}
  />
)

/** Each column shows its scarcest piece: held by none, one, or two and more of the connected peers. */
const AvailabilityBar = ({ counts }: { counts: Uint16Array }) => {
  const intl = useIntl()
  return (
    <PieceColumns
      pieces={counts.length}
      shade={(from, to) => counts.subarray(from, to).reduce((fewest, count) => Math.min(fewest, count), 2) / 2}
      label={intl.formatMessage({ id: 'Availability', defaultMessage: 'Availability' })}
    />
  )
}

const General = ({ t, storageBytes, availability }: { t: Torrent, storageBytes?: number, availability?: Uint16Array }) => {
  const intl = useIntl()
  const s = t.stats
  const withSession = (total: string, session: string) =>
    intl.formatMessage({ id: '{total} ({session} this session)', defaultMessage: '{total} ({session} this session)' }, { total, session })
  // the engine counts a connected seed as a peer too, a tracker does not, and one without the torrent answers 0 and 0
  const downloaders = t.peers - t.seeds
  // a seed and a peer are each their own message, as a word for connected agrees with either in some languages
  const seeds = s && (s.swarmSeeds >= 0
    ? intl.formatMessage({ id: '{count, plural, one {{count} connected of {known} known} other {{count} connected of {known} known}}#seeds', defaultMessage: '{count, plural, one {{count} connected of {known} known} other {{count} connected of {known} known}}', description: 'seeds' }, { count: t.seeds, known: Math.max(s.swarmSeeds, t.seeds) })
    : intl.formatMessage({ id: '{count, plural, one {{count} connected} other {{count} connected}}#seeds', defaultMessage: '{count, plural, one {{count} connected} other {{count} connected}}', description: 'seeds' }, { count: t.seeds }))
  const peers = s && (s.swarmPeers >= 0
    ? intl.formatMessage({ id: '{count, plural, one {{count} connected of {known} known} other {{count} connected of {known} known}}#peers', defaultMessage: '{count, plural, one {{count} connected of {known} known} other {{count} connected of {known} known}}', description: 'peers' }, { count: downloaders, known: Math.max(s.swarmPeers, downloaders) })
    : intl.formatMessage({ id: '{count, plural, one {{count} connected} other {{count} connected}}#peers', defaultMessage: '{count, plural, one {{count} connected} other {{count} connected}}', description: 'peers' }, { count: downloaders }))
  return (
    <div className="general">
      <section>
        <h3>{intl.formatMessage({ id: 'Transfer', defaultMessage: 'Transfer' })}</h3>
        <div className="facts">
          {/* the all-time figure, then this session's: a total alone cannot say whether anything happens now */}
          <Fact label={intl.formatMessage({ id: 'Time active', defaultMessage: 'Time active' })} value={s ? withSession(seconds(s.activeSeconds), seconds(s.sessionActiveSeconds)) : UNKNOWN}/>
          <Fact label={intl.formatMessage({ id: 'Time left', defaultMessage: 'Time left' })} value={t.state === 'downloading' && t.eta !== '-' ? t.eta : UNKNOWN}/>
          <Fact
            label={intl.formatMessage({ id: 'Connections', defaultMessage: 'Connections' })}
            value={s ? (s.connectionsLimit > 0 ? intl.formatMessage({ id: '{count} of {limit}', defaultMessage: '{count} of {limit}' }, { count: s.numConnections, limit: s.connectionsLimit }) : String(s.numConnections)) : UNKNOWN}
          />
          {/* all-time, not this session: a ratio from session figures is wrong for anything ever restarted */}
          <Fact label={intl.formatMessage({ id: 'Downloaded', defaultMessage: 'Downloaded' })} value={s ? withSession(bytes(s.allTimeDownload), bytes(s.sessionDownload)) : bytes(t.downloaded)}/>
          <Fact label={intl.formatMessage({ id: 'Uploaded', defaultMessage: 'Uploaded' })} value={s ? withSession(bytes(s.allTimeUpload), bytes(s.sessionUpload)) : UNKNOWN}/>
          <Fact label={intl.formatMessage({ id: 'Seeds', defaultMessage: 'Seeds' })} value={seeds || String(t.seeds)}/>
          <Fact label={intl.formatMessage({ id: 'Download speed', defaultMessage: 'Download speed' })} value={speed(t.down)}/>
          <Fact label={intl.formatMessage({ id: 'Upload speed', defaultMessage: 'Upload speed' })} value={speed(t.up)}/>
          <Fact label={intl.formatMessage({ id: 'Peers', defaultMessage: 'Peers' })} value={peers || String(downloaders)}/>
          <Fact label={intl.formatMessage({ id: 'Share ratio', defaultMessage: 'Share ratio' })} value={s ? ratio(s) : UNKNOWN}/>
          {/* hash failures plus bytes that arrived after we already had them */}
          <Fact label={intl.formatMessage({ id: 'Wasted', defaultMessage: 'Wasted' })} value={s ? bytes(s.wasted) : UNKNOWN}/>
          <Fact
            label={intl.formatMessage({ id: 'Remaining', defaultMessage: 'Remaining' })}
            value={!s ? UNKNOWN : s.remaining === 0 ? intl.formatMessage({ id: 'Nothing', defaultMessage: 'Nothing' }) : bytes(s.remaining)}
          />
          <Fact label={intl.formatMessage({ id: 'Seeding for', defaultMessage: 'Seeding for' })} value={s ? withSession(seconds(s.seedingSeconds), seconds(s.sessionSeedingSeconds)) : UNKNOWN}/>
          {/* below 1, no combination of the connected peers holds a whole copy; negative is libtorrent's "not known yet" */}
          <Fact label={intl.formatMessage({ id: 'Availability', defaultMessage: 'Availability' })} value={s && s.availability >= 0 ? twoPlaces(s.availability) : UNKNOWN}>
            {t.unavailable && <div className="unavailable-note" role="status">{unavailableLine()}</div>}
          </Fact>
          <Fact
            label={intl.formatMessage({ id: 'Inbound peers', defaultMessage: 'Inbound peers' })}
            value={s ? (s.hadIncoming ? intl.formatMessage({ id: 'Yes', defaultMessage: 'Yes' }) : intl.formatMessage({ id: 'None yet', defaultMessage: 'None yet' })) : UNKNOWN}
          />
        </div>
      </section>
      <section>
        <h3>{intl.formatMessage({ id: 'Information', defaultMessage: 'Information' })}</h3>
        <div className="facts">
          <Fact label={intl.formatMessage({ id: 'Total size', defaultMessage: 'Total size' })} value={bytes(t.size)}/>
          {/* held with a dash until the first measure lands, so the facts after it do not move */}
          {s && !isGrantedSavePath(s.savePath) && (
            <Fact label={intl.formatMessage({ id: 'Browser storage', defaultMessage: 'Browser storage' })} value={storageBytes === undefined ? UNKNOWN : bytes(storageBytes)}/>
          )}
          <Fact
            label={intl.formatMessage({ id: 'Pieces', defaultMessage: 'Pieces' })}
            value={s && s.numPieces
              ? intl.formatMessage({ id: '{count} x {size} (have {have})', defaultMessage: '{count} x {size} (have {have})' }, { count: s.numPieces, size: bytes(s.pieceLength), have: s.numPiecesHave })
              : UNKNOWN}
          >
            {!!t.bitfield?.numPieces && <PiecesBar bitfield={t.bitfield}/>}
            {!!availability?.length && <AvailabilityBar counts={availability}/>}
          </Fact>
          <Fact label={intl.formatMessage({ id: 'Progress', defaultMessage: 'Progress' })} value={pct(t.progress)}/>
          <Fact label={intl.formatMessage({ id: 'Added on', defaultMessage: 'Added on' })} value={t.addedAt ? when(t.addedAt / 1000, intl) : UNKNOWN}/>
          <Fact label={intl.formatMessage({ id: 'Completed on', defaultMessage: 'Completed on' })} value={s ? when(s.completedAt, intl) : UNKNOWN}/>
          <Fact label={intl.formatMessage({ id: 'Last seen complete', defaultMessage: 'Last seen complete' })} value={s ? when(s.lastSeenComplete, intl) : UNKNOWN}/>
          <Fact label={intl.formatMessage({ id: 'Files', defaultMessage: 'Files' })} value={String(contentFiles(t.files).length)}/>
          <Fact label={intl.formatMessage({ id: 'Save path', defaultMessage: 'Save path' })} value={s?.savePath || UNKNOWN} mono/>
          {t.infoHash && <Fact label={intl.formatMessage({ id: 'Info hash', defaultMessage: 'Info hash' })} value={hexInfoHash(t.infoHash)} mono/>}
          {t.retry && (
            <Fact
              label={intl.formatMessage({ id: 'Retrying', defaultMessage: 'Retrying' })}
              value={t.retry.message
                ? intl.formatMessage({ id: 'attempt {count}, {reason}', defaultMessage: 'attempt {count}, {reason}' }, { count: t.retry.attempt, reason: t.retry.message })
                : intl.formatMessage({ id: 'attempt {count}', defaultMessage: 'attempt {count}' }, { count: t.retry.attempt })}
            />
          )}
        </div>
      </section>
    </div>
  )
}

// Always `f.index`, never the position here: `contentFiles` drops pads, while `onSave` and `saving` count the unfiltered list,
// so a position would save another file under the name that was clicked.
const Files = ({
  t, saving, onSave, onWanted, onDelete,
}: {
  t: Torrent
  saving: Record<number, number>
  /** Null for a torrent that is not in the session: the list is synced, the bytes are not here. */
  onSave: ((index: number) => void) | null
  /** Undefined for every file. Null for a torrent not in the session, and for a temporary one, whose files follow its player. */
  onWanted: ((wanted: number[] | undefined) => void) | null
  /** Says whether the person agreed. `bytes` are the held ones no other chosen file shares. Null where Ripple may not delete. */
  onDelete: ((file: TorrentFile, bytes: number) => Promise<boolean>) | null
}) => {
  const intl = useIntl()
  // the selection last sent, read until the torrent reports it, so a tick made before then builds on it
  const [sent, setSent] = useState<{ wanted: number[] | undefined }>()
  if (sent && String(sent.wanted) === String(t.wantedFiles)) setSent(undefined)
  const files = contentFiles(t.files)
  const { bitfield } = t
  if (!files.length) return <p className="none">{intl.formatMessage({ id: 'No file list yet.', defaultMessage: 'No file list yet.' })}</p>
  const wanted = sent ? sent.wanted : t.wantedFiles
  const chosen = wanted && new Set(wanted)
  const ticked = (f: TorrentFile) => !chosen || chosen.has(f.index)
  const keep = new Set(files.filter(ticked).map((f) => f.index))
  const toggle = (index: number) => {
    const next = files.filter((f) => (f.index === index ? !ticked(f) : ticked(f))).map((f) => f.index)
    const plan = { wanted: next.length === files.length ? undefined : next }
    setSent(plan)
    onWanted?.(plan.wanted)
  }
  const layout = t.files?.map((g) => ({ offset: g.offset ?? 0, size: g.size, pad: g.pad }))
  // the bytes held of the pieces no other chosen file reaches into
  const ownBytes = (f: TorrentFile) => {
    if (!bitfield || f.offset == null || !layout) return 0
    const L = bitfield.pieceLength
    const own = ownPieces(layout, L, f.index, keep)
    const from = own ? Math.max(f.offset, own.start * L) : 0
    return own ? heldBytes(bitfield, { offset: from, size: Math.min(f.offset + f.size, own.end * L) - from }) : 0
  }
  return (
    <div className="rows">
      <Blocks items={files}>{(f) => {
        const [dir, name] = splitPath(f.name)
        const s = saving[f.index]
        const share = bitfield && f.offset != null ? heldShare(bitfield, { offset: f.offset, size: f.size }) : null
        const on = ticked(f)
        const own = onDelete ? ownBytes(f) : 0
        return (
          <div className={on ? 'row file' : 'row file off'} key={f.index}>
            <label className="name">
              {onWanted && <input type="checkbox" checked={on} disabled={on && keep.size === 1} onChange={() => toggle(f.index)}/>}
              <span className="path" dir="auto">{dir && <span className="dim">{dir}</span>}{name}</span>
            </label>
            {share != null && (
              <>
                <span className="bar"><span className="fill" style={{ width: `${share * 100}%` }}/></span>
                {/* floored, so 100% says every byte of the file is here, past floating point's 0.29 * 100 = 28.999... */}
                <span className="num">{writePercent(Math.floor(share * 100 + 1e-9) / 100)}</span>
              </>
            )}
            <span className="num size">{bytes(f.size)}</span>
            {t.infoHash && <FileButtons infoHash={t.infoHash} file={f.index}/>}
            {onSave && on && share === 1 && <DriveFileButton t={t} index={f.index}/>}
            {onSave && (
              <button type="button" onClick={() => onSave(f.index)} disabled={s != null}>
                {s != null ? writePercent(Math.round(s * 100) / 100) : intl.formatMessage({ id: 'Save', defaultMessage: 'Save' })}
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className={own > 0 && !(on && keep.size === 1) ? undefined : 'idle'}
                disabled={s != null}
                onClick={async () => {
                  if (await onDelete(f, own) && on) setSent({ wanted: [...keep].filter((k) => k !== f.index) })
                }}
              >
                {intl.formatMessage({ id: 'Delete', defaultMessage: 'Delete' })}
              </button>
            )}
          </div>
        )
      }}</Blocks>
    </div>
  )
}

const TRANSPORT_TAG = { tcp: 'TCP', utp: 'uTP', webrtc: 'WebRTC' }

const peerTags = (p: PeerInfo, intl: IntlShape): string[] => {
  const tags: string[] = []
  // both through inbound.ts, which the strip's inbound count uses too, so the two never disagree
  if (p.nzb) tags.push(intl.formatMessage({ id: 'Usenet', defaultMessage: 'Usenet' }))
  else if (p.plugin) tags.push(intl.formatMessage({ id: 'Plugin', defaultMessage: 'Plugin' }))
  else if (p.connectionType === 1) tags.push(intl.formatMessage({ id: 'Web seed', defaultMessage: 'Web seed' }))
  else if (p.connectionType === 2) tags.push(intl.formatMessage({ id: 'HTTP seed', defaultMessage: 'HTTP seed' }))
  else tags.push(TRANSPORT_TAG[peerTransport(p)])
  if (!p.nzb && !p.connectionType && isInbound(p)) tags.push(intl.formatMessage({ id: 'incoming', defaultMessage: 'incoming' }))
  if (p.flags & (PEER_FLAG.rc4Encrypted | PEER_FLAG.plaintextEncrypted)) tags.push(intl.formatMessage({ id: 'encrypted', defaultMessage: 'encrypted' }))
  if (p.flags & PEER_FLAG.seed) tags.push(intl.formatMessage({ id: 'seed', defaultMessage: 'seed' }))
  if (p.source & PEER_SOURCE.dht) tags.push('DHT')
  else if (p.source & PEER_SOURCE.pex) tags.push('PEX')
  // the engine takes every stream it is handed for a peer that a tracker named, a plugin's too
  else if (p.source & PEER_SOURCE.tracker && !p.plugin && !p.nzb) tags.push(intl.formatMessage({ id: 'tracker', defaultMessage: 'tracker' }))
  return tags
}

const WIDE_PEERS_PX = 1060

const Peers = ({ peers, loaded }: { peers: PeerInfo[], loaded: boolean }) => {
  const intl = useIntl()
  const viewRef = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [mode, setMode] = useState<'list' | 'globe'>('list')

  const hasPeers = peers.length > 0

  useLayoutEffect(() => {
    const el = viewRef.current
    if (!el) return
    const measure = () => {
      if (el.clientWidth > 0) setWide(el.clientWidth >= WIDE_PEERS_PX)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [loaded, hasPeers])

  if (!loaded) return <p className="none">{intl.formatMessage({ id: 'Asking the engine…', defaultMessage: 'Asking the engine…' })}</p>
  if (!peers.length) return <p className="none">{intl.formatMessage({ id: 'Nobody is connected right now.', defaultMessage: 'Nobody is connected right now.' })}</p>
  const sorted = [...peers].sort((a, b) => (b.downloadRate + b.uploadRate) - (a.downloadRate + a.uploadRate))
  const list = (
    <div className="rows peers">
      <div className="row head">
        <span className="name">{intl.formatMessage({ id: 'Address', defaultMessage: 'Address' })}</span>
        <span className="client">{intl.formatMessage({ id: 'Client', defaultMessage: 'Client' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Has', defaultMessage: 'Has' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Down', defaultMessage: 'Down' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Up', defaultMessage: 'Up' })}</span>
        <span className="num wide">{intl.formatMessage({ id: 'Got', defaultMessage: 'Got' })}</span>
        <span className="num wide">{intl.formatMessage({ id: 'Sent', defaultMessage: 'Sent' })}</span>
      </div>
      {sorted.map((p) => (
        <div className="row" key={p.endpoint}>
          <span className="name">
            {/* a WebRTC peer's endpoint is the engine's own number for it, not an address */}
            {p.transport !== 'webrtc' && <span className="mono" dir="auto">{p.endpoint}</span>}
            <span className="tags">{peerTags(p, intl).map((tag) => <span className="tag" key={tag}>{tag}</span>)}</span>
          </span>
          {/* arbitrary text a stranger chose, so never as markup */}
          <span className="client" dir="auto" {...typedHint(p.client)}>{p.client || intl.formatMessage({ id: 'unknown', defaultMessage: 'unknown' })}</span>
          <span className="num">{pct(p.progress)}</span>
          <span className="num">{p.downloadRate ? speed(p.downloadRate) : UNKNOWN}</span>
          <span className="num">{p.uploadRate ? speed(p.uploadRate) : UNKNOWN}</span>
          <span className="num wide">{p.totalDownload ? bytes(p.totalDownload) : UNKNOWN}</span>
          <span className="num wide">{p.totalUpload ? bytes(p.totalUpload) : UNKNOWN}</span>
        </div>
      ))}
    </div>
  )

  return (
    <div ref={viewRef} className="peers-view">
      {wide ? (
        <div className="peers-layout">
          {list}
          <div className="globe-side">
            <PeerGlobe peers={peers}/>
          </div>
        </div>
      ) : (
        <>
          <div className="peers-switch" role="group" aria-label={intl.formatMessage({ id: 'Peers', defaultMessage: 'Peers' })}>
            <button
              type="button"
              data-on={mode === 'list' || undefined}
              aria-pressed={mode === 'list'}
              onClick={() => setMode('list')}
            >
              {intl.formatMessage({ id: 'List', defaultMessage: 'List' })}
            </button>
            <button
              type="button"
              data-on={mode === 'globe' || undefined}
              aria-pressed={mode === 'globe'}
              onClick={() => setMode('globe')}
            >
              {intl.formatMessage({ id: 'Globe', defaultMessage: 'Globe' })}
            </button>
          </div>
          {mode === 'list' ? list : <PeerGlobe peers={peers}/>}
        </>
      )}
    </div>
  )
}

/** `fails` is -1 for a tracker never contacted. */
const trackerState = (tr: TrackerInfo, intl: IntlShape): { label: string, tone: 'ok' | 'warn' | 'idle' } => {
  if (tr.updating) return { label: intl.formatMessage({ id: 'Announcing…', defaultMessage: 'Announcing…' }), tone: 'idle' }
  if (tr.fails < 0) return { label: intl.formatMessage({ id: 'Not contacted', defaultMessage: 'Not contacted' }), tone: 'idle' }
  if (tr.fails === 0) return { label: intl.formatMessage({ id: 'Working', defaultMessage: 'Working' }), tone: 'ok' }
  return { label: intl.formatMessage({ id: 'Failed {count}×', defaultMessage: 'Failed {count}×' }, { count: tr.fails }), tone: 'warn' }
}

const Trackers = ({ trackers, loaded }: { trackers: TrackerInfo[], loaded: boolean }) => {
  const intl = useIntl()
  if (!loaded) return <p className="none">{intl.formatMessage({ id: 'Asking the engine…', defaultMessage: 'Asking the engine…' })}</p>
  if (!trackers.length) return <p className="none">{intl.formatMessage({ id: 'No trackers.', defaultMessage: 'No trackers.' })}</p>
  const sorted = [...trackers].sort((a, b) => a.tier - b.tier)
  return (
    <div className="rows trackers">
      <div className="row head">
        <span className="name">{intl.formatMessage({ id: 'Tracker', defaultMessage: 'Tracker' })}</span>
        <span className="client">{intl.formatMessage({ id: 'Status', defaultMessage: 'Status' })}</span>
        <span className="num wide">{intl.formatMessage({ id: 'Tier', defaultMessage: 'Tier' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Seeds', defaultMessage: 'Seeds' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Peers', defaultMessage: 'Peers' })}</span>
        <span className="num">{intl.formatMessage({ id: 'Next', defaultMessage: 'Next' })}</span>
      </div>
      {sorted.map((tr) => {
        const state = trackerState(tr, intl)
        return (
          <div className="row" key={tr.url}>
            <span className="name mono" dir="auto" {...typedHint(tr.url)}>{tr.url}</span>
            <span className={`client ${state.tone}`} {...typedHint(tr.message)}>{state.label}</span>
            <span className="num wide">{tr.tier}</span>
            {/* -1 means never scraped: a 0 there would read as a tracker that answered and knows of nobody */}
            <span className="num">{tr.seeders < 0 ? UNKNOWN : tr.seeders}</span>
            <span className="num">{tr.leechers < 0 ? UNKNOWN : tr.leechers}</span>
            <span className="num">{seconds(tr.nextAnnounceIn)}</span>
          </div>
        )
      })}
    </div>
  )
}

/** The urls the engine refuses stay in the field. */
const AddTrackers = ({ onAdd }: { onAdd: (urls: string[]) => Promise<string[]> }) => {
  const intl = useIntl()
  const [text, setText] = useState('')
  const [refused, setRefused] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const urls = text.split('\n').map((line) => line.trim()).filter(Boolean)
  const add = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const left = await onAdd(urls).catch(() => urls)
    setBusy(false)
    setRefused(left)
    setText(left.join('\n'))
  }
  return (
    <form className="add-trackers" onSubmit={add}>
      <label>
        <span>{intl.formatMessage({ id: 'Trackers, one per line', defaultMessage: 'Trackers, one per line' })}</span>
        <textarea value={text} onChange={(event) => setText(event.target.value)}/>
      </label>
      <button type="submit" disabled={busy || !urls.length}>{intl.formatMessage({ id: 'Add trackers', defaultMessage: 'Add trackers' })}</button>
      {refused.length > 0 && <p className="refused">{intl.formatMessage({ id: 'Not added: {urls}', defaultMessage: 'Not added: {urls}' }, { urls: refused.join(', ') })}</p>}
    </form>
  )
}

const AddWebSeeds = ({ onAdd }: { onAdd: (urls: string[]) => Promise<string[]> }) => {
  const intl = useIntl()
  const [text, setText] = useState('')
  const [refused, setRefused] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const urls = text.split('\n').map((line) => line.trim()).filter(Boolean)
  const add = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    const left = await onAdd(urls).catch(() => urls)
    setBusy(false)
    setRefused(left)
    setText(left.join('\n'))
  }
  return (
    <form className="add-trackers" onSubmit={add}>
      <label>
        <span>{intl.formatMessage({ id: 'Web seeds, one per line', defaultMessage: 'Web seeds, one per line' })}</span>
        <textarea value={text} onChange={(event) => setText(event.target.value)}/>
      </label>
      <button type="submit" disabled={busy || !urls.length}>{intl.formatMessage({ id: 'Add web seeds', defaultMessage: 'Add web seeds' })}</button>
      {refused.length > 0 && <p className="refused">{intl.formatMessage({ id: 'Not added: {urls}', defaultMessage: 'Not added: {urls}' }, { urls: refused.join(', ') })}</p>}
    </form>
  )
}

const AttachNzb = ({
  onAttach, loadServer,
}: {
  onAttach: (req: { name: string, xml: string, server: NntpServerConfig }) => Promise<{ matchedFiles: number }>
  loadServer: () => Promise<Omit<NntpServerConfig, 'password' | 'tls'> | null>
}) => {
  const intl = useIntl()
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState<{ name: string, xml: string } | null>(null)
  const [host, setHost] = useState('')
  const [port, setPort] = useState('119')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [connections, setConnections] = useState('2')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const prefilled = useRef(false)

  useEffect(() => {
    if (!open || prefilled.current) return
    prefilled.current = true
    void loadServer().then((saved) => {
      if (!saved) return
      setHost((cur) => cur || saved.host)
      setPort((cur) => (cur === '119' ? String(saved.port) : cur))
      if (saved.username) setUsername((cur) => cur || saved.username!)
      if (saved.connections) setConnections((cur) => (cur === '2' ? String(saved.connections) : cur))
    }).catch(() => {})
  }, [open, loadServer])

  const pickFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0]
    event.target.value = ''
    if (!selected) return
    if (selected.size > 16 * 1024 * 1024) {
      setFile(null)
      setError('NZB file is too large')
      return
    }
    const xml = await selected.text().catch(() => '')
    setFile(xml ? { name: selected.name, xml } : null)
    setError(null)
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      await onAttach({
        name: file.name,
        xml: file.xml,
        server: {
          host,
          port: Number(port),
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
          connections: Number(connections),
        },
      })
      setFile(null)
      setPassword('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="nzb-panel" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{intl.formatMessage({ id: 'Add NZB web seed', defaultMessage: 'Add NZB web seed' })}</summary>
      <form className="nzb-form" onSubmit={submit}>
        <label className="nzb-wide">
          <span>{intl.formatMessage({ id: 'NZB file', defaultMessage: 'NZB file' })}</span>
          <input type="file" accept=".nzb,application/x-nzb,text/xml" onChange={(event) => void pickFile(event)}/>
          {file && <span className="seed-file mono" dir="auto">{file.name}</span>}
        </label>
        <label className="nzb-wide">
          <span>{intl.formatMessage({ id: 'NNTP host', defaultMessage: 'NNTP host' })}</span>
          <input type="text" value={host} onChange={(e) => setHost(e.target.value)} autoComplete="off"/>
        </label>
        <label>
          <span>{intl.formatMessage({ id: 'Port', defaultMessage: 'Port' })}</span>
          <input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)}/>
        </label>
        <label>
          <span>{intl.formatMessage({ id: 'Connections', defaultMessage: 'Connections' })}</span>
          <input type="number" min={1} max={4} value={connections} onChange={(e) => setConnections(e.target.value)}/>
        </label>
        <label>
          <span>{intl.formatMessage({ id: 'Username', defaultMessage: 'Username' })}</span>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off"/>
        </label>
        <label>
          <span>{intl.formatMessage({ id: 'Password', defaultMessage: 'Password' })}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off"/>
        </label>
        <button type="submit" disabled={busy || !file || !host.trim()}>{intl.formatMessage({ id: 'Attach NZB', defaultMessage: 'Attach NZB' })}</button>
        {error && <p className="refused" role="alert">{error}</p>}
      </form>
    </details>
  )
}

const WebSeeds = ({
  webSeeds, canEdit, handle, onAdd, onRemove, onAttachNzb, onRemoveNzb, loadNntpServer,
}: {
  webSeeds: WebSeedInfo[]
  canEdit: boolean
  handle: number | null
  onAdd: (urls: string[]) => Promise<string[]>
  onRemove: (url: string) => Promise<boolean>
  onAttachNzb: (req: { name: string, xml: string, server: NntpServerConfig }) => Promise<{ matchedFiles: number }>
  onRemoveNzb: (uri: string) => Promise<boolean>
  loadNntpServer: () => Promise<Omit<NntpServerConfig, 'password' | 'tls'> | null>
}) => {
  const intl = useIntl()
  const [busyUrl, setBusyUrl] = useState<string | null>(null)
  const remove = async (seed: WebSeedInfo) => {
    setBusyUrl(seed.url)
    try {
      await (seed.kind === 'nzb' ? onRemoveNzb(seed.url) : onRemove(seed.url))
    } finally {
      setBusyUrl(null)
    }
  }
  return (
    <section className="web-seeds">
      <h3>{intl.formatMessage({ id: 'Web seeds', defaultMessage: 'Web seeds' })}</h3>
      {webSeeds.length === 0 ? (
        <p className="seed-none">{intl.formatMessage({ id: 'No web seeds.', defaultMessage: 'No web seeds.' })}</p>
      ) : (
        <div className="seed-list">
          {webSeeds.map((seed) => (
            <div className="seed-row" key={`${seed.kind}:${seed.url}`}>
              <span className={seed.kind === 'url' ? 'seed-url mono' : 'seed-url'} dir="auto" {...typedHint(seed.kind === 'nzb' ? seed.name ?? seed.url : seed.url)}>
                {seed.kind === 'nzb' ? seed.name ?? seed.url : seed.url}
              </span>
              <span className="tag">{seed.protocol.toUpperCase()}</span>
              {seed.active && <span className="tag ok">{intl.formatMessage({ id: 'Active', defaultMessage: 'Active' })}</span>}
              {seed.removable && handle != null && (
                <button type="button" disabled={busyUrl === seed.url} onClick={() => void remove(seed)}>
                  {intl.formatMessage({ id: 'Remove', defaultMessage: 'Remove' })}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {handle != null && canEdit && <AddWebSeeds onAdd={onAdd}/>}
      {handle != null && <AttachNzb onAttach={onAttachNzb} loadServer={loadNntpServer}/>}
    </section>
  )
}

const readHeight = (): number => {
  try {
    const stored = Number(localStorage.getItem(DOCK_HEIGHT_KEY))
    if (Number.isFinite(stored) && stored >= MIN_DOCK_HEIGHT && stored <= MAX_DOCK_HEIGHT) return Math.round(stored)
  } catch { /* private mode, or storage blocked */ }
  return DEFAULT_DOCK_HEIGHT
}

// .count opacity: 0.85 keeps the badge at 4.99:1 on an unselected tab, where 0.7 falls to 3.76:1.
// .fact.has-bar: a grid, since a wrapping row would drop a long value under its label.
// .peers and .trackers: a column as wide as its widest cell, header included (Turkish's GÖNDERENLER is 91px in Noto Sans).
// .row.head background: opaque, or the rows scroll through the column names. Its .name inherits, or .row .name outweighs it.
// .row .name .dim: TEXT_FAINT is only 4.435:1 on ELEVATED_BG, TEXT_MUTED 5.762:1.
// .row .name .path: a basis of 0, or a path longer than the line wraps under the checkbox.
// .tag background: one step brighter would take its 0.62rem label under AA.
// .row button.idle: hidden but kept in the row, so the columns stay where they are.
// max-width 700px: a peer's five numbers take 420px of a 358px pane, so .wide and .bar go.
export const dockStyle = css`
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid ${BORDER_STRONG};
  background: ${ELEVATED_BG};

  .grip {
    flex: none;
    height: 7px;
    margin-top: -4px;
    cursor: ns-resize;
    touch-action: none;

    &::after {
      content: '';
      display: block;
      width: 46px;
      height: 3px;
      margin: 2px auto 0;
      border-radius: 2px;
      background: ${BORDER_STRONG};
      transition: background 120ms ease;
    }

    &:hover::after,
    &[data-dragging]::after {
      background: ${EMPHASIS};
    }
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 4px 16px 8px;

    .title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.85rem;
      font-weight: 700;
      color: ${TEXT};
    }

    .plugin,
    .plugin-more {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: 1px solid ${BORDER};
      border-radius: 4px;
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};

      svg { width: 14px; height: 14px; }
      .plugin-icon { width: 14px; height: 14px; }
      .plugin-letter { font-size: 0.78rem; }

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
        color: ${TEXT};
      }

      &:focus-visible {
        outline: none;
        box-shadow: 0 0 0 2px ${FOCUS_RING};
      }
    }

    .close {
      flex: none;
      border: 1px solid ${BORDER};
      border-radius: 4px;
      background: ${CONTROL_BG};
      color: ${TEXT_MUTED};
      padding: 3px 11px;
      font-size: 0.75rem;

      &:hover {
        background: ${CONTROL_HOVER_BG};
        color: ${TEXT};
      }
    }
  }

  .tabs {
    flex: none;
    display: flex;
    gap: 4px;
    margin: 0 16px 8px;
    padding: 3px;
    border-radius: 6px;
    background: ${SUNKEN_BG};
    width: fit-content;
    max-width: calc(100% - 32px);
    flex-wrap: wrap;

    button {
      border: none;
      border-radius: 4px;
      background: none;
      color: ${TEXT_MUTED};
      padding: 4px 14px;
      font-size: 0.75rem;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 6px;

      &:hover {
        color: ${TEXT};
      }

      &[data-on] {
        background: ${CONTROL_ACTIVE_BG};
        color: ${TEXT};
      }

      .count {
        font-variant-numeric: tabular-nums;
        font-weight: 600;
        opacity: 0.85;
      }
    }
  }

  .pane {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0 16px 14px;
  }

  .none {
    margin: 6px 0 2px;
    color: ${TEXT_MUTED};
    font-size: 0.8rem;
  }

  .general {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: 0 28px;
  }

  section h3 {
    margin: 4px 0 2px;
    font-size: 0.65rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: ${TEXT_MUTED};
  }

  .facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    gap: 0 24px;
  }

  .fact {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 4px 0;
    border-bottom: 1px solid ${BORDER};
    font-size: 0.78rem;

    label {
      flex: none;
      color: ${TEXT_MUTED};
    }

    span {
      min-width: 0;
      overflow-wrap: anywhere;
      text-align: end;
      color: ${TEXT};
      font-variant-numeric: tabular-nums;
    }
  }

  .fact.has-bar {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    row-gap: 4px;

    canvas {
      grid-column: 1 / -1;
      width: 100%;
      height: 4px;
      border-radius: 2px;
      background: ${SUNKEN_BG};
    }

    .unavailable-note {
      grid-column: 1 / -1;
      color: ${WARN};
      font-size: 0.75rem;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
  }

  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.95em;
  }

  .rows {
    display: flex;
    flex-direction: column;
  }

  .peers,
  .trackers {
    display: grid;
    column-gap: 12px;

    .row {
      grid-column: 1 / -1;
      display: grid;
      grid-template-columns: subgrid;
    }
  }

  .peers-view {
    min-width: 0;
  }

  .peers-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 256px;
    gap: 20px;
    align-items: start;
  }

  .globe-side {
    position: sticky;
    top: 0;
  }

  .peers-switch {
    display: flex;
    gap: 4px;
    margin-block-end: 8px;
    padding: 3px;
    border-radius: 6px;
    background: ${SUNKEN_BG};
    width: fit-content;

    button {
      border: none;
      border-radius: 4px;
      background: none;
      color: ${TEXT_MUTED};
      padding: 3px 12px;
      font-size: 0.72rem;
      font-weight: 700;

      &:hover {
        color: ${TEXT};
      }

      &[data-on] {
        background: ${CONTROL_ACTIVE_BG};
        color: ${TEXT};
      }
    }
  }

  .peers {
    grid-template-columns: minmax(0, 1fr) repeat(6, min-content);
  }

  .trackers {
    grid-template-columns: minmax(0, 1fr) repeat(5, min-content);
  }

  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 6px 0;
    border-top: 1px solid ${BORDER};
    font-size: 0.78rem;

    &:first-of-type {
      border-top: none;
    }

    &.head {
      position: sticky;
      top: 0;
      z-index: 1;
      background: ${ELEVATED_BG};
      border-top: none;
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: ${TEXT_MUTED};

      .name {
        color: inherit;
      }
    }

    .name {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      overflow-wrap: anywhere;
      color: ${TEXT};

      .dim {
        color: ${TEXT_MUTED};
      }

      input {
        flex: none;
        margin: 0;
        accent-color: ${EMPHASIS};
      }

      .path {
        flex: 1;
        min-width: 0;
      }
    }

    &.off .name {
      color: ${TEXT_MUTED};
      text-decoration: line-through;
    }

    .client {
      flex: none;
      width: 130px;
      color: ${TEXT_MUTED};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      &.ok {
        color: ${OK};
      }

      &.warn {
        color: ${DANGER};
      }
    }

    .num {
      flex: none;
      min-width: 72px;
      text-align: end;
      color: ${TEXT_MUTED};
      font-variant-numeric: tabular-nums;
    }

    .bar {
      flex: none;
      width: 64px;
      height: 4px;
      border-radius: 2px;
      background: ${SUNKEN_BG};
      overflow: hidden;

      .fill {
        display: block;
        height: 100%;
        background: ${EMPHASIS};
      }
    }

    .tags {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }

    .tag {
      border-radius: 2px;
      padding: 1px 7px;
      font-size: 0.62rem;
      font-weight: 700;
      color: ${TEXT_MUTED};
      background: ${CONTROL_HOVER_BG};
    }
  }

  .block + .block > .row:first-of-type {
    border-top: 1px solid ${BORDER};
  }

  .row button,
  .add-trackers button {
    flex: none;
    border: 1px solid ${BORDER};
    border-radius: 4px;
    background: ${CONTROL_BG};
    color: ${TEXT};
    padding: 3px 12px;
    font-size: 0.75rem;

    &:hover {
      background: ${CONTROL_HOVER_BG};
      border-color: ${BORDER_STRONG};
    }

    &:disabled {
      opacity: 0.6;
      cursor: default;
    }
  }

  .row button.idle {
    visibility: hidden;
  }

  .row button.plugin,
  .row button.plugin-more {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 3px 6px;
    min-width: 26px;
    color: ${TEXT_MUTED};

    &:hover {
      color: ${TEXT};
    }

    svg {
      width: 15px;
      height: 15px;
    }
  }

  .add-trackers {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 6px 12px;
    margin-top: 10px;
    font-size: 0.78rem;

    label {
      flex: 1 1 260px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      color: ${TEXT_MUTED};
    }

    textarea {
      min-height: 3.4em;
      resize: vertical;
      padding: 5px 8px;
      border: 1px solid ${BORDER_INTERACTIVE};
      border-radius: 4px;
      background: ${SUNKEN_BG};
      color: ${TEXT};
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.95em;

      &:focus-visible {
        outline: 2px solid ${FOCUS_RING};
        outline-offset: 1px;
      }
    }

    .refused {
      flex-basis: 100%;
      margin: 0;
      color: ${DANGER};
      overflow-wrap: anywhere;
    }
  }

  .web-seeds {
    margin-block-start: 16px;
    padding-block-start: 12px;
    border-top: 1px solid ${BORDER};
  }

  .seed-none {
    margin: 6px 0 2px;
    color: ${TEXT_MUTED};
    font-size: 0.8rem;
  }

  .seed-list {
    display: flex;
    flex-direction: column;
  }

  .seed-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-block: 6px;
    border-top: 1px solid ${BORDER};
    font-size: 0.78rem;

    &:first-of-type {
      border-top: none;
    }

    .seed-url {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: ${TEXT};
    }

    .tag {
      flex: none;
      border-radius: 2px;
      padding: 1px 7px;
      font-size: 0.62rem;
      font-weight: 700;
      color: ${TEXT_MUTED};
      background: ${CONTROL_HOVER_BG};

      &.ok {
        color: ${OK};
      }
    }

    button {
      flex: none;
      border: 1px solid ${BORDER};
      border-radius: 4px;
      background: ${CONTROL_BG};
      color: ${TEXT};
      padding: 3px 12px;
      font-size: 0.75rem;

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

  .nzb-panel {
    margin-block-start: 10px;
    font-size: 0.78rem;

    summary {
      cursor: pointer;
      color: ${TEXT_MUTED};
      font-weight: 600;
      width: fit-content;

      &:hover {
        color: ${TEXT};
      }
    }
  }

  .nzb-form {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: 8px 12px;
    align-items: end;
    margin-block-start: 8px;

    label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      color: ${TEXT_MUTED};
      min-width: 0;

      &.nzb-wide {
        grid-column: span 2;
      }
    }

    .seed-file {
      color: ${TEXT};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    input[type='text'],
    input[type='number'],
    input[type='password'] {
      padding: 5px 8px;
      border: 1px solid ${BORDER_INTERACTIVE};
      border-radius: 4px;
      background: ${SUNKEN_BG};
      color: ${TEXT};
      font-size: 0.8rem;

      &:focus-visible {
        outline: 2px solid ${FOCUS_RING};
        outline-offset: 1px;
      }
    }

    button {
      border: 1px solid ${BORDER};
      border-radius: 4px;
      background: ${CONTROL_BG};
      color: ${TEXT};
      padding: 5px 12px;
      font-size: 0.75rem;
      justify-self: start;

      &:hover {
        background: ${CONTROL_HOVER_BG};
        border-color: ${BORDER_STRONG};
      }

      &:disabled {
        opacity: 0.6;
        cursor: default;
      }
    }

    .refused {
      grid-column: 1 / -1;
      margin: 0;
      color: ${DANGER};
      overflow-wrap: anywhere;
    }
  }

  @media (max-width: 700px) {
    .general {
      grid-template-columns: 1fr;
    }

    .row .wide,
    .row .bar,
    .row.head .name {
      display: none;
    }

    /* beside its figures and buttons a name had no room at all */
    .row {
      flex-wrap: wrap;
      row-gap: 4px;

      .name {
        flex-basis: 100%;
        grid-column: 1 / -1;
      }

      /* no more than three lines, since a stranger's client may call itself anything */
      .client {
        width: auto;
        max-height: 3lh;
        white-space: normal;
        overflow-wrap: anywhere;
      }
    }

    /* 72px each left a tracker's state 76px of 328, less than a word of it in nine languages */
    .trackers .num {
      min-width: 3.5em;
    }

    .file .num {
      min-width: 3em;
      text-align: start;
    }

    .file .size {
      margin-inline-end: auto;
    }

    .peers,
    .trackers {
      grid-template-columns: minmax(0, 1fr) repeat(3, min-content);
    }
  }
`

export const TorrentDetailDock = ({
  t, handle, saving, onSave, onDelete, onClose,
}: {
  t: Torrent
  /** Null for a torrent that is not in the session (a library ghost). */
  handle: number | null
  saving: Record<number, number>
  onSave: (index: number) => void
  /** `bytes` are those only `file` holds. Says whether the person agreed. */
  onDelete?: (file: TorrentFile, bytes: number) => Promise<boolean>
  onClose: () => void
}) => {
  const intl = useIntl()
  const [tab, setTab] = useState<Tab>('general')
  const [height, setHeight] = useState(readHeight)
  useEffect(() => onSettingApplied('dockHeight', setHeight), [])
  const [dragging, setDragging] = useState(false)
  const detail = useTorrentDetail(handle)
  const client = getTorrentClient()
  const onWanted = handle == null || t.ephemeral ? null : (wanted: number[] | undefined) => client.setPlan(handle, { wanted, firstLast: t.firstLast })

  // On the window rather than with pointer capture on the grip: a fast drag leaves its 7px before capture is established
  const startResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    setDragging(true)
    const startY = e.clientY
    const startHeight = height
    let latestHeight = startHeight
    const move = (ev: PointerEvent) => {
      latestHeight = clampDockHeight(startHeight + (startY - ev.clientY))
      setHeight(latestHeight)
    }
    const up = () => {
      setDragging(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setHeight(latestHeight)
      void setSetting('dockHeight', latestHeight)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }, [height])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // claimed already by the list's bulk selection, which an Escape clears first
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // `target` is the window itself for a window-dispatched event, and Window has no closest()
      const target = e.target
      if (target instanceof Element && target.closest('input, textarea, dialog, [role="menu"]')) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  useBack(onClose)

  // a window too short for the list and the panel, as a phone's on its side, scrolls: it would open out of sight
  const dock = useRef<HTMLElement>(null)
  useEffect(() => {
    const top = dock.current?.getBoundingClientRect().top ?? 0
    if (top > window.innerHeight - MIN_DOCK_HEIGHT) dock.current?.scrollIntoView({ block: 'nearest' })
  }, [t.id])

  return (
    <section ref={dock} css={dockStyle} style={{ height }} aria-label={intl.formatMessage({ id: 'Details for {name}', defaultMessage: 'Details for {name}' }, { name: t.name })}>
      <div
        className="grip"
        data-dragging={dragging || undefined}
        onPointerDown={startResize}
        role="separator"
        aria-orientation="horizontal"
        aria-label={intl.formatMessage({ id: 'Resize the details panel', defaultMessage: 'Resize the details panel' })}
      />
      <header>
        <span className="title" dir="auto" {...typedHint(t.name)}>{t.name}</span>
        {t.infoHash && <DetailButtons infoHash={hexInfoHash(t.infoHash)} tab={tab}/>}
        <button type="button" className="close" onClick={onClose}>{intl.formatMessage({ id: 'Close', defaultMessage: 'Close' })}</button>
      </header>
      <div className="tabs" role="group" aria-label={intl.formatMessage({ id: 'Torrent details', defaultMessage: 'Torrent details' })}>
        {TABS.map((name) => (
          <button
            type="button"
            key={name}
            data-on={tab === name || undefined}
            aria-pressed={tab === name}
            onClick={() => setTab(name)}
          >
            {intl.formatMessage(TAB_LABEL[name])}
            {name === 'peers' && detail.peers.length > 0 && <span className="count">{detail.peers.length}</span>}
            {name === 'files' && !!contentFiles(t.files).length && <span className="count">{contentFiles(t.files).length}</span>}
          </button>
        ))}
      </div>
      <div className="pane">
        {tab === 'general' && <General t={t} storageBytes={detail.storageBytes} availability={detail.availability}/>}
        {/* without a handle the engine does not know this torrent, and a Save would open a download that sits at zero */}
        {tab === 'files' && (
          <Files
            key={t.id}
            t={t}
            saving={saving}
            onSave={handle == null ? null : onSave}
            onWanted={onWanted}
            onDelete={handle == null || !onWanted || !onDelete || !reclaimable(t) ? null : onDelete}
          />
        )}
        {tab === 'peers' && <Peers peers={detail.peers} loaded={detail.loaded}/>}
        {tab === 'trackers' && <Trackers trackers={detail.trackers} loaded={detail.loaded}/>}
        {tab === 'trackers' && handle != null && <AddTrackers key={t.id} onAdd={(urls) => client.addTrackers(handle, urls)}/>}
        {tab === 'trackers' && (
          <WebSeeds
            key={`ws:${t.id}`}
            webSeeds={detail.webSeeds}
            canEdit={detail.canEditWebSeeds}
            handle={handle}
            onAdd={(urls) => client.addWebSeeds(handle!, urls)}
            onRemove={(url) => client.removeWebSeed(handle!, url)}
            onAttachNzb={(req) => client.addNzbWebSeed(handle!, req)}
            onRemoveNzb={(uri) => client.removeNzbWebSeed(handle!, uri)}
            loadNntpServer={() => client.getNntpServer()}
          />
        )}
      </div>
    </section>
  )
}
