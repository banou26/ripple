import type { Torrent } from '../../src/torrent/types'
import type { TorrentOptionActions, TorrentOptionContext } from '../../src/torrent/torrent-options'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { TORRENT_FLAG } from 'libtorrent-wasm'

import { startLanguage } from '../../src/i18n'
import de from '../../src/locales/de.json'
import fr from '../../src/locales/fr.json'
import { buildTorrentOptions, removalWords } from '../../src/torrent/torrent-options'

/**
 * The option list, which is the single definition both the right-click menu and the options dialog
 * render.
 *
 * The one that matters most is the discovery settings. libtorrent stores them in the NEGATIVE
 * (`disable_dht`, `disable_pex`) and the controls now say so too, matching qBittorrent's own
 * "Disable DHT for this torrent". That removed an inversion the UI used to perform on the way in and
 * out, which was a needless place to get a switch backwards: a mistake there turns the thing off
 * while the label says on, with no error and nothing on screen to contradict it. Asserted in both
 * directions against the flag constants rather than numbers, so it survives libtorrent renumbering.
 *
 * The rest is about not offering controls that cannot do anything: a torrent that is not in the
 * session, a queue move for something that is not queued, super seeding on an incomplete torrent.
 */

const torrent = (over: Partial<Torrent> = {}): Torrent => ({
  id: '7',
  infoHash: 'aabbccddeeff00112233445566778899aabbccdd',
  magnet: 'magnet:?xt=urn:btih:aabbccddeeff00112233445566778899aabbccdd',
  name: 'Big Buck Bunny',
  size: 2_000_000_000,
  downloaded: 1_000_000_000,
  progress: 0.5,
  state: 'downloading',
  down: 0,
  up: 0,
  peers: 4,
  seeds: 1,
  eta: '4m',
  flags: 0,
  queuePosition: -1,
  stats: {
    allTimeDownload: 1_000_000_000,
    allTimeUpload: 250_000_000,
    sessionDownload: 500_000_000,
    sessionUpload: 100_000_000,
    wasted: 4096,
    swarmSeeds: 40,
    swarmPeers: 12,
    numConnections: 6,
    connectionsLimit: 200,
    availability: 2.4,
    activeSeconds: 3600,
    seedingSeconds: 120,
  sessionActiveSeconds: 0,
  sessionSeedingSeconds: 0,
    completedAt: 1_755_003_600,
    lastSeenComplete: 1_755_003_600,
    hadIncoming: true,
    savePath: '/downloads',
    pieceLength: 262_144,
    numPieces: 7630,
    numPiecesHave: 3815,
    remaining: 1_000_000_000,
  },
  files: [{ name: 'a.mkv', size: 1e9, index: 0 }],
  ...over,
})

const actions = () => ({
  setFlags: vi.fn(),
  reannounce: vi.fn(),
  moveInQueue: vi.fn(),
  recheck: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  forceStart: vi.fn(),
  remove: vi.fn(),
  removeWithFiles: vi.fn(),
  downloadAllFiles: vi.fn(),
  deleteLocalFiles: vi.fn(),
  release: vi.fn(),
  setLocation: vi.fn(),
  setFirstLast: vi.fn(),
  pickFolder: vi.fn(),
  limitRate: vi.fn(),
  watch: vi.fn(),
  save: vi.fn(),
  embed: vi.fn(),
  copyMagnet: vi.fn(),
  copyName: vi.fn(),
  copyInfoHash: vi.fn(),
  saveTorrentFile: vi.fn(),
  retryNow: vi.fn(),
  start: vi.fn(),
  findFiles: vi.fn(),
  setKept: vi.fn(),
  setInGroup: vi.fn(),
  newGroup: vi.fn(),
})

const flat = (t: Torrent, a = actions(), saved = false) =>
  buildTorrentOptions(t, a, { savedToUserStorage: saved }).flatMap((g) => g.items)
const find = (t: Torrent, id: string, a = actions(), saved = false) =>
  flat(t, a, saved).find((i) => i.id === id)

