import type { Torrent } from '../../src/torrent/types'
import type { ShareableMagnets } from '../../src/torrent/use-shareable-magnet'

import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { torrentKey } from '../../src/torrent/library'
import { magnetParam, magnetParams } from '../../src/torrent/magnet'
import { useShareableMagnet, useShareableMagnets } from '../../src/torrent/use-shareable-magnet'

/** The `.torrent` files this device kept, by key, as idb-keyval holds them; every key read, and reads held back. */
const kept = new Map<string, Uint8Array>()
const asked: string[] = []
const held = new Map<string, Promise<void>>()
vi.mock('idb-keyval', async (importOriginal) => ({
  ...await importOriginal<typeof import('idb-keyval')>(),
  get: async (key: string) => { asked.push(key); await held.get(key); return kept.get(key) },
}))

const encoder = new TextEncoder()
const str = (value: string) => `${encoder.encode(value).length}:${value}`
const torrentFile = (name: string, { tracker, flag }: { tracker: string, flag?: number }) => encoder.encode(
  'd' + str('announce') + str(tracker)
  + str('info') + 'd' + str('length') + 'i11e' + str('name') + str(name) + str('piece length') + 'i16384e' + str('pieces') + str('p'.repeat(20))
  + (flag === undefined ? '' : str('private') + `i${flag}e`)
  + 'ee',
)

const row = (hash: string, name: string): Torrent => ({
  id: hash, magnet: `magnet:?xt=urn:btih:${hash.repeat(40)}`, infoHash: hash.repeat(40), name, size: 11, downloaded: 0,
  progress: 0, state: 'downloading', down: 0, up: 0, peers: 0, seeds: 0, eta: '-', flags: 0, queuePosition: -1, stats: null, addedAt: 1,
})

// a, its file kept with a tracker; b, a magnet add with no file; p, private; z, whose private flag is 0 and so is not
kept.set(torrentKey('a'.repeat(40)), torrentFile('Kept', { tracker: 'https://tracker.example/announce' }))
kept.set(torrentKey('c'.repeat(40)), torrentFile('Members', { tracker: 'https://members.example/key/announce', flag: 2 }))
kept.set(torrentKey('d'.repeat(40)), torrentFile('Open', { tracker: 'https://open.example/announce', flag: 0 }))

const ROWS = { a: row('a', 'Kept'), b: row('b', 'Magnet'), p: row('c', 'Members'), z: row('d', 'Open') }

const reads: (ShareableMagnets | null)[] = []
const Probe = ({ rows }: { rows: Torrent[] }) => { reads.push(useShareableMagnets(rows)); return null }
const late: (ShareableMagnets | null)[] = []
const Late = ({ rows }: { rows: Torrent[] }) => { late.push(useShareableMagnets(rows)); return null }

