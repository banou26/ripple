import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { DownloadUnavailableError, saveTorrentEntriesAsZipToDisk, saveTorrentFileToDisk } from '../../src/torrent/save-file'

/**
 * A save asks for its torrent by the number one engine gave it, and the next engine may give that number to another
 * torrent. Here an engine is the torrents it has listed, by their numbers, and a read answers with the first digit of the
 * torrent that number is then.
 */
const MINE = '1'.repeat(40)
const OTHER = '2'.repeat(40)
/** What a save reads first. */
const FIRST = 256 * 1024
const listeners = { reset: new Set<() => void>(), state: new Set<(torrents: TorrentSnapshot[]) => void>() }
let engine: Record<number, string>
let state: TorrentSnapshot[]
/** What each engine was asked for, and whether the engine answers or leaves its reads waiting. */
let asked: string[]
let answers: boolean
let waiting: ((error: Error) => void)[]

const on = <T>(set: Set<T>) => (listener: T) => { set.add(listener); return () => { set.delete(listener) } }
const client = {
  onEngineReset: on(listeners.reset),
  onState: (listener: (torrents: TorrentSnapshot[]) => void) => { if (state.length) listener(state); return on(listeners.state)(listener) },
  read: (handle: number, file: number, offset: number, length: number) => {
    asked.push(`${engine[handle]?.[0]} file ${file} at ${offset}`)
    return answers
      ? Promise.resolve(new Uint8Array(length).fill(Number(engine[handle]![0])))
      : new Promise<Uint8Array>((_, reject) => { waiting.push(reject) })
  },
} as unknown as TorrentClient

/** Says what the running engine has, with the files of every torrent known unless named in `bare`. */
const lists = (torrents: Record<number, string>, bare: string[] = []) => {
  engine = torrents
  state = Object.entries(torrents).map(([handle, hash]) => ({
    handle: Number(handle), magnet: `magnet:?xt=urn:btih:${hash}`, files: bare.includes(hash) ? null : { files: [{}] },
  } as unknown as TorrentSnapshot))
  for (const listener of [...listeners.state]) listener(state)
}

/** The running engine ends, its reads with it, and nothing is listed until the next one says what it has. */
const engineEnds = () => {
  engine = {}
  state = []
  for (const reject of waiting.splice(0)) reject(new Error('the engine behind this tab was replaced'))
  for (const listener of [...listeners.reset]) listener()
}

/** The size of the file a save made and the torrents its bytes are from, or what the save says it ended in. */
let saved: Blob | null
const outcome = (save: Promise<void>) => save.then(
  async () => {
    const bytes = new Uint8Array(await saved!.arrayBuffer())
    return { size: bytes.length, from: [...new Set([bytes[0], bytes[FIRST - 1], bytes[FIRST], bytes.at(-1)])] }
  },
  (error: unknown) => (error instanceof DownloadUnavailableError ? error.message : error),
)
const SIZE = FIRST + 4
const film = () => saveTorrentFileToDisk(client, 5, 0, 'Pack/a.bin', SIZE)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', { createElement: () => ({ click () {}, remove () {} }), body: { appendChild () {} } })
  saved = null
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { saved = blob as Blob; return 'blob:' })
  waiting = []
  asked = []
  answers = true
  listeners.state.clear()
  state = []
  lists({ 5: MINE })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('goes on in the next engine where it was, under the number that engine gives its torrent', async () => {
  answers = false
  const save = outcome(film())
  await vi.waitFor(() => { expect(asked).toEqual(['1 file 0 at 0']) })
  engineEnds()
  // the number it knew is another torrent's now, and its own has yet to come back, then without its files
  lists({ 5: OTHER })
  await vi.advanceTimersByTimeAsync(5_000)
  lists({ 5: OTHER, 6: MINE }, [MINE])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(asked, 'it read what was not there, or another torrent').toHaveLength(1)

  answers = true
  lists({ 5: OTHER, 6: MINE })
  await vi.runAllTimersAsync()
  expect(await save).toEqual({ size: SIZE, from: [1] })
  expect(asked).toEqual(['1 file 0 at 0', '1 file 0 at 0', `1 file 0 at ${FIRST}`])
  expect([listeners.reset.size, listeners.state.size], 'it still listens').toEqual([0, 0])
})