describe('the torrent option list', () => {
  describe('the discovery settings, which read the same way libtorrent stores them', () => {
    it('reads unticked when the disable flag is absent, which is the DHT running', () => {
      const dht = find(torrent({ flags: 0 }), 'dht')!
      expect(dht.kind).toBe('toggle')
      expect(dht.kind === 'toggle' && dht.checked).toBe(false)
    })

    it('reads ticked when the disable flag is set', () => {
      const dht = find(torrent({ flags: TORRENT_FLAG.disableDht }), 'dht')!
      expect(dht.kind === 'toggle' && dht.checked).toBe(true)
    })

    /** Ticking "Disable DHT" must SET the flag. The direction a wrong sign would silently invert. */
    it('sets the disable flag when the user ticks it', () => {
      const a = actions()
      const dht = find(torrent({ flags: 0 }), 'dht', a)!
      if (dht.kind !== 'toggle') throw new Error('not a toggle')
      dht.apply(true)
      expect(a.setFlags).toHaveBeenCalledWith(TORRENT_FLAG.disableDht, TORRENT_FLAG.disableDht)
    })

    it('clears it when the user unticks it', () => {
      const a = actions()
      const dht = find(torrent({ flags: TORRENT_FLAG.disableDht }), 'dht', a)!
      if (dht.kind !== 'toggle') throw new Error('not a toggle')
      dht.apply(false)
      expect(a.setFlags).toHaveBeenCalledWith(0, TORRENT_FLAG.disableDht)
    })

    it('does the same for peer exchange', () => {
      const a = actions()
      const pex = find(torrent({ flags: TORRENT_FLAG.disablePex }), 'pex', a)!
      if (pex.kind !== 'toggle') throw new Error('not a toggle')
      expect(pex.checked).toBe(true)
      pex.apply(false)
      expect(a.setFlags).toHaveBeenCalledWith(0, TORRENT_FLAG.disablePex)
    })

    /**
     * The labels are qBittorrent's, deliberately and not approximately. Somebody arriving from it
     * should not have to work out that "Ask trackers again now" was "Force reannounce".
     */
    it('uses the names a qBittorrent user already knows', () => {
      const ids = flat(torrent({ progress: 1, queuePosition: 0 }), actions(), true)
      const label = (id: string) => ids.find((i) => i.id === id)?.label
      expect(label('dht')).toBe('Disable DHT for this torrent')
      expect(label('pex')).toBe('Disable PeX for this torrent')
      expect(label('reannounce')).toBe('Force reannounce')
      expect(label('recheck')).toBe('Force recheck')
      expect(label('super-seed')).toBe('Super seeding mode')
      expect(label('order-sequential')).toBe('Download in sequential order')
      expect(label('queue-top')).toBe('Move to top')
      expect(label('queue-bottom')).toBe('Move to bottom')
    })

    /**
     * The session turns LSD off outright (wrapper.cpp, `enable_lsd, false`), so a per-torrent
     * switch for it could not change an outcome. Not shipping it is the rule, and this is the
     * guard against someone adding it later because libtorrent has the flag.
     */
    it('offers no local discovery switch, because the session has no local discovery', () => {
      expect(flat(torrent()).map((i) => i.id)).not.toContain('lsd')
    })
  })

  describe('piece order', () => {
    it('is rarest first until sequential is set', () => {
      const items = flat(torrent({ flags: 0 }))
      const rarest = items.find((i) => i.id === 'order-rarest')!
      const inOrder = items.find((i) => i.id === 'order-sequential')!
      expect(rarest.kind === 'radio' && rarest.selected).toBe(true)
      expect(inOrder.kind === 'radio' && inOrder.selected).toBe(false)
    })

    /** Exactly one, always: rarest first is the absence of the flag, not a flag of its own. */
    it('never has both or neither selected', () => {
      for (const flags of [0, TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.disableDht]) {
        const chosen = flat(torrent({ flags }))
          .filter((i) => i.kind === 'radio' && i.group === 'order' && i.selected)
        expect(chosen).toHaveLength(1)
      }
    })

    it('clears the flag for rarest first and sets it for in-order', () => {
      const a = actions()
      const items = flat(torrent({ flags: 0 }), a)
      const rarest = items.find((i) => i.id === 'order-rarest')!
      const inOrder = items.find((i) => i.id === 'order-sequential')!
      if (rarest.kind !== 'radio' || inOrder.kind !== 'radio') throw new Error('not radios')
      rarest.apply()
      expect(a.setFlags).toHaveBeenLastCalledWith(0, TORRENT_FLAG.sequentialDownload)
      inOrder.apply()
      expect(a.setFlags).toHaveBeenLastCalledWith(TORRENT_FLAG.sequentialDownload, TORRENT_FLAG.sequentialDownload)
    })

    it('is disabled once there is nothing left to download', () => {
      const rarest = find(torrent({ progress: 1 }), 'order-rarest')!
      expect(rarest.disabled).toBeTruthy()
    })
  })

  describe('what is offered at all', () => {
    /**
     * libtorrent ignores super seeding while pieces are missing, so offering it then would be a
     * switch that flips itself back and reads as a bug in Ripple.
     */
    it('withholds super seeding until the download has finished', () => {
      expect(find(torrent({ progress: 0.5 }), 'super-seed')!.disabled).toBeTruthy()
      expect(find(torrent({ progress: 1 }), 'super-seed')!.disabled).toBeUndefined()
    })

    it('hides queue moves for a torrent that is not queued', () => {
      expect(flat(torrent({ queuePosition: -1 })).map((i) => i.id)).not.toContain('queue-top')
      expect(flat(torrent({ queuePosition: 2 })).map((i) => i.id)).toContain('queue-top')
    })

    it('counts the queue position from one, the way a person does', () => {
      const groups = buildTorrentOptions(torrent({ queuePosition: 2 }), actions())
      expect(groups.find((g) => g.id === 'queue')!.label).toBe('Queue position 3')
    })

    it('moves the torrent the way the item says', () => {
      const a = actions()
      const item = find(torrent({ queuePosition: 1 }), 'queue-bottom', a)!
      if (item.kind !== 'action') throw new Error('not an action')
      item.run()
      expect(a.moveInQueue).toHaveBeenCalledWith('bottom')
    })

    it('offers Resume for a stopped torrent and Pause for a running one', () => {
      expect(find(torrent({ state: 'paused' }), 'toggle-run')!.label).toBe('Resume')
      expect(find(torrent({ state: 'queued', flags: TORRENT_FLAG.paused }), 'toggle-run')!.label).toBe('Resume')
      expect(find(torrent({ state: 'downloading' }), 'toggle-run')!.label).toBe('Pause')
    })

    it('offers Pause beside Force start for a torrent the queue holds, and pauses it', () => {
      const a = actions()
      const held = torrent({ state: 'queued', flags: TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged })
      const item = find(held, 'toggle-run', a)!
      expect(item.label).toBe('Pause')
      if (item.kind !== 'action') throw new Error('not an action')
      item.run()
      expect(a.pause).toHaveBeenCalledOnce()
      expect(a.resume).not.toHaveBeenCalled()
      expect(find(held, 'force-start')!.label).toBe('Force start')
    })

    it('offers Stop for a seeding torrent and Start for a completed one, which pause and resume it', () => {
      for (const [state, label, call] of [['seeding', 'Stop', 'pause'], ['completed', 'Start', 'resume']] as const) {
        const a = actions()
        const item = find(torrent({ state, progress: 1 }), 'toggle-run', a)!
        expect(item.label).toBe(label)
        if (item.kind !== 'action') throw new Error('not an action')
        item.run()
        expect(a[call]).toHaveBeenCalledOnce()
      }
    })

    it('does not offer a second check while one is running', () => {
      expect(find(torrent({ state: 'checking' }), 'recheck')!.disabled).toBeTruthy()
    })
  })

  /** libtorrent's queue holds a torrent paused with auto-management on, and Resume hands it straight back. */
  describe('Force start', () => {
    const held = TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged

    it('is offered, unticked, while the queue holds the torrent, finished or not, and ticking it force starts it', () => {
      for (const over of [{ state: 'queued' }, { state: 'completed', progress: 1 }] as const) {
        const a = actions()
        const item = find(torrent({ ...over, flags: held }), 'force-start', a)!
        expect(item.label).toBe('Force start')
        if (item.kind !== 'toggle') throw new Error('not a toggle')
        expect(item.checked).toBe(false)
        item.apply(true)
        expect(a.forceStart).toHaveBeenCalledOnce()
        expect(a.resume).not.toHaveBeenCalled()
      }
    })

    it('reads ticked on a force started torrent, and unticking it hands the torrent back to the queue', () => {
      const a = actions()
      const item = find(torrent({ forced: true, flags: 0 }), 'force-start', a)!
      if (item.kind !== 'toggle') throw new Error('not a toggle')
      expect(item.checked).toBe(true)
      item.apply(false)
      expect(a.resume).toHaveBeenCalledOnce()
      expect(a.forceStart).not.toHaveBeenCalled()
    })

    it('is not offered where the queue holds nothing: running, paused by the person, an error, a ghost', () => {
      for (const t of [
        torrent({ flags: TORRENT_FLAG.autoManaged }),
        torrent({ state: 'paused', flags: TORRENT_FLAG.paused }),
        torrent({ state: 'retrying', flags: held }),
        torrent({ state: 'missing', flags: 0 }),
      ]) expect(find(t, 'force-start'), t.state).toBeUndefined()
    })
  })

  /** With it off only WebSocket trackers are in reach, and its "Reannouncing" would ask none of them. */
  it('offers Force reannounce only while the VPN is on', () => {
    const offered = (transport?: TorrentOptionContext['transport']) =>
      buildTorrentOptions(torrent(), actions(), { savedToUserStorage: false, transport }).some((g) => g.items.some((i) => i.id === 'reannounce'))
    expect([offered(), offered('relay'), offered('direct')]).toEqual([true, true, false])
  })

  /**
   * A library ghost is a torrent this device knows about and has not added to the session. It has
   * no engine handle, so every setter would be aimed at nothing, and its `flags` of 0 would
   * otherwise read as "every option deliberately off".
   */
  describe('a torrent that is not running here', () => {
    const ghost = torrent({ state: 'missing', flags: 0, queuePosition: -1 })

    it('disables everything that would talk to the engine', () => {
      for (const id of ['dht', 'pex', 'reannounce', 'upload-only', 'super-seed', 'order-rarest', 'recheck']) {
        expect(find(ghost, id)!.disabled, id).toBeTruthy()
      }
    })

    it('still lets it be removed, since that is the whole point of the entry', () => {
      expect(find(ghost, 'remove')!.disabled).toBeUndefined()
    })

    /** There is nothing on this device to delete, so the option is absent rather than greyed. */
    it('does not offer to delete files it does not have', () => {
      expect(flat(ghost).map((i) => i.id)).not.toContain('remove-files')
    })

    /**
     * A CREATED SOURCE IS THE ONE GHOST WITH NOWHERE TO DOWNLOAD FROM, and offering it is not merely
     * useless: it is destructive.
     *
     * Its bytes were never in a swarm, because this device was the only seed, and its entry points
     * at `/source/<hash>`, which is a key into handles the page registers for one session rather
     * than a directory. Starting it adds the torrent with none registered, the first read throws a
     * fatal disk error, and the entry is written back to `started: true`, which hides it from every
     * list again with the Remove option on this very row gone with it.
     */
    it('does not offer to download a torrent this device was the only seed for', () => {
      const source = torrent({ state: 'missing', flags: 0, queuePosition: -1, saveTo: 'source' })
      expect(flat(source).map((item) => item.id), 'downloading it destroys the row it is on')
        .not.toContain('start')
      // and it can still be removed, which is the only thing left to do with it
      expect(find(source, 'remove')!.disabled).toBeUndefined()
    })

    /** the control: every other ghost is exactly the thing "Download to this device" is for */
    it('still offers it for an ordinary ghost', () => {
      expect(flat(ghost).map((item) => item.id)).toContain('start')
      expect(flat(torrent({ state: 'missing', saveTo: 'browser' })).map((item) => item.id)).toContain('start')
    })

    it('offers to find the files of one that was in a folder, right under Download', () => {
      const lost = [{ name: 'a.mkv', size: 1e9, index: 0 }]
      const offered = (over: Partial<Torrent>, a: TorrentOptionActions = actions()) => {
        const items = buildTorrentOptions(torrent({ state: 'missing', ...over }), a).flatMap((group) => group.items)
        const at = items.findIndex((item) => item.id === 'find-files')
        return at < 0 ? null : [items[at - 1]?.label, items[at]?.label]
      }
      expect(offered({ lost })).toEqual(['Download to this device', 'Find the file'])
      expect(offered({ lost: [...lost, ...lost] })).toEqual(['Download to this device', 'Find the files'])
      expect(offered({}), 'its files were in browser storage').toBeNull()
      expect(offered({ lost }, { ...actions(), findFiles: undefined }), 'no picker can open here').toBeNull()
      expect(offered({ lost, saveTo: 'source' }), 'the person made it').toBeNull()
    })

    /**
     * Watch is the one that got dangerous rather than merely useless.
     *
     * A ghost carries a file list now, synced from the device that has the torrent, so it looks
     * playable while none of its bytes are here. Playing it adds the torrent, and the add survives
     * as a permanent non-evictable download, which is precisely what the row's Download button
     * exists to ask for first. Every other engine control on a ghost is greyed out; this one would
     * have worked, which is worse.
     */
    it('does not offer Watch, however playable its synced file list looks', () => {
      const playable = torrent({ state: 'missing', files: [{ name: 'Sintel.mp4', size: 1, index: 0 }] })
      expect(flat(playable).map((i) => i.id)).not.toContain('watch')
    })

    it('still offers Watch for the same file list once the torrent is actually here', () => {
      const here = torrent({ state: 'downloading', files: [{ name: 'Sintel.mp4', size: 1, index: 0 }] })
      expect(flat(here).map((i) => i.id)).toContain('watch')
    })
  })

  /**
   * "Remove but keep the files" is only a real choice when there are files to keep. Ripple
   * downloads into OPFS, which has no path and no file manager entry and cannot be reached except
   * through Ripple, so against OPFS alone the option promises to preserve something nobody can
   * ever open, while still spending the origin quota to hold it.
   */
  describe('the destructive items', () => {
    it('offers only a full delete while the files live in OPFS alone', () => {
      const ids = flat(torrent(), actions(), false).map((i) => i.id)
      expect(ids).not.toContain('remove')
      expect(ids).toContain('remove-files')
    })

    it('offers both once a copy is in the user\'s own folder', () => {
      const ids = flat(torrent(), actions(), true).map((i) => i.id)
      expect(ids).toContain('remove')
      expect(ids).toContain('remove-files')
    })

    const removals = (t: Torrent, context: Partial<TorrentOptionContext>) =>
      buildTorrentOptions(t, actions(), { savedToUserStorage: false, ...context }).flatMap((g) => g.items)
        .filter((i) => i.id === 'remove' || i.id === 'remove-files').map((i) => i.label)

    it('offers only Remove from the library once the torrent has moved into the folder, which deleted Ripple\'s copy', () => {
      const moved = torrent({ progress: 1, state: 'seeding' })
      expect(removals(moved, { current: 'folder', intended: 'folder', savedToUserStorage: true })).toEqual(['Remove from the library'])
      // without a live grant nothing is known whole, and the engine's save path still says where the files are
      expect(removals(moved, { current: 'folder', intended: 'folder' })).toEqual(['Remove from the library'])
    })

    it('still offers to delete the files of a torrent waiting to move into the folder, which are Ripple\'s copy', () => {
      expect(removals(torrent(), { current: 'browser', intended: 'folder' })).toEqual(['Remove and delete the files'])
    })

    it('offers only Remove from the library for a torrent made in place, whose files are the person\'s own', () => {
      const made = torrent({ progress: 1, state: 'seeding', saveTo: 'source' })
      expect(removals(made, { current: 'source', intended: 'source' })).toEqual(['Remove from the library'])
      // a row the engine has not reported yet reads browser storage, and its entry still says where its files are
      expect(removals(made, {})).toEqual(['Remove from the library'])
    })

    /** With a copy safely elsewhere, the delete is about reclaiming space, and says so. */
    it('renames the delete once it is only removing Ripple\'s copy', () => {
      expect(find(torrent(), 'remove-files', actions(), false)!.label).toBe('Remove and delete the files')
      expect(find(torrent(), 'remove-files', actions(), true)!.label).toBe("Remove and delete Ripple's copy")
    })

    /** One made from the person's own files and copied into browser storage: only that copy goes, the originals stay. */
    it('says only Ripple\'s copy goes for a torrent made from the person\'s files and copied into browser storage', () => {
      const made = torrent({ saveTo: 'browser', created: true })
      expect(flat(made).filter((i) => i.id.startsWith('remove')).map((i) => i.label)).toEqual(["Remove and delete Ripple's copy"])
    })

    it('separates the two, and marks both as destructive', () => {
      const a = actions()
      const keep = find(torrent(), 'remove', a, true)!
      const wipe = find(torrent(), 'remove-files', a, true)!
      if (keep.kind !== 'action' || wipe.kind !== 'action') throw new Error('not actions')
      expect(keep.danger).toBe(true)
      expect(wipe.danger).toBe(true)
      keep.run()
      expect(a.remove).toHaveBeenCalled()
      expect(a.removeWithFiles).not.toHaveBeenCalled()
      wipe.run()
      expect(a.removeWithFiles).toHaveBeenCalled()
    })
  })

  describe('what the confirmation of a removal says', () => {
    const inFolder = (t: Torrent) => t.id === 'kept'

    it('says the files stay when every torrent is in the folder, and offers no box to skip it', () => {
      expect(removalWords([torrent({ id: 'kept' })], inFolder)).toEqual({ body: 'The files stay in your folder.', confirmLabel: 'Remove' })
    })

    it('names what is deleted from browser storage, and offers to skip that next time', () => {
      expect(removalWords([torrent({ id: 'held', downloaded: 1_400_000_000 })], inFolder))
        .toEqual({ body: 'This deletes the 1.4 GB already downloaded.', confirmLabel: 'Remove and delete', rememberKey: 'ripple:confirm-remove' })
    })

    it('counts only the torrents outside the folder and not made in place', () => {
      const rows = [
        torrent({ id: 'kept', downloaded: 2_000_000_000 }),
        torrent({ id: 'made', downloaded: 3_000_000_000, saveTo: 'source' }),
        torrent({ id: 'held', downloaded: 1_400_000_000 }),
      ]
      expect(removalWords(rows, inFolder).body).toBe('This deletes the 1.4 GB already downloaded.')
    })

    it('says the files stay, not where, when a torrent made in place is among them, and offers no box to skip it', () => {
      const stay = { body: 'The downloaded files stay, but its progress is forgotten.', confirmLabel: 'Remove' }
      expect(removalWords([torrent({ id: 'made', saveTo: 'source' })], inFolder)).toEqual(stay)
      expect(removalWords([torrent({ id: 'kept' }), torrent({ id: 'made', saveTo: 'source' })], inFolder)).toEqual(stay)
    })

    it('says the library loses them everywhere when none is on this device, and offers no box to skip it', () => {
      expect(removalWords([], inFolder)).toEqual({ body: 'They leave your library on every device.', confirmLabel: 'Remove' })
    })
  })

  /**
   * qBittorrent has this beside sequential rather than inside it, and so does this: it composes with
   * the piece order rather than replacing it. Its state comes from the library entry, because the
   * engine's own piece map does not survive a reload.
   */
  describe('download first and last pieces first', () => {
    it('reads its state off the torrent rather than remembering a click', () => {
      expect(find(torrent({ firstLast: true }), 'first-last')).toMatchObject({ checked: true })
      expect(find(torrent({ firstLast: false }), 'first-last')).toMatchObject({ checked: false })
      expect(find(torrent({}), 'first-last')).toMatchObject({ checked: false })
    })

    it('applies in both directions', () => {
      const a = actions()
      const item = find(torrent(), 'first-last', a)!
      if (item.kind !== 'toggle') throw new Error('not a toggle')
      item.apply(true)
      expect(a.setFirstLast).toHaveBeenCalledWith(true)
      item.apply(false)
      expect(a.setFirstLast).toHaveBeenCalledWith(false)
    })

    it('is not offered once there is nothing left to fetch', () => {
      expect(find(torrent({ progress: 1 }), 'first-last')!.disabled).toBeTruthy()
      expect(find(torrent({ progress: 0.5 }), 'first-last')!.disabled).toBeUndefined()
    })

    it('sits with the piece order, which is where qBittorrent puts it', () => {
      const group = buildTorrentOptions(torrent(), actions()).find((g) => g.items.some((i) => i.id === 'first-last'))
      expect(group?.items.map((i) => i.id)).toContain('order-sequential')
    })
  })

  /**
   * Where the files belong.
   *
   * Two radios and not a path field, because a browser has exactly two places to put them: its own
   * storage, which is the only one a download can be written into, and a folder the user granted,
   * which can only be reached once the download is finished. Choosing a folder for something still
   * downloading is a fair thing to ask for, so it is remembered and the hint says when it will
   * happen rather than the option refusing.
   */
  describe('choosing where the files live', () => {
    const withFolder = (over: Partial<TorrentOptionContext> = {}): TorrentOptionContext => ({
      savedToUserStorage: false, folderReady: true, folderName: 'Downloads',
      intended: 'browser', current: 'browser', ...over,
    })
    const items = (t: Torrent, context: TorrentOptionContext, a = actions()) =>
      buildTorrentOptions(t, a, context).flatMap((g) => g.items)
    const item = (t: Torrent, id: string, context: TorrentOptionContext, a = actions()) =>
      items(t, context, a).find((i) => i.id === id)

    it('is not offered at all when there is no usable folder, since one place is not a choice', () => {
      const ids = items(torrent(), withFolder({ folderReady: false })).map((i) => i.id)
      expect(ids).not.toContain('location-folder')
      expect(ids).not.toContain('location-browser')
    })

    it('offers both places once a folder is usable', () => {
      const ids = items(torrent(), withFolder()).map((i) => i.id)
      expect(ids).toContain('location-browser')
      expect(ids).toContain('location-folder')
    })

    it('names the folder rather than calling it a folder', () => {
      expect(item(torrent(), 'location-folder', withFolder())!.label).toBe('Move to Downloads')
    })

    it('marks the one that is chosen, not the one it is sitting in', () => {
      // mid-move the two disagree, and the radio has to follow the CHOICE or clicking it does nothing
      const both = items(torrent({ progress: 1 }), withFolder({ intended: 'folder', current: 'browser' }))
      const folder = both.find((i) => i.id === 'location-folder')!
      const browser = both.find((i) => i.id === 'location-browser')!
      expect(folder.kind === 'radio' && folder.selected).toBe(true)
      expect(browser.kind === 'radio' && browser.selected).toBe(false)
    })

    it('says when an unfinished torrent will move rather than refusing the choice', () => {
      const chosen = item(torrent({ progress: 0.4 }), 'location-folder', withFolder({ intended: 'folder' }))!
      expect(chosen.hint).toBe('Moves to Downloads when it finishes')
      expect(chosen.kind === 'radio' && chosen.disabled).toBeUndefined()
    })

    it('drops the pending wording once it has arrived', () => {
      const settled = item(torrent({ progress: 1 }), 'location-folder', withFolder({ intended: 'folder', current: 'folder' }))!
      expect(settled.hint).toBeUndefined()
    })

    // it stays in browser storage and only its chosen files are copied to the folder, so there is no move to promise
    it('promises no move for a torrent with files left out', () => {
      const files = [{ name: 'a.mkv', size: 10, index: 0 }, { name: 'b.mkv', size: 10, index: 1 }]
      const chosen = item(torrent({ progress: 0.4, files, wantedFiles: [0] }), 'location-folder', withFolder({ intended: 'folder' }))!
      expect(chosen.hint).toBeUndefined()
      expect(chosen.kind === 'radio' && chosen.selected).toBe(true)
    })

    it('applies the choice through setLocation, in both directions', () => {
      const a = actions()
      const folder = item(torrent(), 'location-folder', withFolder(), a)!
      const browser = item(torrent(), 'location-browser', withFolder(), a)!
      if (folder.kind !== 'radio' || browser.kind !== 'radio') throw new Error('not radios')
      folder.apply()
      expect(a.setLocation).toHaveBeenCalledWith('folder')
      browser.apply()
      expect(a.setLocation).toHaveBeenCalledWith('browser')
    })

    it('is never offered for a ghost, which has no files anywhere to move', () => {
      const ids = items(torrent({ state: 'missing' }), withFolder()).map((i) => i.id)
      expect(ids).not.toContain('location-folder')
    })

    /**
     * qBittorrent's Set location opens a directory chooser. Ripple holds ONE granted directory, so
     * this changes it for every torrent saving there, and the hint has to say so: a per-torrent menu
     * implies per-torrent scope, and quietly moving everyone else's files would be the worst
     * surprise available here.
     */
    it('offers the folder picker, and says it is shared', () => {
      const a = actions()
      const pick = item(torrent(), 'pick-folder', withFolder(), a)!
      if (pick.kind !== 'action') throw new Error('not an action')
      expect(pick.hint).toMatch(/every torrent/)
      pick.run()
      expect(a.pickFolder).toHaveBeenCalled()
    })
  })

  /**
   * Pause, recheck and the removals are what people open this menu for; leaving them under the
   * preference groups meant scrolling past every knob to reach them. Second place, right behind
   * Actions, is where they belong on both surfaces.
   */
  it('puts Manage directly after Actions', () => {
    for (const t of [torrent(), torrent({ queuePosition: 0 }), torrent({ progress: 1 })]) {
      const ids = buildTorrentOptions(t, actions(), { savedToUserStorage: true }).map((g) => g.id)
      expect(ids.slice(0, 2)).toEqual(['actions', 'maintenance'])
    }
  })

  /**
   * Two groups both called "This torrent" made the menu read as though it repeated itself, which is
   * what shipped in the first pass. A group label is the only thing separating two lists of items
   * that are otherwise indistinguishable at a glance.
   */
  it('gives every group a distinct label', () => {
    for (const t of [torrent(), torrent({ queuePosition: 0 }), torrent({ state: 'missing' })]) {
      const labels = buildTorrentOptions(t, actions(), { savedToUserStorage: true }).map((g) => g.label)
      expect(new Set(labels).size).toBe(labels.length)
    }
  })

  /**
   * Everything taken off the row's action strip has to be reachable here, or removing the button
   * removed the feature. The strip kept Watch, Save, Pause and Options; these are the rest.
   */
  it('carries what the row no longer has room for', () => {
    const ids = flat(torrent({ progress: 1 }), actions(), true).map((i) => i.id)
    for (const id of ['watch', 'save', 'embed', 'recheck', 'remove-files']) {
      expect(ids, id).toContain(id)
    }
  })

  it('runs each of them through the action it names', () => {
    const a = actions()
    const items = flat(torrent({ progress: 1 }), a, true)
    for (const [id, fn] of [['watch', a.watch], ['save', a.save], ['embed', a.embed]] as const) {
      const item = items.find((i) => i.id === id)!
      if (item.kind !== 'action') throw new Error(`${id} is not an action`)
      item.run()
      expect(fn, id).toHaveBeenCalled()
    }
  })

  /** A stalled torrent is waiting out a backoff, so "Resume" would do nothing for it. */
  it('offers to shorten the wait only while a retry is pending', () => {
    expect(flat(torrent({ state: 'retrying' })).map((i) => i.id)).toContain('retry-now')
    expect(flat(torrent({ state: 'downloading' })).map((i) => i.id)).not.toContain('retry-now')
  })

  it('offers a ghost a way back rather than a save it cannot do', () => {
    const ids = flat(torrent({ state: 'missing' })).map((i) => i.id)
    expect(ids).toContain('start')
    expect(ids).not.toContain('save')
  })

  it('gives every item a unique id, since both surfaces key on it', () => {
    for (const saved of [false, true]) {
      for (const t of [torrent(), torrent({ queuePosition: 0 }), torrent({ progress: 1 }), torrent({ state: 'missing' })]) {
        const ids = flat(t, actions(), saved).map((i) => i.id)
        expect(new Set(ids).size).toBe(ids.length)
      }
    }
  })

  describe('incomplete downloads and local file deletion', () => {
    const multi = {
      files: [{ name: 'a.mkv', size: 1e9, index: 0 }, { name: 'b.mkv', size: 1e9, index: 1 }],
      wantedFiles: [0],
    }

    it('offers Download all files for every incomplete non-source, non-folder torrent and hides it elsewhere', () => {
      const a = actions()
      const partialStats = { numPieces: 10, numPiecesHave: 4 } as Torrent['stats']
      const folderHash = 'ab'.repeat(20)
      for (const incomplete of [
        torrent({ state: 'seeding', progress: 1, ...multi }),
        torrent({ state: 'seeding', progress: 1, ephemeral: true, ...multi }),
        torrent({ state: 'seeding', progress: 1, files: [multi.files[0]!], stats: partialStats }),
        torrent({ state: 'seeding', progress: 1, ephemeral: true, files: [multi.files[0]!], stats: partialStats }),
      ]) {
        const item = find(incomplete, 'download-all-files', a)!
        expect(item).toBeDefined()
        expect(item.label).toBe('Download all files')
      }

      const item = find(torrent({ state: 'seeding', progress: 1, ...multi }), 'download-all-files', a)!
      if (item.kind === 'action') item.run()
      expect(a.downloadAllFiles).toHaveBeenCalledTimes(1)

      for (const excluded of [
        torrent({ state: 'seeding', progress: 1, files: multi.files, stats: { ...torrent().stats!, numPiecesHave: 7630 } }),
        torrent({ state: 'seeding', progress: 1, saveTo: 'source', ...multi }),
        torrent({ state: 'missing', ...multi }),
        torrent({ state: 'starting', ...multi }),
      ]) {
        expect(find(excluded, 'download-all-files')).toBeUndefined()
      }
      expect(
        buildTorrentOptions(
          torrent({ state: 'seeding', progress: 1, ...multi, stats: { savePath: `/native/${folderHash}`, numPieces: 10, numPiecesHave: 5 } as Torrent['stats'] }),
          a,
          { savedToUserStorage: true, current: 'folder' },
        ).flatMap((g) => g.items).find((i) => i.id === 'download-all-files'),
      ).toBeUndefined()
    })

    it('offers Delete local files before removals for kept browser-stored torrents and hides it elsewhere', () => {
      const a = actions()
      const t = torrent({ state: 'seeding', progress: 1, ...multi })
      const maintenance = buildTorrentOptions(t, a, { savedToUserStorage: false, current: 'browser' })
        .find((g) => g.id === 'maintenance')!.items
      const ids = maintenance.map((i) => i.id)
      expect(ids.indexOf('delete-local-files')).toBeGreaterThanOrEqual(0)
      expect(ids.indexOf('delete-local-files')).toBeLessThan(ids.indexOf('remove-files'))

      const item = maintenance.find((i) => i.id === 'delete-local-files')!
      expect(item.label).toBe('Delete local files')
      expect(item.hint).toBe('Keep in library to download later')
      expect(item.kind === 'action' && item.danger).toBe(true)
      if (item.kind === 'action') item.run()
      expect(a.deleteLocalFiles).toHaveBeenCalledTimes(1)

      expect(buildTorrentOptions(torrent({ ephemeral: true }), a, { savedToUserStorage: false, current: 'browser' }).flatMap((g) => g.items).find((i) => i.id === 'delete-local-files')).toBeUndefined()
      expect(buildTorrentOptions(torrent({ state: 'missing' }), a, { savedToUserStorage: false }).flatMap((g) => g.items).find((i) => i.id === 'delete-local-files')).toBeUndefined()
      expect(buildTorrentOptions(torrent({ state: 'starting' }), a, { savedToUserStorage: false }).flatMap((g) => g.items).find((i) => i.id === 'delete-local-files')).toBeUndefined()
      expect(buildTorrentOptions(torrent({ saveTo: 'source' }), a, { savedToUserStorage: false, current: 'source' }).flatMap((g) => g.items).find((i) => i.id === 'delete-local-files')).toBeUndefined()
      expect(buildTorrentOptions(torrent(), a, { savedToUserStorage: true, current: 'folder' }).flatMap((g) => g.items).find((i) => i.id === 'delete-local-files')).toBeUndefined()
    })
  })
})

