import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { ENGINE_CHANGE_MS, usePlayerTorrent } from '../../src/torrent/use-player-torrent'
import { showEnglish, showIn } from '../i18n/show-in'

import de from '../../src/locales/de.json'

const listeners = vi.hoisted(() => ({
  state: (_: TorrentSnapshot[]) => {},
  reset: () => {},
  watch: vi.fn(),
  unwatch: vi.fn(),
  resume: vi.fn(),
  read: vi.fn(),
  add: vi.fn(),
  unavailable: null as null | (() => void),
  failed: null as null | ((error: { message: string, fatal: boolean }) => void),
  full: null as null | ((full: boolean | 'kept') => void),
}))
vi.mock('../../src/torrent/client', () => ({
  getTorrentClient: () => client,
}))
const client = {
  newViewerId: () => 'player',
  addMagnet: listeners.add,
  onStorageUnavailable: (cb: () => void) => { listeners.unavailable = cb; return () => {} },
  onWorkerError: (cb: NonNullable<typeof listeners.failed>) => { listeners.failed = cb; return () => {} },
  onStorageFull: (cb: NonNullable<typeof listeners.full>) => { listeners.full = cb; return () => {} },
  onState: (cb: typeof listeners.state) => { listeners.state = cb; return () => {} },
  onEngineReset: (cb: typeof listeners.reset) => { listeners.reset = cb; return () => {} },
  watch: listeners.watch,
  unwatch: listeners.unwatch,
  resume: listeners.resume,
  read: listeners.read,
}
const MAGNET = `magnet:?xt=urn:btih:${'a'.repeat(40)}`
// a malformed hash, and two torrents in one link
const UNREADABLE = ['magnet:?xt=urn:btih:08ada5a7', `magnet:?xt=urn:btih:${'1a'.repeat(20)}&xt.1=urn:btih:${'2b'.repeat(20)}`]
const Harness = ({ fileIndex = 1 }: { fileIndex?: number }) => {
  usePlayerTorrent(MAGNET, fileIndex)
  return <div />
}

it('claims before metadata, claims once per engine, and releases on file changes', async () => {
  const screen = await render(<Harness />)
  const snapshot = { handle: 7, magnet: MAGNET, files: null } as TorrentSnapshot
  listeners.state([snapshot])
  expect(listeners.watch).toHaveBeenCalledExactlyOnceWith('player', 7, 1)
  listeners.state([snapshot])
  expect(listeners.watch).toHaveBeenCalledTimes(1)

  listeners.reset()
  listeners.state([{ ...snapshot, handle: 8 }])
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 8, 1)
  expect(listeners.watch).toHaveBeenCalledTimes(2)

  await screen.rerender(<Harness fileIndex={2} />)
  expect(listeners.unwatch).toHaveBeenCalledWith('player')
  listeners.state([{ ...snapshot, handle: 8 }])
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 8, 2)
  await screen.unmount()
  expect(listeners.unwatch).toHaveBeenCalledTimes(2)
})

