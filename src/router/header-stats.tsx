import { connect } from '@fkn/lib'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { defineMessages, useIntl } from 'react-intl'
import type { Reachability } from '../torrent/client'
import type { QuotaStatus } from '../torrent/use-quota'
import type { StorageUsage } from '../torrent/use-storage-usage'
import type { SyncState } from '../torrent/use-cloud-backup'
import type { Account } from '../torrent/use-account'
import type { InboundNow } from '../torrent/inbound'
import { CHART_PRIMARY_FILL } from '../theme'
import { getHumanReadableByteString, getRoundedSpeed } from '../utils/bytes'
import { NO_INBOUND, inboundLabel } from '../torrent/inbound'
import { hint } from '../components/hint'
import { speed } from './torrent-format'
import { HISTORY } from './use-rates'

export const QuotaStat = ({ quota }: { quota: QuotaStatus }) => {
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

export const StorageStat = ({ storage, low }: { storage: StorageUsage, low: boolean }) => {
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

export const SyncStat = ({ state }: { state: SyncState }) => {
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

/** A stat that throws takes the whole page with it. */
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

export const SpeedGraph = ({ history }: { history: number[] }) => {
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

export const ReadoutLine = ({ children }: { children: ReactNode }) => {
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
