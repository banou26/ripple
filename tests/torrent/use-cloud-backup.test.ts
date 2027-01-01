import { describe, expect, it, test } from 'vitest'

import { DEMO_MAGNET } from '../../src/torrent/constants'
import { magnetInfoHash } from '../../src/torrent/magnet'
import { isAbsent, isLocked, isUnreadable } from '../../src/torrent/cloud-errors'
import { backupOf, classifyAvailability } from '../../src/torrent/use-cloud-backup'
import type { Persisted } from '../../src/torrent/library'

/**
 * What a storage-availability answer means, and specifically when it means "try again".
 *
 * The bug these were written for: `false` was read as "this user has no cloud", which is terminal
 * by design and correctly renders nothing. It is also what a signed-in account looks like when the
 * connect token could not be pulled through the broker in time, and in that reading it is not
 * terminal at all. Nothing distinguished them, so a transient failure at page load left the library
 * silently un-backed-up for the whole session, with no retry armed and no indication on screen.
 *
 * Observed live on 2026-08-16: signed in, Premium, `account.info()` answering normally, and no
 * Library stat rendered at all.
 */

test('storage that answers yes connects and syncs', () => {
  expect(classifyAvailability(true, true)).toEqual({
    connected: true, status: 'syncing', reason: null, retry: false,
  })
})

test('a signed-out user parks quietly rather than retrying', () => {
  // the resting state for most visitors, and nothing is wrong with it: account.onChange is what
  // picks them up if they do connect, so a retry loop here would only burn cycles
  expect(classifyAvailability(false, false)).toEqual({
    connected: false, status: 'off', reason: 'signed-out', retry: false,
  })
})

test('a signed-in user with no storage grant retries instead of parking', () => {
  // THE REGRESSION. Identical input to the case above except for the account, and it used to reach
  // the identical terminal 'off'.
  expect(classifyAvailability(false, true)).toEqual({
    connected: false, status: 'error', reason: 'no-storage-grant', retry: true,
  })
})

test('a broker that never answers retries, signed in or not', () => {
  for (const signedIn of [true, false]) {
    expect(classifyAvailability(null, signedIn)).toEqual({
      connected: false, status: 'error', reason: 'broker-timeout', retry: true,
    })
  }
})

/**
 * The two answers that mean "no" must never both be terminal, whatever else changes about them.
 * Stated as its own assertion because it is the invariant, and the cases above are its instances.
 */
test('nothing that could be transient is left without a retry', () => {
  const outcomes = [
    classifyAvailability(null, true),
    classifyAvailability(null, false),
    classifyAvailability(false, true),
  ]
  expect(outcomes.every((o) => o.retry)).toBe(true)
  // and the one genuinely terminal answer stays terminal, so the retry is not simply always on
  expect(classifyAvailability(false, false).retry).toBe(false)
})

test('every unconnected verdict names a reason a UI can show', () => {
  const inputs: [boolean | null, boolean][] = [[null, true], [null, false], [false, true], [false, false]]
  for (const [available, signedIn] of inputs) {
    const verdict = classifyAvailability(available, signedIn)
    expect(verdict.connected).toBe(false)
    expect(verdict.reason).toBeTruthy()
  }
})

/**
 * Whether the store is saying "there is no backup" or "I could not tell you".
 *
 * The distinction decides whether the local library is written up as a fresh backup or held back
 * untouched, so being wrong in one direction loses a user's library and in the other never starts
 * syncing at all. It is a message test because that is all that survives the broker boundary:
 * custom error properties are stripped, and only `message` and `code` come through.
 */
describe('recognising an absent backup', () => {
  it('accepts the api refusing to presign a path with no row', () => {
    expect(isAbsent(new Error('Not found'))).toBe(true)
  })

  /**
   * THE REGRESSION. The presign succeeds, the object fetch 404s, and the message says nothing
   * about "not found". Observed live on 2026-08-16: the sync retried on its backoff indefinitely
   * and the library was never backed up.
   */
  it('accepts a committed row whose object is not in the bucket', () => {
    expect(isAbsent(new Error('storage: read failed (404)'))).toBe(true)
  })

  /**
   * The code beats the message, which is the whole point of it existing: a rewording upstream
   * cannot break this, and there is one thing to test rather than two sentences to parse.
   */
  it('accepts the typed code whatever the message says', () => {
    const typed = Object.assign(new Error('completely unrelated wording'), { code: 'FKN_STORAGE_NOT_FOUND' })
    expect(isAbsent(typed)).toBe(true)
  })

  it('is not fooled by some other code', () => {
    const locked = Object.assign(new Error('storage locked'), { code: 'FKN_E2E_LOCKED' })
    expect(isAbsent(locked)).toBe(false)
  })

  /** Everything else is inconclusive, and must never seed over a backup that may still be good. */
  it.each([
    ['a server fault', 'storage: read failed (500)'],
    ['a gateway fault', 'storage: read failed (502)'],
    ['a refusal', 'storage: read failed (403)'],
    ['a broker timeout', 'broker timed out'],
    ['a network failure', 'Failed to fetch'],
    ['nothing at all', ''],
  ])('holds the backup back on %s', (_name, message) => {
    expect(isAbsent(new Error(message))).toBe(false)
  })

  /** 404 has to be the STATUS, not a coincidence in a path or a byte count. */
  it('does not fire on a 404 that is part of some other number', () => {
    expect(isAbsent(new Error('storage: read failed (4040)'))).toBe(false)
    expect(isAbsent(new Error('read 404040 bytes'))).toBe(false)
  })

  it('treats storage transfer failures as transient connection errors', () => {
    const err = new Error('storage: transfer failed')
    expect(isAbsent(err)).toBe(false)
    expect(isUnreadable(err)).toBe(false)
    expect(isLocked(err)).toBe(false)
  })
})

