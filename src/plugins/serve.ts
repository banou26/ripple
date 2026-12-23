import type { PluginTorrent, Served } from './contract'
import type { Feed } from './feed'
import type { TorrentClient, TorrentSnapshot } from '../torrent/client'
import type { PluginAnswer, PluginRead } from '../torrent/plugin-peers'
import type { Torrent } from '../torrent/types'

import { isDownloading } from '../torrent/types'
import { isOn, subscribeAnswers } from './switches'

/** How long a plugin gets to say what it can send of a torrent. */
export const SERVE_MS = 30_000

const isServed = (answer: unknown): answer is Served => {
  const { files, read } = (answer ?? {}) as Partial<Served>
  return typeof read === 'function' && (files === undefined || (Array.isArray(files) && files.every(Number.isInteger)))
}

/** What the engine takes from the plugin for one torrent. */
type Stream = {
  files?: number[]
  /** Its last read failed or was ended, and the engine may wait minutes before the next. */
  failed: boolean
  end: () => void
}
/** A torrent the plugin was asked about. */
type Part = {
  /** The newest question it answered: an answer to an earlier one that comes after it counts for nothing. */
  answered: number
  read?: Served['read']
  stream?: Stream
}

/**
 * Makes the plugin `uri` a peer of each torrent that downloads, while the engine runs in this tab and its switch is on.
 * `ask` is asked once per engine about each; `again` asks anew about all of them, in whichever tab runs the engine, and
 * `stop` ends its part for good.
 */
export const servePlugin = ({ uri, name, client, feed, ask }: {
  uri: string
  name: Promise<string>
  client: TorrentClient
  feed: Feed
  ask: (torrent: PluginTorrent) => Promise<unknown>
}): { again: () => void, stop: () => void } => {
  /** By the engine's handle. */
  const asked = new Map<number, Part>()
  let questions = 0
  let torrents: TorrentSnapshot[] = []
  let on = false

  const drop = (handle: number) => {
    asked.get(handle)?.stream?.end()
    asked.delete(handle)
  }

  const join = async (handle: number, part: Part) => {
    const question = ++questions
    const row = (await feed.rows()).find((t): t is Torrent & { infoHash: string } => t.id === String(handle) && !!t.infoHash)
    const torrent = row && await feed.project(row)
    if (asked.get(handle) !== part) return
    // a .torrent that only the engine can read has no hash for a moment, and the next state looks again
    if (!torrent) return drop(handle)
    const answer = await ask(torrent)
    const served = isServed(answer) ? answer : undefined
    const command = { handle, uri, name: await name, files: served?.files }
    if (asked.get(handle) !== part || question < part.answered) return
    part.answered = question
    part.read = served?.read
    // a stream that sends goes on while its files stay the same, since the engine starts every new one slowly
    if (served && part.stream && !part.stream.failed && String(served.files) === String(part.stream.files)) return
    part.stream?.end()
    part.stream = undefined
    if (!served) return
    const { port1: port, port2 } = new MessageChannel()
    const reads = new Map<number, AbortController>()
    const end = () => {
      port.postMessage(null)
      for (const read of reads.values()) read.abort()
    }
    const stream: Stream = part.stream = { files: served.files, failed: false, end }
    port.onmessage = async ({ data: read }: MessageEvent<PluginRead>) => {
      stream.failed = 'abort' in read
      if ('abort' in read) return reads.get(read.id)?.abort()
      const abort = new AbortController()
      reads.set(read.id, abort)
      const bytes = await isOn(uri, 'serve')
        .then((still) => still ? part.read?.(read.file, read.offset, read.length, { signal: abort.signal }) : undefined)
        .catch(() => undefined)
      reads.delete(read.id)
      // the channel that carries the signal to the plugin stays open until it aborts
      abort.abort()
      const data = bytes instanceof Uint8Array && bytes.length === read.length ? bytes : undefined
      if (!data) stream.failed = true
      port.postMessage({ id: read.id, data } satisfies PluginAnswer, data ? [data.buffer] : [])
    }
    client.serve({ ...command, port: port2 })
  }

  const look = () => {
    for (const handle of asked.keys()) if (!on || !torrents.some((torrent) => torrent.handle === handle)) drop(handle)
    if (!on || !client.owns()) return
    for (const { handle, files, status } of torrents) {
      if (!files || !isDownloading(status) || asked.has(handle)) continue
      const part: Part = { answered: 0 }
      asked.set(handle, part)
      void join(handle, part)
    }
  }
  const again = () => {
    for (const [handle, part] of asked) {
      if (isDownloading(torrents.find((torrent) => torrent.handle === handle)?.status)) void join(handle, part)
      // asked about once it downloads again
      else drop(handle)
    }
  }
  const answered = async () => { on = await isOn(uri, 'serve'); look() }

  void answered()
  const tabs = new BroadcastChannel(`ripple:plugin-serve:${uri}`)
  tabs.onmessage = again
  const offs = [
    client.onState((now) => { torrents = now; look() }),
    client.onEngineReset(() => { torrents = []; look() }),
    subscribeAnswers(() => { void answered() }),
  ]
  return {
    again: () => { tabs.postMessage(null); again() },
    stop: () => { tabs.close(); for (const off of offs) off(); torrents = []; look() },
  }
}
