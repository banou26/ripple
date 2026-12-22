/*
 * A handle is a counter inside one libtorrent session, not a name for a torrent. `id_for_hash` hands
 * out `next_handle_id++` the first time a session meets an info hash, so what a number maps to is
 * decided by the order that session happened to meet its torrents in, and the restore loop skips
 * entries whose `started` is false. Remove one torrent and every id after it shifts by one in the
 * next engine.
 *
 * So a command carrying a handle must reach the engine that minted it or no engine at all. Delivering
 * it to the successor is not a stale no-op, it is an action on a DIFFERENT TORRENT, and `remove`
 * carries `deleteFiles`.
 *
 * These run in a browser project because the client registers window listeners as it is built.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Transport, TransportHost } from '../../src/torrent/engine-protocol'

import { createTorrentClient } from '../../src/torrent/client'
import { ENGINE_RESET } from '../../src/torrent/engine-protocol'

type Rig = {
  client: ReturnType<typeof createTorrentClient>
  posted: any[]
  /** the engine speaks: everything the client hears arrives through this */
  say: (msg: any) => void
  /** a fresh engine takes over, exactly as a promoted tab's transport swap does */
  swap: () => void
}

const rigs: Rig[] = []

const makeRig = (): Rig => {
  const posted: any[] = []
  let host: TransportHost
  const factory = (h: TransportHost): Transport => {
    host = h
    return { post: (msg: any) => { posted.push(msg) }, destroy: () => {}, pending: () => [] }
  }
  const client = createTorrentClient()
  client.useTransport(factory, true)
  const rig: Rig = {
    client,
    posted,
    say: (msg) => host.message(msg),
    swap: () => client.useTransport(factory, true),
  }
  rigs.push(rig)
  return rig
}

/** the engine is up and has named its torrents, which is every ordinary moment in the app */
const running = (rig: Rig) => {
  rig.say({ type: 'ready' })
  rig.say({ type: 'state', torrents: [] })
  rig.posted.length = 0
}

const types = (rig: Rig) => rig.posted.map((m) => m?.type)

afterEach(() => {
  for (const rig of rigs) rig.client.destroy()
  rigs.length = 0
})

