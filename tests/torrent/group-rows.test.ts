import type { LibraryEntry } from '../../src/torrent/group-rows'
import type { TorrentGroup } from '../../src/torrent/groups'
import type { CardGroup, ListFilter, ListGroup } from '../../src/torrent/list-view'
import type { Torrent, TorrentState } from '../../src/torrent/types'

import { describe, expect, it } from 'vitest'

import {
  buildLibraryEntries, cardEntryGroups, entryKeyOfTorrent, groupCreationTime, summarizeGroup, visibleEntryTorrents,
} from '../../src/torrent/group-rows'
import { EMPTY_LIST_ORDER } from '../../src/torrent/list-order'
import { FILTERS, NO_COLLAPSED, NO_EXPANDED } from '../../src/torrent/list-view'

const hash = (c: string) => c.repeat(40)

const mkTorrent = (c: string, over: Partial<Torrent> = {}): Torrent => ({
  id: c,
  infoHash: hash(c),
  magnet: `magnet:?xt=urn:btih:${hash(c)}`,
  name: `Torrent ${c}`,
  size: 1_000,
  downloaded: 1_000,
  progress: 1,
  state: 'completed',
  down: 0,
  up: 0,
  peers: 0,
  seeds: 0,
  eta: '-',
  flags: 0,
  queuePosition: -1,
  stats: null,
  addedAt: 100,
  ...over,
})

const mkGroup = (id: string, name: string, memberHashes: string[], namedAt = 200): TorrentGroup => ({
  id,
  name,
  namedAt,
  members: memberHashes.map((infoHash) => ({ infoHash, at: 150 })),
})

describe('inline group rows and symlink model', () => {
  it('hides grouped torrents from loose top-level while allowing a torrent in multiple groups', () => {
    const shared = mkTorrent('a', { addedAt: 300 })
    const loose = mkTorrent('b', { addedAt: 250 })
    const g1 = mkGroup('g1', 'First', [hash('a')])
    const g2 = mkGroup('g2', 'Second', [hash('a')])

    const entries = buildLibraryEntries({
      torrents: [shared, loose],
      groups: [g1, g2],
      filter: 'all',
      searchText: '',
      sortKey: 'added',
      sortDir: 'desc',
      order: EMPTY_LIST_ORDER,
    })

    expect(entries.map((e) => e.key)).toEqual(['t:' + hash('b'), 'g:g1', 'g:g2'])
    expect(entries.filter((e) => e.kind === 'torrent').map((e) => e.torrent.id)).toEqual(['b'])
    const gEntries = entries.filter((e) => e.kind === 'group')
    expect(gEntries.map((g) => g.summary.members.map((m) => m.id))).toEqual([['a'], ['a']])

    // Expanding both groups deduplicates bulk-visible torrents by infoHash so multi-group symlinks count once.
    const grouped = cardEntryGroups(entries, 'all')
    const visible = visibleEntryTorrents(grouped, NO_COLLAPSED, new Set(['g1', 'g2']))
    expect(visible.map((t) => t.id)).toEqual(['b', 'a'])
  })

  it('says that a group waits for Wi-Fi while nothing in it runs and one download waits', () => {
    const says = (...states: TorrentState[]) => {
      const { state, listGroup } = summarizeGroup(mkGroup('g', 'Group', []), states.map((state, i) => mkTorrent(String(i), { state })), 'added', 'desc')
      return [state, listGroup]
    }
    expect(says('completed', 'paused', 'waiting')).toEqual(['waiting', 'active'])
    expect(says('waiting', 'downloading')).toEqual(['downloading', 'active'])
  })

  it('aggregates state priority, byte-weighted progress, transfer rates, ETA, and fetchable members', () => {
    const dl = mkTorrent('a', { state: 'downloading', size: 3_000, progress: 0.5, down: 300, up: 50, peers: 4, etaSeconds: 5 })
    const missing = mkTorrent('b', { state: 'missing', size: 1_000, progress: 0 })
    const group = mkGroup('g1', 'Mixed', [hash('a'), hash('b')])

    const summary = summarizeGroup(group, [dl, missing], 'added', 'desc')
    expect(summary.state).toBe('downloading')
    expect(summary.listGroup).toBe('active')
    expect(summary.size).toBe(4_000)
    expect(summary.progress).toBeCloseTo(1_500 / 4_000, 6)
    expect(summary.down).toBe(300)
    expect(summary.up).toBe(50)
    expect(summary.peers).toBe(4)
    expect(summary.etaSeconds).toBe(5)
    expect(summary.fetchable.map((t) => t.id)).toEqual(['b'])
    expect(summary.previewHashes).toEqual([hash('a'), hash('b')])
  })

  it('preserves group creation time across renames', () => {
    const g: TorrentGroup = { id: 'g1', name: 'Renamed', namedAt: 9_000, members: [{ infoHash: hash('a'), at: 1_200 }] }
    expect(groupCreationTime(g)).toBe(1_200)
  })

  it('sorts mixed entries and group members under custom order cleanly', () => {
    const t1 = mkTorrent('a', { addedAt: 10 })
    const t2 = mkTorrent('b', { addedAt: 20 })
    const t3 = mkTorrent('c', { addedAt: 30 })
    const g = mkGroup('g1', 'Folder', [hash('a'), hash('b')], 5)

    const entries = buildLibraryEntries({
      torrents: [t1, t2, t3],
      groups: [g],
      filter: 'all',
      searchText: '',
      sortKey: 'custom',
      sortDir: 'asc',
      order: {
        updatedAt: 50,
        top: [`g:g1`, `t:${hash('c')}`],
        groups: { g1: { updatedAt: 50, members: [hash('b'), hash('a')] } },
      },
    })

    expect(entries.map((e) => e.key)).toEqual(['g:g1', `t:${hash('c')}`])
    expect(entries[0]!.kind === 'group' ? entries[0]!.summary.members.map((m) => m.id) : []).toEqual(['b', 'a'])
  })

  it('uses the chosen size and keeps unknown values last across groups and loose rows', () => {
    const part = mkTorrent('a', {
      files: [{ index: 0, name: 'Chosen', size: 20 }, { index: 1, name: 'Other', size: 980 }],
      wantedFiles: [0],
    })
    const member = mkTorrent('b', { size: 100, state: 'downloading', etaSeconds: 42 })
    const unknown = mkTorrent('c', { size: 0, addedAt: 1 })
    const missing = mkTorrent('d', { size: 5, state: 'missing' })
    const groups = [mkGroup('one', 'One', [hash('b')]), mkGroup('away', 'Away', [hash('d')])]
    const sorted = (sortKey: 'size' | 'eta', sortDir: 'asc' | 'desc') => buildLibraryEntries({
      torrents: [unknown, missing, member, part], groups, filter: 'all', searchText: '', sortKey, sortDir, order: EMPTY_LIST_ORDER,
    }).map((entry) => entry.key)
    const small = 't:' + hash('a')
    const noSize = 't:' + hash('c')
    expect(sorted('size', 'asc')).toEqual([small, 'g:one', noSize, 'g:away'])
    expect(sorted('size', 'desc')).toEqual(['g:one', small, noSize, 'g:away'])
    for (const direction of ['asc', 'desc'] as const) {
      expect(sorted('eta', direction)).toEqual(['g:one', small, noSize, 'g:away'])
    }
  })

  it('matches group names or member names on search and hides empty categories under filter', () => {
    const t1 = mkTorrent('a', { name: 'Alpha', state: 'completed' })
    const g1 = mkGroup('g1', 'Cinema', [hash('a')])
    const empty = mkGroup('g2', 'Archives', [])

    const byGroupName = buildLibraryEntries({
      torrents: [t1],
      groups: [g1, empty],
      filter: 'all',
      searchText: 'cin',
      sortKey: 'added',
      sortDir: 'desc',
      order: EMPTY_LIST_ORDER,
    })
    expect(byGroupName.map((e) => (e.kind === 'group' ? e.group.id : e.torrent.id))).toEqual(['g1'])

    const filteredEmpty = buildLibraryEntries({
      torrents: [t1],
      groups: [g1, empty],
      filter: 'paused',
      searchText: '',
      sortKey: 'added',
      sortDir: 'desc',
      order: EMPTY_LIST_ORDER,
    })
    expect(filteredEmpty).toEqual([])
  })
})

