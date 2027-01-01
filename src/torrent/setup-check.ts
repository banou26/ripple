import type { Account } from './use-account'
import type { Reachability } from './client'
import type { PersistState } from './storage-permission'
import type { StorageUsage } from './use-storage-usage'
import type { EngineTransport } from './vpn-config'

import { fetch as cloudFetch } from '@fkn/lib/cloud/fetch'

import { LOW_STORAGE_BYTES } from './use-storage-usage'

export const SETUP_CHECK_SEEN_KEY = 'ripple:setup-check-seen'
export const SPEED_TEST_URL = 'https://speed.cloudflare.com/__down'
export const SPEED_TEST_BYTES = 2_000_000
const SPEED_TIMEOUT_MS = 15_000

export const readSetupCheckSeen = (store?: Pick<Storage, 'getItem'>): boolean => {
  try { return (store ?? localStorage).getItem(SETUP_CHECK_SEEN_KEY) === '1' } catch { return false }
}

export const markSetupCheckSeen = (store?: Pick<Storage, 'setItem'>): void => {
  try { (store ?? localStorage).setItem(SETUP_CHECK_SEEN_KEY, '1') } catch {}
}

export const shouldOfferSetupCheck = ({
  listRead,
  torrentCount,
  firstVisit,
  seen,
  framed,
  storageUnavailable,
  workerError,
  hasDirectLaunch,
}: {
  listRead: boolean
  torrentCount: number
  firstVisit: boolean
  seen: boolean
  framed: boolean
  storageUnavailable: boolean
  workerError: string | null
  hasDirectLaunch: boolean
}): boolean =>
  listRead
  && torrentCount === 0
  && firstVisit
  && !seen
  && !framed
  && !storageUnavailable
  && !workerError
  && !hasDirectLaunch

export type CheckTone = 'ok' | 'warn' | 'error' | 'pending' | 'muted'

export type StorageCheckResult = {
  tone: CheckTone
  kind: 'unavailable' | 'checking' | 'ok' | 'low'
  freeBytes?: number
  usedBytes?: number
  limitBytes?: number
  persisted: boolean
  folderName?: string
  folderPermitted?: boolean
}

export const evaluateStorageCheck = ({
  storageUnavailable,
  storage,
  persist,
  folderSupported,
  folderName,
  folderPermitted,
}: {
  storageUnavailable: boolean
  storage: StorageUsage | null
  persist: PersistState
  folderSupported: boolean
  folderName?: string
  folderPermitted: boolean
}): StorageCheckResult => {
  if (storageUnavailable) return { tone: 'error', kind: 'unavailable', persisted: false }
  const folder = folderSupported ? { folderName, folderPermitted } : { folderName: undefined, folderPermitted: undefined }
  if (!storage) return { tone: 'pending', kind: 'checking', persisted: persist.persisted, ...folder }
  const freeBytes = Math.max(0, storage.limitBytes - storage.usedBytes)
  const low = freeBytes < LOW_STORAGE_BYTES
  return {
    tone: low ? 'warn' : 'ok',
    kind: low ? 'low' : 'ok',
    freeBytes,
    usedBytes: storage.usedBytes,
    limitBytes: storage.limitBytes,
    persisted: persist.persisted,
    ...folder,
  }
}

export type InboundCheckResult = {
  tone: CheckTone
  kind: 'vpn-off' | 'checking' | 'no-response' | 'failed' | 'unreachable' | 'reconnecting' | 'closed' | 'udp-auth' | 'tcp-udp' | 'udp'
  port?: number
  needsAccount?: boolean
}

export const evaluateInboundCheck = ({
  reachable,
  transport,
  account,
  settled,
}: {
  reachable: Reachability | null
  transport: EngineTransport | null
  account?: Pick<Account, 'ready' | 'info'>
  settled: boolean
}): InboundCheckResult => {
  if (transport === 'direct') return { tone: 'muted', kind: 'vpn-off' }
  if (!reachable) return settled ? { tone: 'warn', kind: 'no-response' } : { tone: 'pending', kind: 'checking' }
  if (reachable.listenFailed.length > 0) return { tone: 'error', kind: 'failed' }
  if (!reachable.port) return { tone: 'warn', kind: 'unreachable' }
  const listeners = reachable.listeners ?? []
  const portOpen = reachable.portOpen ?? true
  const healing = !portOpen && listeners.some((l) => l.healing)
  if (healing) return { tone: 'warn', kind: 'reconnecting', port: reachable.port }
  if (!portOpen) return { tone: 'error', kind: 'closed', port: reachable.port }
  const needsAccount = !!account?.ready && !account.info && listeners.some((l) => l.authRequired)
  if (needsAccount) return { tone: 'warn', kind: 'udp-auth', port: reachable.port, needsAccount: true }
  const hasTcp = listeners.some((l) => l.transport === 'tcp' && l.up)
  return hasTcp
    ? { tone: 'ok', kind: 'tcp-udp', port: reachable.port }
    : { tone: 'ok', kind: 'udp', port: reachable.port }
}

export type SpeedCheckResult =
  | { status: 'checking' | 'offline' | 'error' }
  | { status: 'ok', bytesPerSecond: number, latencyMs: number, bytes: number }

export const measureConnectionSpeed = async ({
  transport,
  signal,
  fetchImpl,
  now = () => performance.now(),
  bytes = SPEED_TEST_BYTES,
  online = typeof navigator === 'undefined' ? true : navigator.onLine !== false,
}: {
  transport: EngineTransport | null
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: () => number
  bytes?: number
  online?: boolean
}): Promise<SpeedCheckResult> => {
  if (!online) return { status: 'offline' }
  const doFetch = fetchImpl ?? (transport === 'direct' ? globalThis.fetch : cloudFetch)
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), SPEED_TIMEOUT_MS)
  try {
    const t0 = now()
    const ping = await doFetch(`${SPEED_TEST_URL}?bytes=0`, { cache: 'no-store', signal: controller.signal })
    if (!ping.ok) return { status: 'error' }
    await ping.arrayBuffer()
    const latencyMs = Math.max(0, Math.round(now() - t0))

    const t1 = now()
    const res = await doFetch(`${SPEED_TEST_URL}?bytes=${bytes}`, { cache: 'no-store', signal: controller.signal })
    if (!res.ok) return { status: 'error' }
    const buf = await res.arrayBuffer()
    const actualBytes = buf.byteLength
    if (actualBytes <= 0) return { status: 'error' }
    const elapsedSec = Math.max(0.001, (now() - t1) / 1000)
    return { status: 'ok', bytesPerSecond: Math.round(actualBytes / elapsedSec), latencyMs, bytes: actualBytes }
  } catch (err) {
    if (signal?.aborted) throw err
    return { status: 'error' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