describe('a command caught by an engine handover', () => {
  it('delivers a handle command while one engine runs the whole time', async () => {
    const rig = makeRig()
    running(rig)

    rig.client.remove(7, true)
    await Promise.resolve()

    expect(types(rig), 'the ordinary path must not be affected by any of this').toContain('remove')
  })

  it('drops a handle command written for the engine that was replaced under it', async () => {
    const rig = makeRig()
    // never started, so the command parks in the gate rather than going out at once
    rig.client.remove(7, true)
    rig.swap()
    running(rig)
    await Promise.resolve()
    await Promise.resolve()

    expect(types(rig), 'a remove aimed at a dead session reached its successor').not.toContain('remove')
  })

  it('drops a handle command minted from rows the page had not repainted yet', async () => {
    const rig = makeRig()
    running(rig)

    /*
     * The window this is about: the seconds the next engine takes to open a session and restore the library. A click
     * here is issued AFTER the generation has already moved on, so the epoch alone cannot tell it apart from a
     * legitimate one. The stored list comes first, before that engine has named anything.
     */
    rig.say({ type: ENGINE_RESET })
    rig.client.remove(7, true)
    rig.say({ type: 'list', list: [] })
    rig.client.remove(8, true)
    rig.say({ type: 'ready' })
    await Promise.resolve()
    await Promise.resolve()

    expect(types(rig), 'a handle read off a stale row reached the new session').not.toContain('remove')
  })

  it('still delivers it once the new engine has named its torrents', async () => {
    const rig = makeRig()
    running(rig)
    rig.say({ type: ENGINE_RESET })
    rig.say({ type: 'ready' })
    rig.say({ type: 'state', torrents: [] })
    rig.posted.length = 0

    rig.client.remove(7, true)
    await Promise.resolve()

    expect(types(rig), 'the guard outlived the handover and broke the app').toContain('remove')
  })

  it('fails a read it drops rather than leaving its caller parked', async () => {
    const rig = makeRig()
    running(rig)
    rig.say({ type: ENGINE_RESET })

    // a read is the one command somebody awaits, so a silent drop parks that caller for 120 seconds
    const read = rig.client.read(7, 0, 0, 16)
    rig.say({ type: 'ready' })

    await expect(read).rejects.toThrow(/engine was replaced/)
    expect(types(rig)).not.toContain('read')
  })

  it('fails an add of trackers it drops, which a panel waits on', async () => {
    const rig = makeRig()
    running(rig)
    rig.say({ type: ENGINE_RESET })

    const added = rig.client.addTrackers(7, ['wss://tracker.invalid'])
    rig.say({ type: 'ready' })

    await expect(added).rejects.toThrow(/engine was replaced/)
    expect(types(rig)).not.toContain('add-trackers')
  })

  it('carries a command that names its torrent by info hash across the same handover', async () => {
    const rig = makeRig()
    // exactly the case gate.ts exists for: /watch issues this during its own election
    rig.client.addMagnet('magnet:?xt=urn:btih:0000000000000000000000000000000000000000')
    rig.swap()
    running(rig)
    await Promise.resolve()
    await Promise.resolve()

    expect(types(rig), 'dropping this is the bug gate.ts was written to fix').toContain('add-magnet')
  })

  // a folder already allowed at load is offered on mount, long before the engine has restored the library, and the
  // page offers it again only when the folder or its permission changes
  it('hands over a folder offered before the engine listed anything, or across a handover', async () => {
    const folder = { kind: 'directory', name: 'Downloads' } as FileSystemDirectoryHandle
    const mounting = makeRig()
    mounting.client.setFolders([folder], false)
    mounting.say({ type: 'ready' })
    await Promise.resolve()
    expect(mounting.posted, 'folder torrents could not read their files').toContainEqual({ type: 'set-folders', folders: [folder], waiting: false })

    const handedOver = makeRig()
    handedOver.client.setFolders([folder], false)
    handedOver.swap()
    handedOver.say({ type: 'ready' })
    await Promise.resolve()
    expect(handedOver.posted).toContainEqual({ type: 'set-folders', folders: [folder], waiting: false })
  })

  // every page offers none on its first render, before it has read its stored folder, and the newest offer wins
  it('offers no folder from a page that never had one, so a tab opening cannot take the folder away', async () => {
    const rig = makeRig()
    running(rig)
    rig.client.setFolders([], true)
    await Promise.resolve()
    expect(types(rig)).not.toContain('set-folders')

    const folder = { kind: 'directory', name: 'Downloads' } as FileSystemDirectoryHandle
    rig.client.setFolders([folder], false)
    rig.client.setFolders([], true)
    await Promise.resolve()
    expect(rig.posted.filter((m) => m.type === 'set-folders'), 'a grant that goes must still reach the engine')
      .toEqual([{ type: 'set-folders', folders: [folder], waiting: false }, { type: 'set-folders', folders: [], waiting: true }])
  })

  it('says so from any page when there is no folder and none to wait for, so films in one read Files missing', async () => {
    const rig = makeRig()
    running(rig)
    rig.client.setFolders([], false)
    await Promise.resolve()
    expect(rig.posted).toEqual([{ type: 'set-folders', folders: [], waiting: false }])
  })
})

it('tells the engine a read takes a short answer only when its reader says so', async () => {
  const rig = makeRig()
  running(rig)
  rig.client.read(3, 0, 0, 8, true, 'player', undefined, true).catch(() => {})
  rig.client.read(3, 0, 0, 8, true, 'save').catch(() => {})
  await Promise.resolve()
  expect(rig.posted.filter((m) => m.type === 'read').map((m) => m.partial)).toEqual([true, undefined])
})

