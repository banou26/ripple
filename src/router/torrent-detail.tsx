import type { Torrent, TorrentFile, TorrentStats } from '../torrent/types'
import type { PeerInfo, TrackerInfo } from '../torrent/worker'
import type { PieceBitfield } from 'libtorrent-wasm'

import { css } from '@emotion/react'

import {
  BORDER, BORDER_INTERACTIVE, BORDER_STRONG, CONTROL_ACTIVE_BG, CONTROL_BG, CONTROL_HOVER_BG, DANGER, ELEVATED_BG,
  EMPHASIS, FOCUS_RING, OK, SUNKEN_BG, TEXT, TEXT_MUTED, WARN,
} from '../theme'
import { Children, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defineMessages, useIntl, type IntlShape } from 'react-intl'

import { PEER_FLAG, PEER_SOURCE } from 'libtorrent-wasm'

import { isInbound, peerTransport } from '../torrent/inbound'

import { getTorrentClient } from '../torrent/client'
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
import { hint, typedHint } from '../components/hint'
import { unavailableLine } from '../torrent/unavailable'
import { DetailButtons, FileButtons } from '../plugins/plugin-buttons'

/**
 * Everything about the selected torrent, docked along the bottom of the page.
 *
 * Docked rather than folded into each row, which is what this used to be. A per-row disclosure puts
 * the detail in a different place every time, pushes the rest of the library down the page when it
 * opens, and gives thirty rows thirty copies of a panel that is almost always shut. One dock at a
 * fixed place, showing whatever is selected, is what every desktop client settled on and it is the
 * right shape for the same reasons.
 *
 * It costs nothing while nothing is selected: the engine computes peers and trackers for ONE
 * torrent and only while something is asking, so an empty selection means an idle engine.
 */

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
// both round by toFixed first, as the English always has: Intl reads 0.285 as written and rounds it up, toFixed down
const pct = (fraction: number) => {
  const digits = fraction > 0 && fraction < 0.01 ? 2 : 0
  return writePercent(Number((fraction * 100).toFixed(digits)) / 100, digits)
}
const twoPlaces = (n: number) => numberFormat(unitLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false })
  .format(Number(n.toFixed(2)))

/** `Pack/Season 1/E01.mkv` reads as `E01.mkv` with the rest kept, quieter, in front of it. */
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

