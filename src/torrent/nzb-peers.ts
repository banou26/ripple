import type { Session } from 'libtorrent-wasm'
import { createNzbReader, NntpPool, type NntpServerConfig } from './nntp'
import { matchNzbFiles, parseNzb } from './nzb'
import type { pluginPeers } from './plugin-peers'

export type WebSeedInfo = {
  url: string
  kind: 'url' | 'nzb'
  protocol: 'http' | 'https' | 'nntp'
  name?: string
  active: boolean
  removable: boolean
}

type AttachedNzb = {
  handle: number
  uri: string
  name: string
  pool: NntpPool
}

export const nzbPeers = (plugins: ReturnType<typeof pluginPeers>, net: { connect: (options: { host: string, port: number }) => any }) => {
  const attached = new Map<string, AttachedNzb>()
  let seq = 0

  const dropEntry = (key: string) => {
    const entry = attached.get(key)
    if (!entry) return false
    attached.delete(key)
    plugins.stop(entry.handle, entry.uri)
    entry.pool.close()
    return true
  }

  return {
    add: (session: Session, handle: number, name: string, xml: string, server: NntpServerConfig): { uri: string, matchedFiles: number } => {
      const files = session.files(handle)
      if (!files) throw new Error('Torrent metadata is not ready yet')
      const parsed = parseNzb(xml)
      if (!parsed.length) throw new Error('No files found in NZB')
      const matched = matchNzbFiles(parsed, files)
      if (!matched.size) throw new Error('No matching files in NZB')

      const uri = `nzb:${++seq}`
      const label = name.trim() || parsed[0]!.name || uri
      const pool = new NntpPool(net, server)
      const readers = new Map<number, ReturnType<typeof createNzbReader>>()
      for (const [index, nzbFile] of matched) readers.set(index, createNzbReader(nzbFile, pool))

      attached.set(`${handle}:${uri}`, { handle, uri, name: label, pool })
      plugins.serveReader(session, {
        handle,
        uri,
        name: label,
        files: [...matched.keys()],
        kind: 'nzb',
        read: (file, offset, length, signal) => {
          const reader = readers.get(file)
          return reader ? reader(offset, length, signal) : Promise.resolve(undefined)
        },
      })
      return { uri, matchedFiles: matched.size }
    },
    remove: (handle: number, uri: string): boolean => dropEntry(`${handle}:${uri}`),
    stopHandle: (handle: number) => {
      for (const key of [...attached.keys()]) if (key.startsWith(`${handle}:`)) dropEntry(key)
    },
    list: (handle: number): WebSeedInfo[] => {
      const out: WebSeedInfo[] = []
      for (const entry of attached.values()) {
        if (entry.handle !== handle) continue
        out.push({
          url: entry.uri,
          kind: 'nzb',
          protocol: 'nntp',
          name: entry.name,
          active: plugins.active(handle, entry.uri),
          removable: true,
        })
      }
      return out
    },
    closeAll: () => {
      for (const key of [...attached.keys()]) dropEntry(key)
    },
  }
}