describe('the cards under their headings', () => {
  const entriesOf = (...states: TorrentState[]): LibraryEntry[] =>
    states.map((state, i) => mkTorrent(String(i), { name: `${state} ${i}`, state })).map((torrent) => ({ kind: 'torrent', key: entryKeyOfTorrent(torrent), torrent }))
  const drawn = (groups: CardGroup<LibraryEntry>[]) =>
    groups.map(({ group, rows }) => [group, rows.map((entry) => entry.kind === 'torrent' ? entry.torrent.name : entry.group.name)])

  it('stacks the headings in order, keeps the order inside each, and leaves out empty ones', () => {
    expect(drawn(cardEntryGroups(entriesOf('missing', 'seeding', 'downloading', 'completed', 'queued'), 'all'))).toEqual([
      ['active', ['downloading 2', 'queued 4']], ['done', ['seeding 1', 'completed 3']], ['missing', ['missing 0']],
    ])
  })

  it('loses no row and repeats none', () => {
    const entries = entriesOf('downloading', 'seeding', 'paused', 'queued', 'completed', 'error', 'missing', 'retrying', 'checking', 'starting')
    const groups = cardEntryGroups(entries, 'all')
    expect(groups.map(({ group }) => group)).toEqual(['active', 'paused', 'done', 'missing'])
    expect(groups.flatMap(({ rows }) => rows.map(({ key }) => key)).sort()).toEqual(entries.map(({ key }) => key).sort())
  })

  /** The page hands its own, held while the pointer is in the list, so a row paused there keeps its heading. */
  it('puts each row under the heading it is handed', () => {
    const entries = entriesOf('downloading', 'paused')
    expect(drawn(cardEntryGroups(entries, 'all', () => 'active'))).toEqual([['active', ['downloading 0', 'paused 1']]])
  })

  /** A heading under a one-state filter only repeats the filter, and Downloading would count rows the filter leaves out. */
  it('draws headings only under a filter that mixes states', () => {
    const entries = entriesOf('seeding', 'downloading')
    for (const filter of FILTERS) {
      const mixed = filter === 'all' || filter === 'library' || filter === 'temporary'
      expect(drawn(cardEntryGroups(entries, filter)), filter)
        .toEqual(mixed ? [['active', ['downloading 1']], ['done', ['seeding 0']]] : [[null, ['seeding 0', 'downloading 1']]])
    }
  })

  it('leaves out the rows of a folded heading, and none where no heading is drawn', () => {
    const entries = entriesOf('downloading', 'paused', 'seeding', 'missing')
    const shown = (filter: ListFilter, folded: ListGroup[]) =>
      visibleEntryTorrents(cardEntryGroups(entries, filter), new Set(folded), NO_EXPANDED).map(({ state }) => state)
    expect(shown('all', ['done', 'missing'])).toEqual(['downloading', 'paused'])
    expect(shown('seeding', ['done'])).toEqual(['downloading', 'paused', 'seeding', 'missing'])
  })
})