/**
 * A cancelled read has to be cancelled in the WORKER, and the reason is not tidiness.
 *
 * The worker retries a stalled read for up to eighteen attempts and RE-ANCHORS the viewer between
 * them, under whatever viewer id the read carried. An export's reads carry the download page's own
 * viewer id, so a read the page abandoned promoted the page's held claim back to an active one, woke
 * the torrent and carried on downloading a file somebody had just cancelled. Abandoning the promise
 * here cannot stop that; only telling the worker can.
 */
describe('cancelling a read', () => {
  it('tells the engine, with the id it is already using', async () => {
    const rig = makeRig()
    running(rig)

    const controller = new AbortController()
    const read = rig.client.read(3, 0, 0, 8, true, 'viewer-1', controller.signal)
    read.catch(() => {})
    await Promise.resolve()
    const sent = rig.posted.find((m) => m.type === 'read')
    expect(sent, 'no read was ever posted').toBeTruthy()

    controller.abort()
    await Promise.resolve()

    const cancelled = rig.posted.find((m) => m.type === 'cancel-read')
    expect(cancelled, 'the worker was never told, so it keeps retrying and re-anchoring').toBeTruthy()
    expect(cancelled.id, 'a cancel that names a different read cancels nothing').toBe(sent.id)
    expect(cancelled.handle).toBe(3)
    await expect(read).rejects.toThrow()
  })

  /**
   * One signal, thousands of reads: an export shares its AbortSignal across every 8 MB chunk, so a
   * listener left attached per read is thousands of retained closures on a large save. This is the
   * observable half of that: a settled read must no longer answer its signal.
   */
  it('stops listening to a signal it shares once the read has settled', async () => {
    const rig = makeRig()
    running(rig)

    const controller = new AbortController()
    const read = rig.client.read(3, 0, 0, 8, true, 'viewer-1', controller.signal)
    await Promise.resolve()
    const sent = rig.posted.find((m) => m.type === 'read')
    rig.say({ type: 'read-result', id: sent.id, data: new Uint8Array(8) })
    await read

    rig.posted.length = 0
    controller.abort()
    await Promise.resolve()
    expect(rig.posted.filter((m) => m.type === 'cancel-read'), 'a settled read still answered its signal')
      .toEqual([])
  })

  it('refuses a read whose signal is already aborted, rather than posting one to cancel', async () => {
    const rig = makeRig()
    running(rig)

    const controller = new AbortController()
    controller.abort()
    await expect(rig.client.read(3, 0, 0, 8, true, 'viewer-1', controller.signal)).rejects.toThrow()
    await Promise.resolve()
    expect(types(rig)).toEqual([])
  })
})

/*
 * The add options, pinned by shape rather than by behaviour: booleans that travel to the worker as
 * named fields, and decide whether a person is charged for a transfer they did not ask for.
 */
describe('what an add carries', () => {
  it('leaves an ordinary add started and permanent', async () => {
    const rig = makeRig()
    running(rig)

    rig.client.addTorrentFile(new Uint8Array([1, 2, 3]))
    rig.client.addMagnet('magnet:?xt=urn:btih:abc')
    await Promise.resolve()

    // false rather than undefined: the worker branches on `=== true`, and an ordinary add must keep
    // saying so explicitly rather than relying on a missing field
    expect(rig.posted.find((m) => m.type === 'add-torrent-file')).toMatchObject({ ephemeral: false })
    expect(rig.posted.find((m) => m.type === 'add-magnet')).toMatchObject({ ephemeral: false, hold: false })
  })

  it('marks a download-page claim bulk, so the export gets no piece deadlines', async () => {
    const rig = makeRig()
    running(rig)

    rig.client.watch('viewer-1', 7, 3, undefined, undefined, false, true)
    await Promise.resolve()

    expect(rig.posted.find((m) => m.type === 'watch')).toMatchObject({
      viewer: 'viewer-1', handle: 7, fileIndex: 3, held: false, bulk: true,
    })
  })
})

