import type { Session } from 'libtorrent-wasm'
import type { MeasurableStorage } from './opfs-storage'
import type { Places } from './moved-files'
import { magnetInfoHash, sameInfoHash } from './magnet'
import { createRecoveryTracker } from './recovery'
import type { SourceRef } from './walk-source'
import type { Said } from '../i18n/said'
import type { EngineTransport } from './vpn-config'
import { pluginPeers } from './plugin-peers'
import { nzbPeers } from './nzb-peers'
import { WEBRTC_PEERS } from './vpn-config'
import { ownSockets, relaySockets } from './relay-sockets'
import { forPage } from '../i18n/said'

/** The page names the worker `direct` when the VPN is off. */
export const vpn = !(WEBRTC_PEERS && self.name === 'direct')
export const deviceSockets = vpn ? null : ownSockets()
export const sockets = deviceSockets ?? relaySockets()
export const transport = (): EngineTransport => !deviceSockets ? 'relay' : deviceSockets.open() ? 'device' : 'direct'

export let session: Session | null = null
export const setSession = (live: Session) => { session = live }
export const plugins = pluginPeers()
export const nzb = nzbPeers(plugins, sockets.net)
export let storage: MeasurableStorage | null = null
export const setStorage = (backend: MeasurableStorage) => { storage = backend }

/**
 * The folders the person granted, the one new films go to first. A page that holds permitted handles pushes them in, as
 * a grant belongs to a realm and lapses with a reload, so none is an ordinary state.
 */
export let folders: readonly FileSystemDirectoryHandle[] = []
/** While the browser has yet to allow a folder or a found file again: a file in none of `folders` may be there. */
export let waiting = true
export const setFolders = (offered: readonly FileSystemDirectoryHandle[], more: boolean) => { folders = offered; waiting = more }
/** The files found elsewhere than at their path in a folder, by the torrent's save path. */
export const placesByPath = new Map<string, Places>()
/** When each file was last written as its pieces were checked (`writtenKey`), by save path, for one made here too. */
export const writtenByPath = new Map<string, Record<number, number>>()
/**
 * The files each created torrent is served from, by save path, in the torrent's order with `null` at every pad file:
 * libtorrent reads by that index, so a dense array would serve another file's bytes from the first pad on, with no
 * error. The page keeps the durable copy, as regaining a lapsed grant needs a gesture.
 */
export const sourceHandles = new Map<string, (SourceRef | null)[]>()

export const handles: number[] = []
/** All that is kept by handle, for {@link untrack} to clear: a torrent added again gets the number it had before. */
const perHandle: { delete: (h: number) => boolean }[] = []
export const byHandle = <T>() => { const map = new Map<number, T>(); perHandle.push(map); return map }
export const handleSet = () => { const set = new Set<number>(); perHandle.push(set); return set }
export const magnetByHandle = byHandle<string>()
export const infoHashByHandle = byHandle<string>()
export const savePathByHandle = byHandle<string>()
export const initialWebSeedsByHandle = byHandle<string[]>()
export const webSeedsVersion = byHandle<number>()

// a torrent that finds no WebRTC peer is ordinary where there are no others, and kicking it only tells its trackers stopped
export const recovery = createRecoveryTracker(() => transport() !== 'direct')

// the engine's -1 (empty input) and -2 (unparseable) come back as the top of the unsigned range
export const addFailed = (handle: number) => handle >= 0xFFFFFF00
export const NOT_ADDED = -2 >>> 0

/** For every magnet, typed, stored or synced. One naming two torrents gets the engine's own -2, not the last one. */
export const addMagnet = (live: Session, magnet: string, savePath: string): number =>
  magnetInfoHash(magnet) ? live.addMagnet(magnet, savePath) : NOT_ADDED

/** What a page sends. Each command reads the fields it knows. */
export type Message = any

export const post = (msg: any, transfer?: Transferable[]) => (self as any).postMessage(msg, transfer ?? [])

/** Every pump goes through here. Only who sent wrong bytes is heard, as other failures arrive on the status. */
export const pumpAlerts = (live: Session) => plugins.hear(live.popAlerts())

// temporary torrents: their bytes are a cache, the only ones the budget pass ever deletes
export const ephemeralHandles = handleSet()