describe('the magnets of the ticked rows', () => {
  it('are read before any copy, in the rows\' order, each as it is shared, and a private one left out', async () => {
    reads.length = 0
    const screen = await render(<Probe rows={[ROWS.z, ROWS.p, ROWS.b, ROWS.a]}/>)
    expect(reads[0], 'nothing to copy while they are read').toBeNull()
    await expect.poll(() => reads.at(-1)).not.toBeNull()
    const { magnets, left } = reads.at(-1)!
    expect(left).toBe(1)
    expect(magnets.map((magnet) => magnetParam(magnet, 'dn') ?? magnet)).toEqual(['Open', ROWS.b.magnet, 'Kept'])
    expect(magnetParams(magnets[2]!, 'tr'), 'from the file this device kept').toEqual(['https://tracker.example/announce'])

    const before = reads.length
    await screen.rerender(<Probe rows={[ROWS.a]}/>)
    expect(reads[before], 'another set of rows has nothing to copy until it is read').toBeNull()
    await expect.poll(() => reads.at(-1)?.magnets.length).toBe(1)
    expect(reads.at(-1)!.left).toBe(0)
  })

  it('are read once for the page from the files kept here, however the ticks change, until a torrent is added again', async () => {
    const again = row('e', 'Again')
    kept.set(torrentKey(again.infoHash!), torrentFile('Again', { tracker: 'https://again.example/announce' }))
    const other = row('f', 'Other')
    kept.set(torrentKey(other.infoHash!), torrentFile('Other', { tracker: 'https://other.example/announce' }))
    reads.length = 0
    asked.length = 0
    const screen = await render(<Probe rows={[again, other]}/>)
    await expect.poll(() => reads.at(-1)?.magnets.length).toBe(2)
    const once = asked.length
    await screen.rerender(<Probe rows={[again]}/>)
    await expect.poll(() => reads.at(-1)?.magnets.length).toBe(1)
    await screen.rerender(<Probe rows={[other, again]}/>)
    await expect.poll(() => reads.at(-1)?.magnets.length).toBe(2)
    expect(asked, 'nothing read again').toHaveLength(once)

    await screen.rerender(<Probe rows={[{ ...again, addedAt: 2 }]}/>)
    await expect.poll(() => reads.at(-1)?.magnets.length).toBe(1)
    expect(asked.length, 'a torrent removed and added again may have another file').toBeGreaterThan(once)
  })

  it('leave out a torrent whose file kept here since says it is private', async () => {
    // a magnet add before its metadata, or a row synced from another device before its file was needed
    const later = row('9', 'Later')
    const other = row('6', 'Other')
    reads.length = 0
    const screen = await render(<Probe rows={[later]}/>)
    await expect.poll(() => reads.at(-1)?.magnets).toEqual([later.magnet])
    expect(reads.at(-1)!.left, 'not known to be private with no file here').toBe(0)

    kept.set(torrentKey(later.infoHash!), torrentFile('Later', { tracker: 'https://members.example/key/announce', flag: 1 }))
    await screen.rerender(<Probe rows={[later, other]}/>)
    await expect.poll(() => reads.at(-1)?.magnets).toEqual([other.magnet])
    expect(reads.at(-1)!.left, 'copied with its tracker key after its file said private').toBe(1)
  })

  it('keep the newer ticks\' magnets when an older read answers after them', async () => {
    const slow = row('7', 'Slow')
    const quick = row('8', 'Quick')
    let letGo = () => {}
    held.set(torrentKey(slow.infoHash!), new Promise<void>((resolve) => { letGo = resolve }))
    reads.length = 0
    late.length = 0
    const Both = ({ rows, also }: { rows: Torrent[], also?: Torrent[] }) => <><Probe rows={rows}/>{also && <Late rows={also}/>}</>
    const screen = await render(<Both rows={[slow]}/>)
    await screen.rerender(<Both rows={[quick]}/>)
    await expect.poll(() => reads.at(-1)?.magnets).toEqual([quick.magnet])
    // the same read again, which answers right after the older one does
    await screen.rerender(<Both rows={[quick]} also={[slow]}/>)
    letGo()
    await expect.poll(() => late.at(-1)?.magnets).toEqual([slow.magnet])
    expect(reads.at(-1)?.magnets, 'the older read changed nothing').toEqual([quick.magnet])
  })

  it('leave nothing to copy when every one is private', async () => {
    reads.length = 0
    await render(<Probe rows={[ROWS.p]}/>)
    await expect.poll(() => reads.at(-1)?.left).toBe(1)
    expect(reads.at(-1)!.magnets).toEqual([])
  })
})

const one: ({ magnet: string | undefined | null } | null)[] = []
const Row = ({ t }: { t: Torrent }) => { one.push(useShareableMagnet(t)); return null }

describe('the magnet of one row', () => {
  it('is null for a private torrent, as the ticked rows leave it out, and its shared magnet for any other', async () => {
    one.length = 0
    const screen = await render(<Row t={ROWS.p}/>)
    expect(one[0], 'nothing to copy while it is read').toBeNull()
    await expect.poll(() => one.at(-1)).not.toBeNull()
    expect(one.at(-1)!.magnet, 'copied with its tracker key').toBeNull()

    for (const [t, name] of [[ROWS.z, 'Open'], [ROWS.a, 'Kept']] as const) {
      await screen.rerender(<Row t={t}/>)
      await expect.poll(() => magnetParam(one.at(-1)?.magnet ?? '', 'dn')).toBe(name)
    }
    // a magnet add with no file here is not known to be private
    await screen.rerender(<Row t={ROWS.b}/>)
    await expect.poll(() => one.at(-1)?.magnet).toBe(ROWS.b.magnet)
  })

  it('returns null rather than a stale public magnet while private transitions from undefined to true', async () => {
    one.length = 0
    const screen = await render(<Row t={ROWS.b}/>)
    await expect.poll(() => one.at(-1)?.magnet).toBe(ROWS.b.magnet)

    const before = one.length
    await screen.rerender(<Row t={{ ...ROWS.b, private: true }}/>)
    expect(one[before], 'returned stale public magnet on first render after private became true').toBeNull()
    await expect.poll(() => one.at(-1)).not.toBeNull()
    expect(one.at(-1)!.magnet).toBeNull()
  })
})
