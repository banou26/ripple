import type { TorrentSnapshot } from '../../src/torrent/client'

import { afterEach, describe, expect, it } from 'vitest'

import { startLanguage } from '../../src/i18n'
import { toPause, toResume } from '../../src/router/bulk-selection'
import { isActive, snapshotState, snapshotToTorrent } from '../../src/torrent/use-torrents'

/**
 * What a row CALLS a torrent, which is the only description of it most people ever read.
 *
 * The case this file was written for: a torrent that finished downloading showed QUEUED. Nothing was
 * wrong with the transfer, and nothing in the app said otherwise, so the row was the entire evidence
 * and it was describing the session rather than the torrent. Two ordinary paths reach it, and both
 * arrive with every byte already on disk:
 *
 *  - libtorrent parks a finished torrent past its own `active_seeds` limit. Paused, auto-managed,
 *    no error: queued in libtorrent's sense, done in the person's.
 *  - `applyViewing` idle-parks an ephemeral cache torrent the moment its last viewer leaves, which
 *    is what happens the instant somebody closes a download page or a player.
 *
 * libtorrent state_t, for the numbers below: 1 checking_files, 2 downloading_metadata,
 * 3 downloading, 4 finished, 5 seeding, 7 checking_resume_data.
 */

const snap = (status: Partial<NonNullable<TorrentSnapshot['status']>> | null, over: Partial<TorrentSnapshot> = {}): TorrentSnapshot => ({
  handle: 1,
  magnet: 'magnet:?xt=urn:btih:abc',
  files: { storageIndex: 0, pieceLength: 1 << 18, numPieces: 10, totalSize: 100, files: [] },
  status: status && { state: 3, paused: false, ...status },
  bitfield: null,
  recovery: null,
  userPaused: false,
  displayDownloadRate: 0,
  ...over,
} as unknown as TorrentSnapshot)

describe('the state a torrent row shows', () => {
  it('says Completed for a finished torrent the ENGINE stopped, not Queued', () => {
    expect(snapshotState(snap({ state: 4, paused: true }))).toBe('completed')
  })

  it('says Completed for a seeding torrent parked by the session queue', () => {
    expect(snapshotState(snap({ state: 5, paused: true }))).toBe('completed')
  })

  /**
   * The control for the two above. If completion were being read from something that is true of
   * every stopped torrent, this would say Completed as well, and the assertions above would pass for a
   * reason that has nothing to do with the torrent having its bytes.
   */
  it('still says Queued for an UNFINISHED torrent the engine stopped', () => {
    expect(snapshotState(snap({ state: 3, paused: true }))).toBe('queued')
  })

  // qBittorrent's word for a finished torrent that does not run, whoever stopped it, and Start is what its row offers
  it('says Completed for a finished torrent the person stopped, and Paused for an unfinished one', () => {
    expect(snapshotState(snap({ state: 5, paused: true }, { userPaused: true }))).toBe('completed')
    expect(snapshotState(snap({ state: 4, paused: true }, { userPaused: true }))).toBe('completed')
    expect(snapshotState(snap({ state: 3, paused: true }, { userPaused: true }))).toBe('paused')
    expect(toResume([snapshotToTorrent(snap({ state: 5, paused: true }))])).toHaveLength(1)
  })

  it('says Checking for a check that runs, and for one libtorrent holds paused while it waits its turn', () => {
    expect(snapshotState(snap({ state: 1 }))).toBe('checking')
    expect(snapshotState(snap({ state: 7, paused: true, autoManaged: true }))).toBe('checking')
    expect(snapshotState(snap({ state: 1, paused: true, autoManaged: true }))).toBe('checking')
  })

  /**
   * Measured live on 2026-11-06: a torrent paused from the bulk bar while it was still checking kept
   * reading Checking, and libtorrent does not check a paused torrent, so it stayed that way with no Resume
   * anywhere. Ripple's pause clears auto-management, which is what tells it apart from the wait above.
   */
  it('says Paused, not Checking, once a pause lands on a check, so the torrent can be resumed', () => {
    for (const state of [1, 7]) {
      const paused = snap({ state, paused: true, autoManaged: false }, { userPaused: true })
      expect(snapshotState(paused)).toBe('paused')
      expect(toResume([snapshotToTorrent(paused)])).toHaveLength(1)
      // stopped by something other than the person, it reads Queued, as any other stopped torrent
      expect(snapshotState(snap({ state, paused: true, autoManaged: false }))).toBe('queued')
    }
  })

  // libtorrent's `finished` (every chosen file, not every piece) uploads what it has, so it is Seeding too
  it('says Seeding for any finished torrent that runs', () => {
    expect(snapshotState(snap({ state: 3 }))).toBe('downloading')
    expect(snapshotState(snap({ state: 5 }))).toBe('seeding')
    expect(snapshotState(snap({ state: 4 }))).toBe('seeding')
  })

  it('reports a retry over everything except the person\'s own pause', () => {
    const recovery = { reason: 'stalled', attempt: 1, retryAt: 0 }
    expect(snapshotState(snap({ state: 4, paused: true }, { recovery } as Partial<TorrentSnapshot>))).toBe('retrying')
    expect(snapshotState(snap({ state: 4, paused: true }, { recovery, userPaused: true } as Partial<TorrentSnapshot>))).toBe('completed')
    expect(snapshotState(snap({ state: 3, paused: true }, { recovery, userPaused: true } as Partial<TorrentSnapshot>))).toBe('paused')
  })

  it('waits rather than guessing when the engine has said nothing yet', () => {
    // layout but no status: known to exist, not known to be doing anything
    expect(snapshotState(snap(null))).toBe('queued')
    expect(snapshotState(snap(null, { files: null }))).toBe('downloading')
    // and offers Pause, as it will once the queue holds it or starts it
    expect(toPause([snapshotToTorrent(snap(null))])).toHaveLength(1)
  })

  // every reload of a torrent the person paused starts here, and its row offers Resume from the first beat
  it('says Paused before the engine reports on a torrent the person paused, or pauses it again', () => {
    expect(snapshotState(snap(null, { userPaused: true }))).toBe('paused')
    expect(snapshotState(snap(null, { userPaused: true, files: null }))).toBe('paused')
    expect(toResume([snapshotToTorrent(snap(null, { userPaused: true }))])).toHaveLength(1)
    // a torrent paused before the engine kept anything of it comes back running, for a beat
    expect(snapshotState(snap({ state: 3 }, { userPaused: true }))).toBe('paused')
    expect(snapshotState(snap({ state: 5 }, { userPaused: true }))).toBe('completed')
  })
})