export const needsRootEntry = handleSet()

export const rootEntriesOf = (h: number): string[] => {
  const files = session?.files(h)
  if (!files) return []
  const names = files.files.map((f) => f.path.split('/').filter(Boolean)[0]).filter(Boolean) as string[]
  return [...new Set(names)]
}

export const track = (h: number, magnet: string, ih: string | null, savePath: string, ephemeral = false) => {
  if (!handles.includes(h)) { handles.push(h); writtenByPath.delete(savePath) }
  magnetByHandle.set(h, magnet)
  if (ih) { infoHashByHandle.set(h, ih); needsRootEntry.add(h) }
  savePathByHandle.set(h, savePath)
  if (ephemeral) ephemeralHandles.add(h); else ephemeralHandles.delete(h)
}
export const untrack = (h: number) => {
  const i = handles.indexOf(h); if (i >= 0) handles.splice(i, 1)
  nzb.stopHandle(h)
  plugins.stopHandle(h)
  recovery.forget(h)
  for (const kept of perHandle) kept.delete(h)
}

/** Whether the browser had no room for what this torrent last wrote. */
export const isRefused = (h: number): boolean => {
  const files = session?.files(h)
  return !!files && storage?.refusedFile(files.storageIndex) !== undefined
}
// Firefox counts a delete a moment after it
const FREED_MS = 1_000
/** What stopped for want of room goes on once files are gone: its own next try can be five minutes away. */
export const retryRefused = () => {
  for (const h of handles) if (recovery.state(h) && isRefused(h)) recovery.retry(h, Date.now() + FREED_MS)
}

export const handleOf = (ih: string | null | undefined): number | undefined =>
  handles.find((h) => sameInfoHash(infoHashByHandle.get(h), ih))

/**
 * What each torrent downloads when nobody is watching it. Kept here and in the list entry, as the engine's copy does
 * not survive: `applyViewing` clears the priorities of any torrent with no viewer, on a restore too.
 */
export const planByHandle = byHandle<{ wanted?: number[], firstLast?: boolean }>()

// why a read failed, which the download page shows the viewer after "The download stopped:"
export const TORRENT_REMOVED = forPage.formatMessage({ id: 'torrent removed', defaultMessage: 'torrent removed' })
export const TORRENT_PAUSED = forPage.formatMessage({ id: 'torrent paused', defaultMessage: 'torrent paused' })

export const readsByHandle = byHandle<Map<number, { fileIndex: number, offset: number, len: number, viewer?: string }>>()
// a player that closes cancels none of its reads, so a read whose viewer has left waits for nobody
export const waitedOn = (h: number) => [...readsByHandle.get(h)?.values() ?? []].some((r) => !r.viewer || viewers.get(h)?.has(r.viewer))

export const failReads = (h: number, error: Said) => {
  const ids = readsByHandle.get(h)
  if (!ids?.size) return
  for (const id of ids.keys()) post({ type: 'read-error', id, error })
  ids.clear()
}

/**
 * `held` claims the torrent without wanting its bytes: an open download page, whose torrent must not be evicted.
 * `bulk` is a save or a zip, which wants throughput and gets no piece deadlines: with them libtorrent asks several
 * peers for one block and discards the losers, 879 MB of a 1446 MB torrent against 8 MB without (2026-09-02).
 * `prepare` marks the file a page expects to play next: only its head and last `READ_SIZE` are wanted. On a torrent of
 * its own it starts at once, under `prepareCap` while players still download; in a playing one it waits for them.
 * `needs` names the files a save has yet to read, in its order, so those it has written may give up their room. A bulk
 * claim without it keeps the whole torrent.
 * `index` is where a player's read of the index at the end of its file starts, until its playhead moves.
 */
export type Viewer = { fileIndex: number, fromOffset: number, index?: number, held?: boolean, bulk?: boolean, prepare?: boolean, needs?: number[] }
export const viewers = byHandle<Map<string, Viewer>>()

// Commands read, modify and write one stored list across awaits, so two of them interleaving can drop an entry.
let commands: Promise<void> = Promise.resolve()
export const inLane = (step: () => Promise<void>) =>
  (commands = commands.then(step).catch((err) => console.error('[worker] a step of the engine failed', err)))