/**
 * Keeping a download, which is the only user-facing control over whether Ripple may delete it.
 *
 * Worded in the positive direction because the two directions are not symmetrical: keeping is safe
 * and reversible, while un-keeping loses data LATER, silently, with no further interaction. The
 * caller confirms that direction; what is pinned here is that the control reports the true state,
 * offers both directions, and never says "ephemeral" or "cache" to anybody.
 */
describe('keeping a download', () => {
  it('reads as ON for a torrent the user owns', () => {
    const item = find(torrent({ ephemeral: false }), 'keep')
    expect(item?.kind).toBe('toggle')
    expect(item && 'checked' in item && item.checked).toBe(true)
  })

  it('reads as OFF for one Ripple fetched to play a link', () => {
    const item = find(torrent({ ephemeral: true }), 'keep')
    expect(item && 'checked' in item && item.checked).toBe(false)
  })

  /** the flag is absent on rows whose library entry never joined; those are not deletable */
  it('reads as ON when the flag never arrived, rather than offering to delete it', () => {
    const item = find(torrent({}), 'keep')
    expect(item && 'checked' in item && item.checked).toBe(true)
  })

  it('sends both directions', () => {
    const a = actions()
    const on = find(torrent({ ephemeral: true }), 'keep', a)
    if (on && 'apply' in on) on.apply(true)
    expect(a.setKept).toHaveBeenCalledWith(true)

    const off = find(torrent({ ephemeral: false }), 'keep', a)
    if (off && 'apply' in off) off.apply(false)
    expect(a.setKept).toHaveBeenCalledWith(false)
  })

  /** the message names a torrent by infohash, so without one the control would do nothing at all */
  it('is disabled, with a reason, when there is no infohash to name', () => {
    const item = find(torrent({ infoHash: undefined }), 'keep')
    expect(item?.disabled).toBeTruthy()
  })

  it('is offered on every torrent, not only the deletable ones', () => {
    expect(find(torrent({ ephemeral: false }), 'keep')).toBeTruthy()
    expect(find(torrent({ ephemeral: true }), 'keep')).toBeTruthy()
  })

  it('never says ephemeral or cache where a person can read it', () => {
    for (const t of [torrent({ ephemeral: true }), torrent({ ephemeral: false })]) {
      const item = find(t, 'keep')!
      expect(item.label + ' ' + (item.hint ?? '')).not.toMatch(/ephemeral|cache|evict/i)
    }
  })
})