describe('the DHT node count', () => {
  it('passes on what each state says, keeps it through a state that says nothing, and hands it to a late subscriber', async () => {
    const rig = makeRig()
    running(rig)
    const heard: number[] = []
    const off = rig.client.onDhtNodes((nodes) => heard.push(nodes))
    expect(heard, 'nothing said yet').toEqual([])
    rig.say({ type: 'state', torrents: [], dhtNodes: 120 })
    rig.say({ type: 'state', torrents: [] })
    rig.say({ type: 'state', torrents: [], dhtNodes: 0 })
    expect(heard).toEqual([120, 0])
    expect(rig.client.latestDhtNodes()).toBe(0)
    off()
    const late: number[] = []
    rig.client.onDhtNodes((nodes) => late.push(nodes))
    expect(late).toEqual([0])
  })
})

describe('adding trackers', () => {
  it('sends the urls for the handle and settles with the ones the engine refused', async () => {
    const rig = makeRig()
    running(rig)
    const added = rig.client.addTrackers(7, ['wss://tracker.invalid', 'not a tracker'])
    await Promise.resolve()
    const sent = rig.posted.find((m) => m.type === 'add-trackers')
    expect(sent).toMatchObject({ handle: 7, urls: ['wss://tracker.invalid', 'not a tracker'] })
    rig.say({ type: 'answer', id: sent.id, value: ['not a tracker'] })
    await expect(added).resolves.toEqual(['not a tracker'])
  })
})

describe('listing a torrent copied in from the player', () => {
  const HASH = 'a'.repeat(40)
  const MAGNET = `magnet:?xt=urn:btih:${HASH}`

  it('settles once the engine has listed it', async () => {
    const rig = makeRig()
    running(rig)
    const listed = rig.client.importStart(HASH, MAGNET)
    await Promise.resolve()
    const sent = rig.posted.find((m) => m.type === 'import-start')
    expect(sent).toMatchObject({ infoHash: HASH, magnet: MAGNET })
    rig.say({ type: 'answer', id: sent.id, value: true })
    await expect(listed).resolves.toBe(true)
  })

  // an engine on an older build drops the command, and the player stops sending after 30 s too
  it('gives up after 30 s on an engine that never answers', async () => {
    const rig = makeRig()
    running(rig)
    vi.useFakeTimers()
    try {
      let outcome = 'waiting'
      rig.client.importStart(HASH, MAGNET).then(() => { outcome = 'listed' }, () => { outcome = 'gave up' })
      await vi.advanceTimersByTimeAsync(29_999)
      expect(outcome).toBe('waiting')
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome).toBe('gave up')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the download speed a row shows', () => {
  const MB = 1_000_000

  /** the speed shown on each of `reports`, sent a second apart as the engine does: [libtorrent state, totalDone, its own rate] */
  const shown = (reports: [number, number, number][]) => {
    const rig = makeRig()
    running(rig)
    const rates: number[] = []
    rig.client.onState((torrents) => { for (const t of torrents) rates.push(t.displayDownloadRate) })
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      reports.forEach(([state, totalDone, downloadRate], second) => {
        clock = second * 1_000
        rig.say({ type: 'state', torrents: [{ handle: 1, status: { state, paused: false, totalDone, downloadRate } }] })
      })
    } finally {
      now.mockRestore()
    }
    return rates
  }

  it('shows how fast a download grows, the control the rest needs', () => {
    expect(shown([[3, 0, 0], [3, 100 * MB, 0], [3, 200 * MB, 0]]).at(-1)).toBe(100 * MB)
  })

  // libtorrent's 1 is checking files and 7 checking resume data
  it.each([1, 7])('shows no speed while a check in state %i verifies the pieces held', (state) => {
    expect(shown([[state, 0, 5 * MB], [state, 100 * MB, 5 * MB], [state, 200 * MB, 5 * MB], [state, 300 * MB, 5 * MB]])).toEqual([0, 0, 0, 0])
  })

  it('shows the download after a check at its own speed, not the check\'s', () => {
    const rates = shown([[3, 0, MB], [3, MB, MB], [1, 100 * MB, 0], [3, 200 * MB, MB], [3, 201 * MB, MB]])
    expect(rates.slice(3)).toEqual([MB, MB])
  })
})