it('goes on when the engine ends between two reads', async () => {
  const read = client.read
  let reads = 0
  const save = outcome(saveTorrentFileToDisk({
    ...client,
    read: async (...args: Parameters<TorrentClient['read']>) => {
      const bytes = await read(...args)
      if (++reads === 1) { engineEnds(); setTimeout(() => lists({ 5: OTHER, 6: MINE }), 3_000) }
      return bytes
    },
  } as TorrentClient, 5, 0, 'Pack/a.bin', SIZE))
  await vi.runAllTimersAsync()
  expect(await save).toEqual({ size: SIZE, from: [1] })
  expect(asked).toEqual(['1 file 0 at 0', `1 file 0 at ${FIRST}`])
})

it('goes on when the same engine lists its torrent under another number, as after a move to another folder', async () => {
  answers = false
  const save = outcome(film())
  await vi.waitFor(() => { expect(waiting).toHaveLength(1) })
  lists({ 6: MINE })
  waiting.shift()!(new Error('torrent removed'))
  answers = true
  await vi.runAllTimersAsync()
  expect(await save).toEqual({ size: SIZE, from: [1] })
})

it('goes on with a zip, whose files it takes from the next engine too', async () => {
  answers = false
  const save = outcome(saveTorrentEntriesAsZipToDisk(client, 5, 'Pack', [{ index: 0, path: 'Pack/a.bin', size: 4 }, { index: 2, path: 'Pack/c.bin', size: 4 }]))
  await vi.waitFor(() => { expect(asked).toEqual(['1 file 0 at 0']) })
  engineEnds()
  answers = true
  lists({ 5: OTHER, 6: MINE })
  await vi.runAllTimersAsync()
  await save
  expect(asked).toEqual(['1 file 0 at 0', '1 file 0 at 0', '1 file 2 at 0'])
  expect(saved, 'no zip was made').not.toBeNull()
})

it('waits through any number of engines, as with the VPN switched back and forth while nobody has the file', async () => {
  answers = false
  const save = outcome(film())
  for (let engines = 0; engines < 10; engines++) {
    await vi.waitFor(() => { expect(waiting).toHaveLength(1) })
    engineEnds()
    lists({ [10 + engines]: MINE })
    await vi.advanceTimersByTimeAsync(2_000)
  }
  answers = true
  engineEnds()
  lists({ 30: MINE })
  await vi.runAllTimersAsync()
  expect(await save).toEqual({ size: SIZE, from: [1] })
})

it('reads nothing for a number of an engine that is gone, which the next one may give to another torrent', async () => {
  engineEnds()
  const save = outcome(film())
  lists({ 5: OTHER })
  await vi.runAllTimersAsync()
  expect(await save).toBe('The download stopped. Start it again.')
  expect(asked).toEqual([])
})

it('ends as before when its torrent is removed under it', async () => {
  answers = false
  const save = outcome(film())
  for (let tries = 0; tries < 4; tries++) {
    await vi.waitFor(() => { expect(waiting).toHaveLength(1) })
    lists({ 6: OTHER })
    waiting.shift()!(new Error('torrent removed'))
    await vi.advanceTimersByTimeAsync(5_000)
  }
  await vi.runAllTimersAsync()
  expect(String(await save)).toContain('torrent removed')
  expect(asked).toHaveLength(4)
})

it('ends once the next engine has had a minute and does not have its torrent, and says to start it again', async () => {
  answers = false
  const save = outcome(film())
  await vi.waitFor(() => { expect(waiting).toHaveLength(1) })
  engineEnds()
  lists({ 5: OTHER })
  await vi.runAllTimersAsync()
  expect(await save).toBe('The download stopped. Start it again.')
  expect(asked, 'it read another torrent').toHaveLength(1)
  expect([listeners.reset.size, listeners.state.size], 'it still listens').toEqual([0, 0])
})