/*
 * Both offered from ONE list, which is what puts them in the right-click menu and in the torrent's
 * settings at once: `home.tsx` builds both surfaces from `buildTorrentOptions`.
 */
describe('taking the torrent itself away', () => {
  it('offers both wherever there is a magnet', () => {
    const t = torrent({ files: [{ name: 'a.mkv', size: 10, index: 0 }] })
    expect(find(t, 'copy-magnet')?.label).toBe('Copy magnet')
    expect(find(t, 'save-torrent-file')?.label).toBe('Save .torrent')
  })

  it('offers neither without one, because a magnet is the whole of what they act on', () => {
    const t = torrent({ magnet: '' })
    expect(find(t, 'copy-magnet')).toBeUndefined()
    expect(find(t, 'save-torrent-file')).toBeUndefined()
  })

  it('runs the action it was given', () => {
    const a = actions()
    const t = torrent({ files: [{ name: 'a.mkv', size: 10, index: 0 }] })
    const copy = find(t, 'copy-magnet', a)!
    const save = find(t, 'save-torrent-file', a)!
    if (copy.kind === 'action') copy.run()
    if (save.kind === 'action') save.run()
    expect(a.copyMagnet).toHaveBeenCalled()
    expect(a.saveTorrentFile).toHaveBeenCalled()
  })

  /*
   * Copying needs NOTHING from the engine and saving needs the metadata, so they disable differently.
   * There is no copy of an info dictionary to hand back: a magnet carries an infohash and the engine
   * fetches the rest, after which it lives only in the resume blob.
   */
  it('keeps Copy magnet live on a torrent this device is not running', () => {
    const ghost = torrent({ state: 'missing', flags: 0, files: [] })
    expect(find(ghost, 'copy-magnet')?.disabled, 'a magnet is known without the engine').toBeUndefined()
  })

  it('disables Save .torrent until the metadata is there, and says which reason', () => {
    const waiting = find(torrent({ files: [] }), 'save-torrent-file')
    expect(waiting?.disabled).toMatch(/metadata/)

    const ghost = find(torrent({ state: 'missing', flags: 0, files: [] }), 'save-torrent-file')
    expect(ghost?.disabled, 'a ghost cannot be asked to write a resume blob').toMatch(/Not on this device/)

    const ready = find(torrent({ files: [{ name: 'a.mkv', size: 10, index: 0 }] }), 'save-torrent-file')
    expect(ready?.disabled, 'this is the case the whole feature is for').toBeUndefined()
  })
})