/**
 * What the strip's ACTIVE counts.
 *
 * Measured against a real library on 2026-08-30: one torrent, complete, uploading at 264 kB/s to
 * more than forty peers that had dialled in, and the readout said `Active 0 / 1`. Seeding was not
 * counted. Next to `Download 0 B/s` and a `Peak` that samples download alone, all three of the first
 * numbers a person reads agreed that nothing was happening.
 */
describe('which torrents count as active', () => {
  it('counts seeding, which is the whole point of the fix', () => {
    expect(isActive('seeding')).toBe(true)
  })

  it('counts downloading, as it always did', () => {
    expect(isActive('downloading')).toBe(true)
  })

  /** the control: if this counted everything, the readout would be a torrent count with extra steps */
  it('does not count states that move no bytes', () => {
    for (const state of ['paused', 'queued', 'completed', 'error', 'missing', 'retrying', 'checking', 'starting'] as const) {
      expect(isActive(state), `${state} should not be active`).toBe(false)
    }
  })

  /** the two readouts have to agree: a snapshot that reads as seeding must also count as active */
  it('agrees with snapshotState, so a seeding row is never counted idle', () => {
    expect(isActive(snapshotState(snap({ state: 5 })))).toBe(true)
    expect(isActive(snapshotState(snap({ state: 3 })))).toBe(true)
    // and a complete torrent the engine parked is genuinely not transferring
    expect(isActive(snapshotState(snap({ state: 5, paused: true })))).toBe(false)
  })
})

describe('how long a download has left', () => {
  afterEach(() => startLanguage({ language: 'en', languages: ['en-US'] }))

  const eta = (seconds: number) =>
    snapshotToTorrent(snap({ state: 3, totalWanted: seconds * 1000, totalDone: 0, downloadRate: 1000 })).eta

  it('seconds, then minutes and padded seconds, then hours and minutes', () => {
    expect(eta(45)).toBe('45s')
    expect(eta(65)).toBe('1m 05s')
    expect(eta(3_900)).toBe('1h 5m')
  })

  // it read "queued", which is a state of its own: one that waits for its turn
  it('has no word for a download that nothing comes in for', () => {
    const { state, eta: left, etaSeconds } = snapshotToTorrent(snap({ state: 3, totalWanted: 100_000, totalDone: 40_000, downloadRate: 0 }))
    expect([state, left, etaSeconds]).toEqual(['downloading', '-', undefined])
  })

  it('follows the language of the page', async () => {
    await startLanguage({ language: 'fr', languages: ['fr-FR'], catalogues: { '../locales/fr.json': async () => ({}) } })
    expect(eta(3_900)).toBe('1h 5min')
  })

  // a pack with one file skipped and already held: 100 kB selected, 40 kB of it here, and the 80 kB of the
  // skipped file count in totalDone too, which is then more than the whole selection
  it('counts what is left of the selection, not of everything held', () => {
    const pack = snapshotToTorrent(snap({ state: 3, totalWanted: 100_000, totalWantedDone: 40_000, totalDone: 120_000, downloadRate: 1000 }))
    expect(pack.eta).toBe('1m 00s')
    expect(pack.etaSeconds).toBe(60)
  })

  it('still says how long is left for an engine that does not count the selection', () => {
    const older = snapshotToTorrent(snap({ state: 3, totalWanted: 100_000, totalDone: 40_000, downloadRate: 1000 }))
    expect(older.etaSeconds).toBe(60)
  })
})

describe('a download that has found nobody', () => {
  const NOW = 1_800_000_000_000

  it('says so on its row once the first search is over, and not before', () => {
    expect(snapshotToTorrent(snap({ state: 3 }, { noPeersSince: NOW - 89_000 }), NOW).noPeers).toBe(false)
    expect(snapshotToTorrent(snap({ state: 3 }, { noPeersSince: NOW - 90_000 }), NOW).noPeers).toBe(true)
  })

  // the engine leaves the field out of a torrent that has a peer, or that is not looking for one
  it('says nothing of a torrent the engine reports no search for', () => {
    expect(snapshotToTorrent(snap({ state: 3, numPeers: 4 }), NOW).noPeers).toBe(false)
    expect(snapshotToTorrent(snap({ state: 5 }), NOW).noPeers).toBe(false)
  })
})

describe('a download whose peers lack pieces to finish', () => {
  const NOW = 1_800_000_000_000

  it('sets unavailable once the grace period elapses, and not before', () => {
    expect(snapshotToTorrent(snap({ state: 3 }, { unavailableSince: NOW - 59_000 }), NOW).unavailable).toBe(false)
    expect(snapshotToTorrent(snap({ state: 3 }, { unavailableSince: NOW - 60_000 }), NOW).unavailable).toBe(true)
    expect(snapshotToTorrent(snap({ state: 3 }), NOW).unavailable).toBe(false)
  })
})
