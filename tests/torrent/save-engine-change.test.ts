import type { TorrentClient } from '../../src/torrent/client'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { isSaveCancelled, saveTorrentEntriesAsZipToDisk, saveTorrentFileToDisk } from '../../src/torrent/save-file'

/**
 * A save asks for its torrent by the number one engine gave it, and the next engine may give that number to another
 * torrent. Here the first engine goes before it has answered, and the next answers every read.
 */
const listeners = new Set<() => void>()
let waiting: ((error: Error) => void)[]
let replaced: boolean
/** How many reads the next engine answered. */
let taken: number
const client = {
  onEngineReset: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  read: async (_handle: number, _file: number, _offset: number, length: number) => {
    if (!replaced) return new Promise((_, reject) => { waiting.push(reject) })
    taken++
    return new Uint8Array(length)
  },
} as unknown as TorrentClient

const FILE = { index: 0, path: 'Pack/a.bin', size: 4 }
const saves: [string, (signal?: AbortSignal) => Promise<void>][] = [
  ['file', (signal) => saveTorrentFileToDisk(client, 1, FILE.index, FILE.path, FILE.size, undefined, { signal })],
  ['zip', (signal) => saveTorrentEntriesAsZipToDisk(client, 1, 'Pack', [FILE], undefined, { signal })],
]

/** Replaces the engine under a save, and answers with how it ended: of one that was stopped, nothing is said. */
const replaceUnder = async (save: Promise<void>) => {
  const ended = save.then(() => 'saved', (error: unknown) => (isSaveCancelled(error) ? 'stopped' : 'failed'))
  await vi.waitFor(() => { expect(waiting).toHaveLength(1) })
  replaced = true
  waiting[0]!(new Error('the engine behind this tab was replaced'))
  for (const listener of [...listeners]) listener()
  // the pauses between tries
  await vi.runAllTimersAsync()
  return ended
}

beforeEach(() => {
  vi.useFakeTimers()
  waiting = []
  replaced = false
  taken = 0
})
afterEach(() => { vi.useRealTimers() })

it.each(saves)('a %s being saved fails once another engine takes over, rather than take its bytes', async (_, save) => {
  const ended = await replaceUnder(save())
  expect({ ended, taken, listeners: listeners.size }).toEqual({ ended: 'failed', taken: 0, listeners: 0 })
})

it.each(saves)('a %s the page stops itself on that change reads as stopped, so the page\'s own words stand', async (_, save) => {
  const page = new AbortController()
  const off = client.onEngineReset(() => page.abort(new DOMException('stopped', 'AbortError')))
  expect(await replaceUnder(save(page.signal))).toBe('stopped')
  off()
})