describe('copying what names a torrent', () => {
  const ids = (t: Torrent) => flat(t).map((i) => i.id)

  it('offers its name and its info hash just before its magnet', () => {
    expect(ids(torrent()).filter((id) => id.startsWith('copy-'))).toEqual(['copy-name', 'copy-info-hash', 'copy-magnet'])
    expect(find(torrent(), 'copy-name')?.label).toBe('Copy name')
    expect(find(torrent(), 'copy-info-hash')?.label).toBe('Copy info hash')
  })

  it('offers no info hash to copy before there is one, and still the name', () => {
    expect(ids(torrent({ infoHash: undefined }))).not.toContain('copy-info-hash')
    expect(ids(torrent({ infoHash: undefined }))).toContain('copy-name')
  })

  it('offers both on a torrent this device is not running, and on one with no magnet', () => {
    for (const t of [torrent({ state: 'missing', flags: 0, files: [] }), torrent({ magnet: '' })]) {
      for (const id of ['copy-name', 'copy-info-hash']) {
        expect(find(t, id), id).toBeDefined()
        expect(find(t, id)?.disabled, id).toBeUndefined()
      }
    }
  })

  it('waits for the name of a magnet that carries none until its metadata names it', () => {
    const bare = 'magnet:?xt=urn:btih:aabbccddeeff00112233445566778899aabbccdd'
    for (const files of [[], undefined]) {
      expect(find(torrent({ magnet: bare, files }), 'copy-name')?.disabled).toBe('Waiting for metadata')
    }
    // named by its magnet, by its metadata, or, for a ghost, by what was stored with it
    for (const t of [torrent({ magnet: bare + '&dn=Sintel', files: [] }), torrent({ magnet: bare }), torrent({ magnet: bare, state: 'missing', flags: 0, files: [] })]) {
      expect(find(t, 'copy-name'), t.state).toBeDefined()
      expect(find(t, 'copy-name')?.disabled, t.state).toBeUndefined()
    }
  })

  it('runs the action each one names', () => {
    const a = actions()
    for (const [id, fn] of [['copy-name', a.copyName], ['copy-info-hash', a.copyInfoHash]] as const) {
      const item = find(torrent(), id, a)!
      if (item.kind !== 'action') throw new Error(`${id} is not an action`)
      item.run()
      expect(fn, id).toHaveBeenCalledTimes(1)
    }
    expect(a.copyMagnet).not.toHaveBeenCalled()
  })
})