it('claims the torrent a link names in base32 when the engine lists it in hex', async () => {
  listeners.watch.mockClear()
  // MAGNET's hash, in base32
  const Spelled = () => { usePlayerTorrent(`magnet:?xt=urn:btih:${'VK'.repeat(16)}`, 1); return <div /> }
  const screen = await render(<Spelled />)
  listeners.state([
    { handle: 3, magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}`, files: null } as TorrentSnapshot,
    { handle: 9, magnet: MAGNET, files: null } as TorrentSnapshot,
  ])
  expect(listeners.watch).toHaveBeenCalledExactlyOnceWith('player', 9, 1)
  await screen.unmount()
})

// the engine tells every tab it refused a link, and an open library shows that
it('sends the engine no link it cannot add, and says that link cannot be read', async () => {
  listeners.add.mockClear()
  const Shown = ({ magnet }: { magnet?: string }) => <p>{`unreadable ${usePlayerTorrent(magnet, undefined).unreadable}`}</p>
  const screen = await render(<Shown />)
  await expect.element(screen.getByText('unreadable true')).toBeInTheDocument()
  for (const magnet of UNREADABLE) {
    await screen.rerender(<Shown magnet={magnet} />)
    await expect.element(screen.getByText('unreadable true'), { message: magnet }).toBeInTheDocument()
  }

  // THE CONTROL: a link it can read is added, and by then each link before it has been through the hook's effect
  await screen.rerender(<Shown magnet={MAGNET} />)
  await expect.element(screen.getByText('unreadable false')).toBeInTheDocument()
  await expect.poll(() => listeners.add.mock.calls).toEqual([[MAGNET, { ephemeral: true }]])
  await screen.unmount()
})

// Stub plays a temporary film in the room downloads the person keeps leave, while the reserve stops one of those
it('is out of storage space when only the person\'s own downloads are, for their torrent and not a temporary one', async () => {
  const Full = () => <p>{`full ${usePlayerTorrent(MAGNET, 0).storageFull}`}</p>
  const screen = await render(<Full />)
  const kept = { handle: 7, magnet: MAGNET, files: null, ephemeral: false } as TorrentSnapshot
  listeners.state([kept])
  listeners.full!('kept')
  await expect.element(screen.getByText('full true')).toBeInTheDocument()

  listeners.state([{ ...kept, ephemeral: true }])
  await expect.element(screen.getByText('full false')).toBeInTheDocument()

  // THE CONTROL: a temporary torrent is stopped once it has no room either
  listeners.full!(true)
  await expect.element(screen.getByText('full true')).toBeInTheDocument()
  listeners.full!(false)
  await screen.unmount()
})

// a film release with a special ahead of the film, opened by a link that names no file, the way
// the stub plugin opens every release
const RELEASE = {
  storageIndex: 0,
  pieceLength: 1 << 20,
  numPieces: 2100,
  totalSize: 2_200_000_000,
  contentSize: 2_200_000_000,
  files: [
    { path: 'Feature/Feature.Extra.SP01.mkv', size: 200_000_000, offset: 0, pad: false },
    { path: 'Feature/Feature.mkv', size: 2_000_000_000, offset: 200_000_000, pad: false },
  ],
}

const Played = ({ fileIndex }: { fileIndex?: number }) => {
  const { fileIndex: played } = usePlayerTorrent(MAGNET, fileIndex)
  return <div data-testid="played">{played}</div>
}

it('plays the video file when the link names none, not the first file', async () => {
  listeners.watch.mockClear()
  const screen = await render(<Played />)
  const snapshot = { handle: 7, magnet: MAGNET, files: null } as TorrentSnapshot
  listeners.state([snapshot])
  // nothing says which file is the film until the layout lands, and a claim keeps the torrent alive
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 7, 0)

  listeners.state([{ ...snapshot, files: RELEASE }])
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 7, 1)
  await expect.element(screen.getByTestId('played')).toHaveTextContent('1')
  listeners.state([{ ...snapshot, files: RELEASE }])
  expect(listeners.watch).toHaveBeenCalledTimes(2)
  await screen.unmount()
})

it('plays the file a link names, even when another one is bigger', async () => {
  listeners.watch.mockClear()
  const screen = await render(<Played fileIndex={0} />)
  listeners.state([{ handle: 7, magnet: MAGNET, files: RELEASE } as TorrentSnapshot])
  expect(listeners.watch).toHaveBeenCalledExactlyOnceWith('player', 7, 0)
  await expect.element(screen.getByTestId('played')).toHaveTextContent('0')
  await screen.unmount()
})

/*
 * A change of engine under a player: the VPN switched, an update, another tab taking the engine over. A read
 * that fails is an error the player draws over the picture and keeps in its list, so a read outlives the
 * change: it waits for the next engine to list the torrent and is asked of that one.
 */
it('plays the video file when the link names one the torrent does not have', async () => {
  listeners.watch.mockClear()
  const screen = await render(<Played fileIndex={7} />)
  listeners.state([{ handle: 7, magnet: MAGNET, files: RELEASE } as TorrentSnapshot])
  await expect.element(screen.getByTestId('played')).toHaveTextContent('1')
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 7, 1)
  await screen.unmount()
})

describe('opened on a paused download', () => {
  const FILM = {
    storageIndex: 0, pieceLength: 1 << 20, numPieces: 8, totalSize: 8 << 20, contentSize: 8 << 20,
    files: [{ path: 'Film.mkv', size: 8 << 20, offset: 0, pad: false }],
  }
  const paused = (pieces: number, over: object = {}) => ({
    handle: 7, magnet: MAGNET, userPaused: true, files: FILM, status: { hasMetadata: true },
    bitfield: { numPieces: 8, pieceLength: 1 << 20, length: 8, pieces: new Uint8Array([pieces]) },
    ...over,
  }) as unknown as TorrentSnapshot
  const open = async (...states: TorrentSnapshot[]) => {
    listeners.resume.mockClear()
    const screen = await render(<Played />)
    for (const state of states) listeners.state([state])
    return screen
  }

  it('goes on with it, once, so a pause pressed later holds', async () => {
    const screen = await open(paused(0xf0))
    expect(listeners.resume).toHaveBeenCalledExactlyOnceWith(7)
    listeners.state([paused(0xf0, { userPaused: false })])
    listeners.state([paused(0xf0)])
    expect(listeners.resume).toHaveBeenCalledTimes(1)
    await screen.unmount()
  })

  it('goes on with one paused before its files were known', async () => {
    const screen = await open(paused(0, { files: null, bitfield: null, status: { hasMetadata: false } }))
    expect(listeners.resume).toHaveBeenCalledExactlyOnceWith(7)
    await screen.unmount()
  })

  it('leaves a finished one paused, also when the engine is still learning its files', async () => {
    const screen = await open(paused(0xff, { files: null }), paused(0xff))
    expect(listeners.resume).not.toHaveBeenCalled()
    await screen.unmount()
  })
})

describe('a read across a change of engine', () => {
  let reader: ReturnType<typeof usePlayerTorrent>
  const Reader = () => {
    reader = usePlayerTorrent(MAGNET, 0)
    return <div />
  }
  const listed = (handle: number) => listeners.state([{ handle, magnet: MAGNET, files: RELEASE } as TorrentSnapshot])
  // what an engine answers: the bytes asked for, each one its handle
  const answer = async (handle: number, _file: number, _offset: number, length: number) => new Uint8Array(length).fill(handle)
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))

  afterEach(() => { vi.useRealTimers() })

  it('ends both readers waiting on the next engine as soon as the player closes', async () => {
    listeners.read.mockReset()
    const screen = await render(<Reader />)
    listed(7)
    listeners.reset()
    const stopped: string[] = []
    for (const read of [reader.read, reader.readQuiet]) {
      void read(0, 20).catch((error: DOMException) => stopped.push(error.name))
    }
    await screen.unmount()
    await expect.poll(() => stopped).toEqual(['AbortError', 'AbortError'])
    expect(listeners.read).not.toHaveBeenCalled()
  })

  it('keeps preview and volume reads out of the playback window and drops cached bytes on close', async () => {
    listeners.read.mockReset().mockImplementation(answer)
    const screen = await render(<Reader />)
    listed(7)
    await reader.read(0, 20)
    listeners.watch.mockClear()
    for (const offset of [0, 100, 200, 300]) await reader.readQuiet(offset, 10)
    expect(listeners.watch).not.toHaveBeenCalled()
    expect(listeners.read.mock.calls.map((call) => call[4])).toEqual([true, false, false, false, false])
    expect(new Uint8Array(await reader.read(4, 8))).toEqual(new Uint8Array(8).fill(7))
    expect(listeners.read).toHaveBeenCalledTimes(5)
    expect(listeners.watch).toHaveBeenCalledWith('player', 7, 0, 4, 8)
    await screen.unmount()
    await expect(reader.read(4, 8)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('asks the next engine for a read the engine was replaced under, and for one asked in between', async () => {
    listeners.read.mockReset()
    const screen = await render(<Reader />)
    listed(7)

    let fail = (_: Error) => {}
    listeners.read.mockImplementationOnce(() => new Promise<Uint8Array>((_, reject) => { fail = reject }))
    const under = reader.read(0, 100)
    await expect.poll(() => listeners.read.mock.calls).toEqual([[7, 0, 0, 100, true, 'player', expect.any(AbortSignal), true]])
    // as the client does when it replaces its engine: the reset, and every read it had is rejected
    listeners.reset()
    fail(new Error('the engine behind this tab was replaced'))
    const between = reader.read(100, 50)
    await pause()
    expect(listeners.read, 'a read was asked of an engine that is gone').toHaveBeenCalledTimes(1)

    listeners.read.mockImplementation(answer)
    // the next engine lists the torrent before it knows its files, and refuses a read until it does
    listeners.state([{ handle: 7, magnet: MAGNET, files: null } as TorrentSnapshot])
    const early = reader.read(150, 10)
    await pause()
    expect(listeners.read, 'a read was asked of an engine that does not know the files yet').toHaveBeenCalledTimes(1)
    // it numbers its torrents from one again, so the handle alone says nothing
    listed(7)
    expect(new Uint8Array(await under)).toEqual(new Uint8Array(100).fill(7))
    expect(new Uint8Array(await between)).toEqual(new Uint8Array(50).fill(7))
    expect(new Uint8Array(await early)).toEqual(new Uint8Array(10).fill(7))
    // each asked once of the new engine, in whichever order they came to wait
    expect(listeners.read.mock.calls.slice(1)).toHaveLength(3)
    expect(listeners.read.mock.calls.slice(1)).toEqual(expect.arrayContaining([[7, 0, 0, 100, true, 'player', expect.any(AbortSignal), true], [7, 0, 100, 50, true, 'player', expect.any(AbortSignal), true], [7, 0, 150, 10, true, 'player', expect.any(AbortSignal), true]]))
    await screen.unmount()
  })

  it('ends a read still waiting when the player goes, and tells the engine', async () => {
    listeners.read.mockReset()
    listeners.read.mockImplementation(() => new Promise<Uint8Array>(() => {}))
    const screen = await render(<Reader />)
    listed(7)
    void reader.read(0, 100).catch(() => {})
    await expect.poll(() => listeners.read.mock.calls).toHaveLength(1)
    const signal = listeners.read.mock.calls[0]![6] as AbortSignal
    expect(signal.aborted, 'ended before the player went').toBe(false)
    await screen.unmount()
    expect(signal.aborted, 'the read outlived the player').toBe(true)
  })

  // THE CONTROL: with no change of engine a failed read fails, as it has to for the player to say so
  it('still fails a read the engine could not answer', async () => {
    listeners.read.mockReset()
    const screen = await render(<Reader />)
    listed(7)
    listeners.read.mockRejectedValueOnce(new Error('read timed out after 240000ms'))
    await expect(reader.read(0, 100)).rejects.toThrow('read timed out after 240000ms')
    expect(listeners.read).toHaveBeenCalledTimes(1)
    await screen.unmount()
  })

  it('goes on waiting for the start of a film that comes slowly, until a seek asks for another part', async () => {
    // how the engine ends a read whose piece did not come in 18 rounds of 6 s, the torrent still downloading
    const late = new Error('piece 0 of torrent 7 did not arrive within 6000ms')
    listeners.read.mockReset()
    const screen = await render(<Reader />)
    listed(7)
    listeners.read.mockRejectedValueOnce(late).mockRejectedValueOnce(late).mockImplementation(answer)
    expect(new Uint8Array(await reader.read(0, 100))).toEqual(new Uint8Array(100).fill(7))
    expect(listeners.read).toHaveBeenCalledTimes(3)

    let fail = (_: Error) => {}
    listeners.read.mockImplementationOnce(() => new Promise<Uint8Array>((_, reject) => { fail = reject }))
    const left = reader.read(200, 100)
    await expect.poll(() => listeners.read.mock.calls).toHaveLength(4)
    await reader.read(500, 100)
    fail(late)
    await expect(left, 'asked again for a part nobody waits for').rejects.toThrow('did not arrive')
    expect(listeners.read).toHaveBeenCalledTimes(5)
    await screen.unmount()
  })

  it('gives a read up when no engine lists the torrent again', async () => {
    listeners.read.mockReset()
    const screen = await render(<Reader />)
    listed(7)
    listeners.reset()
    vi.useFakeTimers()
    const waiting = reader.read(0, 100)
    const outcome = vi.fn()
    void waiting.then(outcome, outcome)
    await vi.advanceTimersByTimeAsync(ENGINE_CHANGE_MS - 1)
    expect(outcome, 'given up before an engine had the time to start').not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(waiting).rejects.toThrow('torrent not ready')
    expect(listeners.read).not.toHaveBeenCalled()
    await screen.unmount()
  })
})

// A player that is closed while it starts goes on asking for a moment. Those reads went to the next film's torrent under the
// last one's file number, and what came back was kept for the next player: a decoder's error, after two quick changes of
// episode (2026-12-26)
it('keeps what the last film\'s player still asks for away from the next film', async () => {
  // each byte is the number of its file
  listeners.read.mockReset().mockImplementation(async (_: number, file: number, __: number, length: number) => new Uint8Array(length).fill(file))
  let player!: ReturnType<typeof usePlayerTorrent>
  const Reader = ({ magnet, file }: { magnet: string, file: number }) => { player = usePlayerTorrent(magnet, file); return <div /> }
  const screen = await render(<Reader magnet={MAGNET} file={1} />)
  const last = player
  // it waits for the file list, and the next film's comes first
  const waiting = last.read(0, 100).catch(() => {})
  const next = `magnet:?xt=urn:btih:${'b'.repeat(40)}`
  await screen.rerender(<Reader magnet={next} file={0} />)
  listeners.state([{ handle: 8, magnet: next, files: RELEASE } as TorrentSnapshot])
  await expect(last.read(0, 100)).rejects.toThrow()

  expect([...new Uint8Array(await player.read(0, 10))], 'bytes of another file').toEqual(Array(10).fill(0))
  expect(listeners.read.mock.calls.map(([handle, file]) => [handle, file]), 'asked for the last film\'s player too').toEqual([[8, 0]])
  await screen.unmount()
  void waiting
})

// an engine that has just started lists a restored torrent before it knows its files
it('keeps the layout of its torrent through an engine that does not know it yet, and of no other torrent', async () => {
  listeners.watch.mockClear()
  const Shown = ({ magnet }: { magnet: string }) => {
    const { snapshot, fileIndex } = usePlayerTorrent(magnet, undefined)
    return <div data-testid="shown">{`file ${fileIndex} of ${snapshot?.files?.files.length ?? 'none'}`}</div>
  }
  const screen = await render(<Shown magnet={MAGNET} />)
  listeners.state([{ handle: 7, magnet: MAGNET, files: RELEASE } as TorrentSnapshot])
  await expect.element(screen.getByTestId('shown')).toHaveTextContent('file 1 of 2')

  listeners.reset()
  listeners.state([{ handle: 1, magnet: MAGNET, files: null } as TorrentSnapshot])
  await new Promise((resolve) => setTimeout(resolve, 50))
  await expect.element(screen.getByTestId('shown')).toHaveTextContent('file 1 of 2')
  // the film is claimed in the new engine at once, not the first file until the layout lands
  expect(listeners.watch).toHaveBeenLastCalledWith('player', 1, 1)

  // THE CONTROL: another torrent starts with no layout, whatever the last one had
  const other = `magnet:?xt=urn:btih:${'b'.repeat(40)}`
  await screen.rerender(<Shown magnet={other} />)
  listeners.state([{ handle: 2, magnet: other, files: null } as TorrentSnapshot])
  await expect.element(screen.getByTestId('shown')).toHaveTextContent('file 0 of none')
  await screen.unmount()
})

describe('the player hook\'s words', () => {
  afterEach(showEnglish)

  const Shown = () => <p>{usePlayerTorrent(MAGNET, 0).engineError}</p>

  /** What the hook says when the engine has no storage, then when it stops for good. */
  const said = async () => {
    const words: string[] = []
    for (const fail of [() => listeners.unavailable!(), () => listeners.failed!({ message: 'gone', fatal: true })]) {
      listeners.unavailable = null
      listeners.failed = null
      const screen = await render(<Shown/>)
      await expect.poll(() => listeners.unavailable && listeners.failed).toBeTruthy()
      fail()
      await expect.poll(() => screen.container.textContent).toBeTruthy()
      words.push(screen.container.textContent)
      await screen.unmount()
    }
    return words
  }

  it('takes back what one engine said once the next one starts', async () => {
    const Said = () => {
      const { engineError, storageFull } = usePlayerTorrent(MAGNET, 0)
      return <p>{`${engineError ?? 'running'}, full ${storageFull}`}</p>
    }
    const screen = await render(<Said />)
    listeners.state([{ handle: 7, magnet: MAGNET, files: null } as TorrentSnapshot])
    listeners.failed!({ message: 'gone', fatal: true })
    listeners.full!(true)
    await expect.element(screen.getByText('The download engine stopped. Reload the page to try again., full true')).toBeInTheDocument()
    listeners.reset()
    await expect.element(screen.getByText('running, full false')).toBeInTheDocument()
    await screen.unmount()
  })

  it('says once its torrent was removed in the library, and takes it back when it is added again', async () => {
    const Said = () => <p>{usePlayerTorrent(MAGNET, 0).removed ? 'removed' : 'here'}</p>
    const snapshot = { handle: 7, magnet: MAGNET, files: null } as TorrentSnapshot
    const screen = await render(<Said />)
    const says = async (words: string) => {
      // whatever the last state changes is drawn by then
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.container.textContent).toBe(words)
    }
    // the engine is told of the torrent, and lists it once it has read the magnet
    for (let state = 0; state < 3; state++) listeners.state([])
    await says('here')
    listeners.state([snapshot])
    // a move into the folder: gone for one state, then back
    listeners.state([])
    listeners.state([snapshot])
    listeners.state([])
    await says('here')

    listeners.state([])
    await says('removed')
    listeners.state([snapshot])
    await says('here')

    // an engine that has only just started lists nothing yet
    listeners.reset()
    for (let state = 0; state < 3; state++) listeners.state([])
    await says('here')
    await screen.unmount()
  })

  it('says what stopped the engine in the page\'s language', async () => {
    expect(await said()).toEqual(['Ripple needs a normal (non-private) window to play this', 'The download engine stopped. Reload the page to try again.'])
    await showIn('de', de, 'de-DE')
    expect(await said()).toEqual([
      'Ripple braucht ein normales (nicht privates) Fenster, um das abzuspielen',
      'Die Download-Engine wurde beendet. Lade die Seite neu, um es erneut zu versuchen.',
    ])
  })
})

it('drops the previous torrent snapshot immediately when switching to another magnet', async () => {
  const seen: (number | null)[] = []
  const Done = ({ magnet }: { magnet?: string }) => {
    const { snapshot } = usePlayerTorrent(magnet, 0)
    const total = snapshot?.status?.totalDone ?? null
    seen.push(total)
    return <div data-testid="done">{total === null ? 'none' : String(total)}</div>
  }
  const screen = await render(<Done magnet={MAGNET} />)
  listeners.state([{ handle: 7, magnet: MAGNET, files: RELEASE, status: { totalDone: 500_000_000 } } as TorrentSnapshot])
  await expect.element(screen.getByTestId('done')).toHaveTextContent('500000000')

  const other = `magnet:?xt=urn:btih:${'b'.repeat(40)}`
  const beforeSwitch = seen.length
  await screen.rerender(<Done magnet={other} />)
  await expect.element(screen.getByTestId('done')).toHaveTextContent('none')
  expect(seen[beforeSwitch]).toBeNull()
  expect(seen.slice(beforeSwitch)).not.toContain(500_000_000)

  listeners.state([{ handle: 8, magnet: other, files: RELEASE, status: { totalDone: 10_000 } } as TorrentSnapshot])
  await expect.element(screen.getByTestId('done')).toHaveTextContent('10000')

  await screen.rerender(<Done />)
  await expect.element(screen.getByTestId('done')).toHaveTextContent('none')
  await screen.unmount()
})

it('keeps matching the running snapshot when switching between magnets with the same infohash', async () => {
  const m1 = `magnet:?xt=urn:btih:${'a'.repeat(40)}&tr=https%3A%2F%2Fone.example%2Fannounce`
  const m2 = `magnet:?xt=urn:btih:${'a'.repeat(40)}&tr=https%3A%2F%2Ftwo.example%2Fannounce`
  const Done = ({ magnet }: { magnet?: string }) => {
    const { snapshot } = usePlayerTorrent(magnet, 0)
    return <div data-testid="done">{snapshot?.status?.totalDone ?? 'none'}</div>
  }
  const screen = await render(<Done magnet={m1} />)
  listeners.state([{ handle: 7, magnet: m1, files: RELEASE, status: { totalDone: 123_456 } } as TorrentSnapshot])
  await expect.element(screen.getByTestId('done')).toHaveTextContent('123456')

  await screen.rerender(<Done magnet={m2} />)
  await expect.element(screen.getByTestId('done')).toHaveTextContent('123456')
  await screen.unmount()
})