/**
 * What a write publishes, which is where a removal used to be undone.
 *
 * Found 2026-09-12 with ripple on two origins sharing one library: the cloud still listed an entry
 * removed here, "only the cloud has it" is the rule that keeps another device's new torrent, so the
 * write put it back and the next load restored it as a row with no files.
 */
describe('the list a write publishes', () => {
  const HASH = 'a'.repeat(40)
  const OTHER = 'b'.repeat(40)
  const DEMO = magnetInfoHash(DEMO_MAGNET)!
  const entry = (infoHash: string, over: Partial<Persisted> = {}): Persisted => ({
    infoHash, magnet: 'magnet:?xt=urn:btih:' + infoHash, savePath: '/dl/' + infoHash, addedAt: 1_000, ...over,
  })
  const hashes = (list: { infoHash: string }[]) => list.map((e) => e.infoHash)

  /** THE REGRESSION: this device removed it, the cloud still lists it. */
  it('does not put back an entry removed here', () => {
    expect(hashes(backupOf([], [entry(HASH)], [{ infoHash: HASH, removedAt: 2_000 }]))).toEqual([])
  })

  it('keeps an entry another device added since this one restored', () => {
    // the reason the merge keeps what only the cloud has, which a removal must not break
    expect(hashes(backupOf([entry(HASH)], [entry(HASH), entry(OTHER)], []))).toEqual([HASH, OTHER])
  })

  it('leaves the account as it is where another device lists the same torrents in another order and place', () => {
    const account = backupOf([entry(HASH), entry(OTHER)], null, [])
    const there = [entry(OTHER, { savePath: '/native/' + OTHER }), entry(HASH)]
    expect(JSON.stringify(backupOf(there, account as Persisted[], []))).toBe(JSON.stringify(account))
  })

  it('publishes a torrent added again after its removal, even from a device holding the older copy', () => {
    const published = backupOf([entry(HASH, { addedAt: 1_000 })], [entry(HASH, { addedAt: 3_000 })], [{ infoHash: HASH, removedAt: 2_000 }])
    expect(published).toMatchObject([{ infoHash: HASH, addedAt: 3_000 }])
  })

  it('leaves the first-run demo out until someone claims it', () => {
    expect(hashes(backupOf([entry(DEMO, { ephemeral: true })], null, []))).toEqual([])
    expect(hashes(backupOf([entry(DEMO, { ephemeral: false })], null, []))).toEqual([DEMO])
  })

  it('keeps any other temporary torrent, which syncs on purpose', () => {
    expect(hashes(backupOf([entry(HASH, { ephemeral: true })], null, []))).toEqual([HASH])
  })

  it('publishes no device-local field', () => {
    const [published] = backupOf([entry(HASH, { started: true, paused: true, seedStopped: true, seedBypass: true, ephemeral: false, lastUsedAt: 9, saveTo: 'folder', switches: 512 })], null, [])
    expect(Object.keys(published!).filter((key) => ['started', 'paused', 'seedStopped', 'seedBypass', 'ephemeral', 'lastUsedAt', 'saveTo', 'switches'].includes(key))).toEqual([])
  })

  it('mirrors private: true across devices and preserves it monotonically on merge', () => {
    const [localOnly] = backupOf([entry(HASH, { private: true })], null, [])
    expect(localOnly!.private).toBe(true)
    const [cloudOnly] = backupOf([], [entry(HASH, { private: true })], [])
    expect(cloudOnly!.private).toBe(true)
    const [fromLocal] = backupOf([entry(HASH, { private: true })], [entry(HASH)], [])
    expect(fromLocal!.private).toBe(true)
    const [fromCloud] = backupOf([entry(HASH)], [entry(HASH, { private: true })], [])
    expect(fromCloud!.private).toBe(true)
    const [pub] = backupOf([entry(HASH)], null, [])
    expect(pub!.private).toBeUndefined()
  })

  it('keeps the name, size and files the account knows where this device has none yet', () => {
    const known = { name: 'Film', size: 10, files: [{ name: 'film.mkv', size: 10, index: 0 }] }
    expect(backupOf([entry(HASH)], [entry(HASH, known)], [])).toMatchObject([known])
    // a file list from before 2026-12-23 has no numbers, and gives way to one that has them
    const old = { ...known, files: [{ name: 'film.mkv', size: 10 }] }
    expect(backupOf([entry(HASH, old)], [entry(HASH, known)], [])).toMatchObject([known])
    expect(backupOf([entry(HASH, known)], [entry(HASH, old)], []), 'the control: this device knows more').toMatchObject([known])
  })

  it('still agrees the byte counters by maximum', () => {
    const [published] = backupOf([entry(HASH, { uploaded: 5 })], [entry(HASH, { uploaded: 9 })], [])
    expect(published!.uploaded).toBe(9)
  })
})