describe('putting the torrent in a group', () => {
  const GROUPS = [{ id: 'g1', name: 'Week 2', holds: true }, { id: 'g2', name: 'Weekend', holds: false }]
  const withGroups = (t: Torrent, a = actions()) => buildTorrentOptions(t, a, { savedToUserStorage: false, groups: GROUPS })

  it('comes last, a box per group ticked where the torrent is, then New group...', () => {
    const groups = withGroups(torrent({ queuePosition: 2 }))
    const last = groups.at(-1)!
    expect([last.id, last.label]).toEqual(['groups', 'Groups'])
    expect(last.items.map((item) => [item.kind, item.label, item.kind === 'toggle' && item.checked])).toEqual([
      ['toggle', 'Week 2', true], ['toggle', 'Weekend', false], ['action', 'New group...', false],
    ])
  })

  it('puts it in or takes it out of the group whose box is pressed, and asks for a name for a new one', () => {
    const a = actions()
    const [week, weekend, fresh] = withGroups(torrent(), a).at(-1)!.items
    if (week?.kind !== 'toggle' || weekend?.kind !== 'toggle' || fresh?.kind !== 'action') throw new Error('not two boxes and an action')
    week.apply(false)
    weekend.apply(true)
    expect(a.setInGroup.mock.calls).toEqual([['g1', false], ['g2', true]])
    fresh.run()
    expect(a.newGroup).toHaveBeenCalledTimes(1)
  })

  it('is offered on a torrent this device is not running too, and on none without an info hash or without the groups', () => {
    expect(withGroups(torrent({ state: 'missing', files: [] })).at(-1)!.id).toBe('groups')
    expect(withGroups(torrent({ infoHash: undefined })).map((group) => group.id)).not.toContain('groups')
    expect(buildTorrentOptions(torrent(), actions(), { savedToUserStorage: false }).map((group) => group.id)).not.toContain('groups')
  })
})