/** Unix SECONDS, which is what libtorrent deals in; 0 means it has not happened. Written as toLocaleString() writes it. */
const when = (unixSeconds: number, intl: IntlShape): string => unixSeconds > 0
  ? intl.formatDate(unixSeconds * 1000, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
  : intl.formatMessage({ id: 'Not yet', defaultMessage: 'Not yet' })

/**
 * Uploaded over downloaded, across every session.
 *
 * Infinity rather than a number when nothing was ever downloaded but something was uploaded, which
 * is a real state for a torrent seeded from files already on disk, and 0 when nothing has moved
 * either way. Dividing without the guard prints NaN on a brand new torrent.
 */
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

/** A bar over `pieces` pieces, one column per device pixel, each as bright as `shade` of the pieces it covers, 0 to 1. */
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

/** The pieces on disk, each column as bright as the share of its pieces held. */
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

/** How many connected peers have each piece, each column as bright as its scarcest piece: none, one, or two and more. */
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
          {/* the same shape as Downloaded and Uploaded below: the all-time figure, then what this
              session put into it. A total on its own cannot say whether anything is happening now. */}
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
          {/* Below 1 means no combination of the peers we can see holds a whole copy. Negative is
              libtorrent's "not known yet", which happens before metadata or before any peer has
              sent a bitfield, and printing it as -1.00 reads as a real measurement of nothing. */}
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

/**
 * `f.index`, never the position in this array, for both the save and the percentage.
 *
 * This list is `contentFiles`, which drops the pads a v2 or hybrid torrent carries, so its positions
 * renumber everything after the first pad. Both things done with an index here address the ENGINE:
 * `onSave` reaches it directly, and `saving` is built in `home.tsx` by walking the UNFILTERED
 * `t.files`. Using the position saved a different file under the name that was clicked, and drew the
 * percentage on the wrong row. `TorrentFile.index` exists to make filtering a copy safe; this is the
 * one list that had forgotten to use it.
 */
const Files = ({
  t, saving, onSave, onWanted, onDelete,
}: {
  t: Torrent
  saving: Record<number, number>
  /** Null for a torrent that is not in the session: the list is synced, the bytes are not here. */
  onSave: ((index: number) => void) | null
  /**
   * Takes the files to download, undefined for every one. Null where they are not chosen here: a torrent not in the
   * session, and a temporary one, whose files follow its player.
   */
  onWanted: ((wanted: number[] | undefined) => void) | null
  /**
   * Deletes a file's bytes that no other chosen file shares, `bytes` of them held, once the person agrees, and says
   * whether they did. Null where Ripple may not delete this torrent's files.
   */
  onDelete: ((file: TorrentFile, bytes: number) => Promise<boolean>) | null
}) => {
  const intl = useIntl()
  // the selection last sent, read until the torrent reports it, so a tick made before then builds on it
  const [sent, setSent] = useState<{ wanted: number[] | undefined }>()
  if (sent && String(sent.wanted) === String(t.wantedFiles)) setSent(undefined)
  const files = contentFiles(t.files)
  const { bitfield } = t
  const shares = useMemo(
    () => new Map(contentFiles(t.files).map((f) => [f.index, bitfield && f.offset != null ? heldShare(bitfield, { offset: f.offset, size: f.size }) : null])),
    [t.files, bitfield],
  )
  if (!files.length) return <p className="none">{intl.formatMessage({ id: 'No file list yet.', defaultMessage: 'No file list yet.' })}</p>
  const wanted = sent ? sent.wanted : t.wantedFiles
  const ticked = (f: TorrentFile) => !wanted || wanted.includes(f.index)
  const tickedCount = files.filter(ticked).length
  const toggle = (index: number) => {
    const next = files.filter((f) => (f.index === index ? !ticked(f) : ticked(f))).map((f) => f.index)
    const plan = { wanted: next.length === files.length ? undefined : next }
    setSent(plan)
    onWanted?.(plan.wanted)
  }
  // the bytes held of the pieces no other chosen file reaches into
  const keep = files.filter(ticked).map((g) => g.index)
  const layout = t.files?.map((g) => ({ offset: g.offset ?? 0, size: g.size, pad: g.pad }))
  const ownBytes = (f: TorrentFile) => {
    if (!bitfield || f.offset == null || !layout) return 0
    const L = bitfield.pieceLength
    const own = ownPieces(layout, L, f.index, keep)
    const from = own ? Math.max(f.offset, own.start * L) : 0
    return own ? heldBytes(bitfield, { offset: from, size: Math.min(f.offset + f.size, own.end * L) - from }) : 0
  }
  return (
    <div className="rows">
      {files.map((f) => {
        const [dir, name] = splitPath(f.name)
        const s = saving[f.index]
        const share = shares.get(f.index)
        const on = ticked(f)
        const own = onDelete ? ownBytes(f) : 0
        return (
          <div className={on ? 'row file' : 'row file off'} key={f.index}>
            <label className="name">
              {onWanted && <input type="checkbox" checked={on} disabled={on && tickedCount === 1} onChange={() => toggle(f.index)}/>}
              <span className="path" dir="auto">{dir && <span className="dim">{dir}</span>}{name}</span>
            </label>
            {share != null && (
              <>
                <span className="bar"><span className="fill" style={{ width: `${share * 100}%` }}/></span>
                {/* floored, so 100% says every byte of the file is here, past floating point's 0.29 * 100 = 28.999... */}
                <span className="num">{writePercent(Math.floor(share * 100 + 1e-9) / 100)}</span>
              </>
            )}
            <span className="num">{bytes(f.size)}</span>
            {t.infoHash && <FileButtons infoHash={t.infoHash} file={f.index}/>}
            {onSave && (
              <button type="button" onClick={() => onSave(f.index)} disabled={s != null}>
                {s != null ? writePercent(Math.round(s * 100) / 100) : intl.formatMessage({ id: 'Save', defaultMessage: 'Save' })}
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                className={own > 0 && !(on && tickedCount === 1) ? undefined : 'idle'}
                disabled={s != null}
                onClick={async () => {
                  if (await onDelete(f, own) && on) setSent({ wanted: keep.filter((k) => k !== f.index) })
                }}
              >
                {intl.formatMessage({ id: 'Delete', defaultMessage: 'Delete' })}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * The short badges after a peer's address.
 *
 * Chosen for what a person can act on or be curious about, not for completeness: libtorrent tracks
 * about twenty flags and most of them describe choking state machinery. Transport and direction are
 * the two that explain the numbers next to them.
 */
const TRANSPORT_TAG = { tcp: 'TCP', utp: 'uTP', webrtc: 'WebRTC' }

const peerTags = (p: PeerInfo, intl: IntlShape): string[] => {
  const tags: string[] = []
  // Both of these go through `inbound.ts`, which the strip's live inbound count also uses. Two copies
  // of this rule would put two numbers about one thing on screen, disagreeing, with nothing to say
  // which was right: the strip counting `localConnection` alone and this tagging the pair would
  // differ for every peer we dialled after it first reached us.
  tags.push(p.plugin ? intl.formatMessage({ id: 'Plugin', defaultMessage: 'Plugin' }) : TRANSPORT_TAG[peerTransport(p)])
  if (isInbound(p)) tags.push(intl.formatMessage({ id: 'incoming', defaultMessage: 'incoming' }))
  if (p.flags & (PEER_FLAG.rc4Encrypted | PEER_FLAG.plaintextEncrypted)) tags.push(intl.formatMessage({ id: 'encrypted', defaultMessage: 'encrypted' }))
  if (p.flags & PEER_FLAG.seed) tags.push(intl.formatMessage({ id: 'seed', defaultMessage: 'seed' }))
  if (p.source & PEER_SOURCE.dht) tags.push('DHT')
  else if (p.source & PEER_SOURCE.pex) tags.push('PEX')
  // the engine takes every stream it is handed for a peer that a tracker named, a plugin's too
  else if (p.source & PEER_SOURCE.tracker && !p.plugin) tags.push(intl.formatMessage({ id: 'tracker', defaultMessage: 'tracker' }))
  return tags
}

const Peers = ({ peers, loaded }: { peers: PeerInfo[], loaded: boolean }) => {
  const intl = useIntl()
  if (!loaded) return <p className="none">{intl.formatMessage({ id: 'Asking the engine…', defaultMessage: 'Asking the engine…' })}</p>
  if (!peers.length) return <p className="none">{intl.formatMessage({ id: 'Nobody is connected right now.', defaultMessage: 'Nobody is connected right now.' })}</p>
  // busiest first, because that is the one a person is looking for
  const sorted = [...peers].sort((a, b) => (b.downloadRate + b.uploadRate) - (a.downloadRate + a.uploadRate))
  return (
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
            <span className="mono" dir="auto">{p.transport === 'webrtc' ? '' : p.endpoint}</span>
            <span className="tags">{peerTags(p, intl).map((tag) => <span className="tag" key={tag}>{tag}</span>)}</span>
          </span>
          {/* arbitrary text a stranger chose, so it is rendered as text and never as markup */}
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
}

/**
 * A tracker's state in one word.
 *
 * `fails` is -1 when the tracker has never been contacted, which is a genuinely different thing
 * from zero failures and would read as "Working" if the two were collapsed.
 */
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

/** Takes tracker urls, one per line, for a torrent in the session; those the engine refuses stay in the field. */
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

const readHeight = (): number => {
  try {
    const stored = Number(localStorage.getItem(DOCK_HEIGHT_KEY))
    if (Number.isFinite(stored) && stored >= MIN_DOCK_HEIGHT && stored <= MAX_DOCK_HEIGHT) return Math.round(stored)
  } catch { /* private mode, or storage blocked */ }
  return DEFAULT_DOCK_HEIGHT
}

export const dockStyle = css`
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  /* Opaque, and the top edge is what separates it from the list.

     This used to be 96% alpha over an 8px backdrop blur, which was frosting a 4% signal: the list
     behind it was already all but gone, so the blur cost a compositing layer to soften something
     nobody could see. ELEVATED_BG is only 1.05:1 against the surfaces above it, so BORDER_STRONG is
     now the whole depth cue, which is the trade that makes the panel readable at any contrast
     setting rather than only on a good screen. */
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

    /* The whole affordance, so the jump has to be big.

       A 46x3px bar in a 7px strip has no label, no border and no size change to fall back on: this
       swap is the only thing saying the panel can be dragged, and it doubles as the active state
       while dragging. It used to be a hue swap to the brand orange; with hue gone it has to be
       brightness, and a small step would read as nothing, so it goes all the way to EMPHASIS. */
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

      /* selection is a step ABOVE the hover fill, not equal to it: hover brightens the label only,
         so the open tab still reads as open while the pointer is anywhere in the strip */
      &[data-on] {
        background: ${CONTROL_ACTIVE_BG};
        color: ${TEXT};
      }

      /*
       * The badge dims rather than picking a colour, so that it tracks whatever state the tab is in
       * instead of pinning one value and going wrong in two of the three.
       *
       * 0.7 was survivable when the label above it was #a39db3 on a translucent strip. It is not any
       * more: the strip went to SUNKEN_BG and the label to TEXT_MUTED, and 0.7 of that over #0f0f0f
       * composites to #6e6e6e, which is 3.76:1 on a 0.75rem badge, under the 4.5 this palette holds
       * normal text to. 0.85 composites to #828282 and 4.99:1. The other two states were never the
       * problem and keep their margin: hovered is 12.4:1, selected 8.1:1.
       */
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

    /* the label has to stay dimmer than its value: in a two-column grid of facts that gap is the
       only thing telling the eye which half is the question and which half is the answer */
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

  /* a grid rather than a wrapping row, which would drop a long value under its label instead of the bar */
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

  /* each column as wide as its widest cell, its name included, so a long name widens its column rather than running
     past it: Turkish's GÖNDERENLER is 91 px in Noto Sans, German's DOWNLOAD 74 px in DejaVu Sans, which GitHub's runner
     draws */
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

    /* sticky so a long swarm keeps its column names while it scrolls */
    &.head {
      position: sticky;
      top: 0;
      z-index: 1;
      /* the same OPAQUE token as the dock itself, and it has to stay that way: this used to be a
         hand-computed twin of the panel's translucent fill, so the two could drift apart and leave
         a mismatched band pinned over the rows. Any alpha here and the swarm scrolls through the
         column names. */
      background: ${ELEVATED_BG};
      border-top: none;
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: ${TEXT_MUTED};

      /* The .row .name rule below matches this row's first cell DIRECTLY, so it beats the colour
         set here and inherited by every other header cell. Without this, ADDRESS and TRACKER
         render at TEXT while CLIENT, HAS, DOWN and UP render at TEXT_MUTED: a 2.64:1 gap that
         makes the first column name read as a value rather than as a label. */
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
      /* full text weight: the endpoint, the tracker URL and the file name are what these tables are
         for, and everything beside them is a number about them */
      color: ${TEXT};

      /* The directory prefix, quieter than the file name it sits in front of but not TEXT_FAINT:
         this dock is the app's one ELEVATED_BG panel, and TEXT_FAINT lands at 4.435:1 there, under
         the 4.5 this palette holds normal text to. TEXT_MUTED is 5.762:1 and still 2.64:1 below the
         TEXT above it, so the prefix stays subordinate to the name without going under AA. */
      .dim {
        color: ${TEXT_MUTED};
      }

      /* or a native box takes the platform's accent, usually blue */
      input {
        flex: none;
        margin: 0;
        accent-color: ${EMPHASIS};
      }

      /* a basis of 0, or a path longer than the line wraps under the file's box instead of beside it */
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

      /* the only two hues left in this panel, and both are outcomes rather than progress. The third
         tone trackerState can return, 'idle', deliberately has no rule: "Announcing…" and "Not
         contacted" are neutral facts, so they inherit the muted colour above. */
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

    /* No border, so the fill is the entire reason five chips read as five chips rather than as a run
       of loose words. It takes CONTROL_HOVER_BG rather than the resting control fill because even
       that is only about 1.25:1 off the panel; going one step brighter would push the 0.62rem label
       under AA, so this is as loud as the chip gets while its text stays readable. */
    .tag {
      border-radius: 2px;
      padding: 1px 7px;
      font-size: 0.62rem;
      font-weight: 700;
      color: ${TEXT_MUTED};
      background: ${CONTROL_HOVER_BG};
    }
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

  /* kept in the row, so the columns stay where they are */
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

  @media (max-width: 700px) {
    .general {
      grid-template-columns: 1fr;
    }

    /* a peer's totals, a tracker's tier and a file's bar too, or a phone has no room for an address, a URL or a name: a
       peer's five numbers take 420 px of a 358 px pane */
    .row .client,
    .row .wide,
    .row .bar {
      display: none;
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
  /** The engine handle, or null for a torrent that is not in the session (a library ghost). */
  handle: number | null
  saving: Record<number, number>
  onSave: (index: number) => void
  /** Deletes the `bytes` of `file` only it holds, once the person agrees, and says whether it did. */
  onDelete?: (file: TorrentFile, bytes: number) => Promise<boolean>
  onClose: () => void
}) => {
  const intl = useIntl()
  const [tab, setTab] = useState<Tab>('general')
  const [height, setHeight] = useState(readHeight)
  useEffect(() => onSettingApplied('dockHeight', setHeight), [])
  const dragging = useRef(false)
  const detail = useTorrentDetail(handle)
  const client = getTorrentClient()
  const onWanted = handle == null || t.ephemeral ? null : (wanted: number[] | undefined) => client.setPlan(handle, { wanted, firstLast: t.firstLast })

  /**
   * Resizing by pointer, on the window rather than on the grip.
   *
   * Pointer capture would keep the events coming, but the grip is 7px tall and a fast drag leaves
   * it behind before capture is established. Listening on the window for the duration is what makes
   * the drag survive the pointer outrunning the handle.
   */
  const startResize = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    dragging.current = true
    const startY = e.clientY
    const startHeight = height
    let latestHeight = startHeight
    const move = (ev: PointerEvent) => {
      // dragging UP grows the dock, since it is anchored to the bottom of the page
      latestHeight = clampDockHeight(startHeight + (startY - ev.clientY))
      setHeight(latestHeight)
    }
    const up = () => {
      dragging.current = false
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setHeight(latestHeight)
      void setSetting('dockHeight', latestHeight)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }, [height])

  // Escape closes it, which is the shortcut anyone tries first on a panel like this
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // claimed already by the list's bulk selection, which an Escape clears first
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // `target` is the window itself for a window-dispatched event, and Window has no closest(),
      // so this has to be checked for an Element rather than cast to one
      const target = e.target
      // never steal Escape from a field or a dialog that is using it
      if (target instanceof Element && target.closest('input, textarea, dialog, [role="menu"]')) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <section css={dockStyle} style={{ height }} aria-label={intl.formatMessage({ id: 'Details for {name}', defaultMessage: 'Details for {name}' }, { name: t.name })}>
      <div
        className="grip"
        data-dragging={dragging.current || undefined}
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
        {/* no handle means no bytes on this device, so Save would name a torrent the engine has
            never heard of and open a browser download that can only sit at zero and abort */}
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
      </div>
    </section>
  )
}