describe('in the language of the page', () => {
  afterEach(() => startLanguage({ language: 'en', languages: ['en-US'] }))

  // between them these show every word the list has: each group, item, hint and reason
  const SHAPES: [Partial<Torrent>, TorrentOptionContext][] = [
    [{ queuePosition: 2, downloadLimit: 8_000_000 }, { savedToUserStorage: true, folderReady: true, folderName: 'Downloads', intended: 'folder', sessionLimits: { down: 5_000_000, up: 0 }, groups: [] }],
    [{ state: 'paused' }, { savedToUserStorage: false, folderReady: true, intended: 'folder', sessionLimits: { down: 5_000_000, up: 0 } }],
    [{ state: 'seeding', progress: 1, files: [{ name: 'a.mkv', size: 1e9, index: 0 }, { name: 'b.mkv', size: 1e9, index: 1 }] }, { savedToUserStorage: false }],
    [{ state: 'seeding', progress: 1, files: [{ name: 'a.mkv', size: 1e9, index: 0 }, { name: 'b.mkv', size: 1e9, index: 1 }], wantedFiles: [0] }, { savedToUserStorage: false }],
    [{ state: 'seeding', progress: 1, files: [{ name: 'a.mkv', size: 1e9, index: 0 }] }, { savedToUserStorage: false }],
    [{ state: 'missing', files: [], lost: [] }, { savedToUserStorage: false }],
    [{ state: 'starting', files: undefined }, { savedToUserStorage: false }],
    [{ state: 'retrying' }, { savedToUserStorage: false }],
    [{ state: 'checking', infoHash: undefined }, { savedToUserStorage: false }],
    [{ state: 'queued', flags: TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged }, { savedToUserStorage: false }],
  ]
  const words = () => SHAPES.flatMap(([over, context]) => buildTorrentOptions(torrent(over), actions(), context)
    .flatMap(group => [group.label, ...group.items.flatMap(item => [item.label, item.hint, item.disabled])]))
    .filter(text => text !== undefined)

  it('writes every one of its words in German', async () => {
    const english = words()
    for (const text of ['Queue position 3', '8 MB/s, held to 5 MB/s in total', 'Moves to Downloads when it finishes', 'Move to your folder', 'Still starting', 'Already checking', 'Waiting for the info hash', 'Copy name', 'Copy info hash', 'Groups', 'New group...']) {
      expect(english).toContain(text)
    }
    expect(english).toContain('Force start')
    await startLanguage({ language: 'de', languages: ['de-DE'], catalogues: { '../locales/de.json': async () => de } })
    const german = words()
    expect(german).toHaveLength(english.length)
    expect(english.filter((text, i) => german[i] === text)).toEqual([])
    expect(german).toContain('Position 3 in der Warteschlange')
  })

  it('has several files to find where this device has no list of them, in French too, which counts none as one', async () => {
    await startLanguage({ language: 'fr', languages: ['fr-FR'], catalogues: { '../locales/fr.json': async () => fr } })
    expect(find(torrent({ state: 'missing', lost: [] }), 'find-files')!.label).toBe('Rechercher les fichiers')
  })

  it('disables and checks DHT/PeX toggles when disabled globally in Settings', async () => {
    const groups = buildTorrentOptions(torrent({ flags: 0 }), actions(), {
      savedToUserStorage: false,
      networkSettings: { disableDht: true, disablePex: true },
    })
    const peersGroup = groups.find((g) => g.id === 'peers')!
    const dht = peersGroup.items.find((i) => i.id === 'dht')!
    const pex = peersGroup.items.find((i) => i.id === 'pex')!
    expect(dht.kind === 'toggle' && dht.checked).toBe(true)
    expect(dht.disabled).toBe('Disabled in Settings')
    expect(pex.kind === 'toggle' && pex.checked).toBe(true)
    expect(pex.disabled).toBe('Disabled in Settings')

    await startLanguage({ language: 'fr', languages: ['fr-FR'], catalogues: { '../locales/fr.json': async () => fr } })
    const frGroups = buildTorrentOptions(torrent({ flags: 0 }), actions(), {
      savedToUserStorage: false,
      networkSettings: { disableDht: true, disablePex: false },
    })
    const frPeers = frGroups.find((g) => g.id === 'peers')!
    expect(frPeers.items.find((i) => i.id === 'dht')!.disabled).toBe('Désactivé dans Paramètres')
    expect(frPeers.items.find((i) => i.id === 'pex')!.disabled).toBeUndefined()
  })

  it('includes Custom list-order Move up and Move down actions only when supplied', () => {
    expect(find(torrent(), 'list-move-up')).toBeUndefined()
    expect(find(torrent(), 'list-move-down')).toBeUndefined()

    const moveUp = vi.fn()
    const moveDown = vi.fn()
    const a = { ...actions(), moveUp, moveDown }
    const up = find(torrent(), 'list-move-up', a)
    const down = find(torrent(), 'list-move-down', a)
    expect(up?.kind).toBe('action')
    expect(down?.kind).toBe('action')
    if (up?.kind === 'action') up.run()
    if (down?.kind === 'action') down.run()
    expect(moveUp).toHaveBeenCalledTimes(1)
    expect(moveDown).toHaveBeenCalledTimes(1)
  })
})
