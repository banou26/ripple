import type { DownloadTorrent } from '../../src/torrent/use-download-torrent'
import type { SaveEntry } from '../../src/torrent/save-file'

import './local-player'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { intl } from '../../src/i18n'
import { DownloadUnavailableError } from '../../src/torrent/save-file'
import { showEnglish, showIn } from '../i18n/show-in'
import { wordsIn } from '../i18n/words-in'

import de from '../../src/locales/de.json'

/**
 * What the download page puts on screen, and what it asks the save path for.
 *
 * Mounted through `/download`, which is the only way to reach this page: the `mode=download`
 * parameter that used to select it is gone from what Ripple writes AND from what it reads.
 *
 * The engine and the sink are both mocked: neither belongs in this measurement. What does belong is
 * the translation from a URL to a set of ENGINE file indices, because getting it wrong is silent.
 * `saveTorrentAsZipToDisk` used to read `files.map((f, index) => client.read(handle, index, ...))`,
 * so handing it any subset of a torrent's files exported the first N files under the names of the
 * chosen ones. Nothing throws, the zip opens, and the contents are the wrong episodes.
 */
const FILES = [
  { path: 'Pack.Name/E01.mkv', size: 1_400_000_000, offset: 0 },
  { path: 'Pack.Name/E02.mkv', size: 1_500_000_000, offset: 1_400_000_000 },
  { path: 'Pack.Name/E03.mkv', size: 1_600_000_000, offset: 2_900_000_000 },
  { path: 'Pack.Name/notes.txt', size: 2_048, offset: 4_500_000_000 },
]

/** Every file index the page has asked the engine to fetch, in order. Empty means nothing is moving. */
/** The files each claim names, the one the save starts at first. */
const claimed: number[][] = []
/** Every plan the page has sent the engine, which is what decides what the swarm is asked for. */
const planned: { wanted?: number[], firstLast?: boolean }[] = []
/** The torrents they were for, by the engine's numbers. */
const plannedFor: number[] = []
/** How many times the page has handed its claim back, which is what stops the fetching. */
const released = { count: 0, in: [] as number[] }
/** Every torrent handle the page asked the engine to resume before starting a download. */
const resumed: number[] = []

/**
 * What the library holds for this torrent.
 *
 * `ephemeral` is the one field that changes behaviour: it says this row is the page's own cache
 * entry rather than a torrent the person keeps, and only then may the page write a plan onto it.
 */
const listed = {
  current: [{ infoHash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', ephemeral: true, firstLast: false }],
}

const torrent = (over: Partial<DownloadTorrent> = {}): DownloadTorrent => ({
  /*
   * The page subscribes to engine resets and to state, because the card draws a frame of the release
   * where the file glyph used to be and thumbnail generation watches the engine for the bytes to make
   * one from.
   *
   * `onState` never fires here: with no snapshot arriving there is nothing to make a picture out of,
   * so these tests see the glyph, which is what they were written against.
   */
  client: {
    onEngineReset: () => () => {},
    onState: () => () => {},
    // latched in the real client, so a page that subscribes late is still answered
    onList: (cb: (list: unknown[]) => void) => { cb(listed.current); return () => {} },
    setPlan: (handle: number, plan: { wanted?: number[], firstLast?: boolean }) => { planned.push(plan); plannedFor.push(handle) },
    resume: (handle: number) => { resumed.push(handle) },
  } as unknown as DownloadTorrent['client'],
  claim: (toRead: number[]) => { claimed.push(toRead) },
  release: () => { released.count++ },
  snapshot: {
    handle: 7,
    magnet: 'magnet:?xt=urn:btih:abc&dn=Pack.Name',
    files: { storageIndex: 0, pieceLength: 1 << 20, numPieces: 4300, totalSize: 4_500_002_048, files: FILES },
    status: { numPeers: 82, uploadRate: 0 },
    bitfield: null,
    recovery: null,
    userPaused: false,
    displayDownloadRate: 8_700_000,
  },
  handle: 7,
  viewer: 'viewer-1',
  engineError: null,
  storageFull: false,
  ...over,
} as DownloadTorrent)

const state = { current: torrent() }
vi.mock('../../src/torrent/use-download-torrent', () => ({ useDownloadTorrent: () => state.current }))

/** The FKN quota as fkn.app's broker would read it, which no test here asks. */
const quota = { current: null as unknown }
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => quota.current }))

/** The picture this device holds for the torrent, or null for none, which is what the page sees by default. */
const thumb = { current: null as string | null }
vi.mock('../../src/torrent/use-thumbnails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/use-thumbnails')>()),
  useThumbnail: () => thumb.current,
}))

const saved = {
  zip: [] as { name: string, entries: SaveEntry[], viewer?: string }[],
  file: [] as { index: number, path: string, size: number, viewer?: string }[],
  /**
   * Leave the export RUNNING instead of resolving it, so a test can act while a job is in flight.
   *
   * Everything else in this file wants a save that has already finished, which is why the default
   * is to resolve on the spot.
   */
  holds: false,
  progress: null as null | ((fraction: number) => void),
  settle: null as null | { resolve: () => void, reject: (error: unknown) => void },
}

const held = () => (saved.holds
  ? new Promise<void>((resolve, reject) => { saved.settle = { resolve, reject } })
  : Promise.resolve())
vi.mock('../../src/torrent/save-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/save-file')>()),
  saveTorrentEntriesAsZipToDisk: async (
    _client: unknown, _handle: number, name: string, entries: SaveEntry[],
    onProgress?: (fraction: number) => void, options?: { viewer?: string },
  ) => { saved.zip.push({ name, entries, viewer: options?.viewer }); saved.progress = onProgress ?? null; return held() },
  saveTorrentFileToDisk: async (
    _client: unknown, _handle: number, index: number, path: string, size: number,
    onProgress?: (fraction: number) => void, options?: { viewer?: string },
  ) => { saved.file.push({ index, path, size, viewer: options?.viewer }); saved.progress = onProgress ?? null; return held() },
}))

/** Each `.torrent` the page asks for waits here until the test answers it with `result`. */
const exported = { result: 'saved' as 'saved' | 'no-metadata' | 'failed', settle: null as null | (() => void) }
// the module the page saves through, not torrent-export: the engine's worker imports that one, and runs no mock
vi.mock('../../src/torrent/torrent-file-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/torrent/torrent-file-sync')>()),
  saveSyncedTorrentFile: () => new Promise((resolve) => { exported.settle = () => resolve(exported.result) }),
}))

const sized = () => {
  const container = document.createElement('div')
  container.style.cssText = 'width: 900px; height: 700px;'
  document.body.append(container)
  return { container }
}

/**
 * base64 of `magnet:?xt=urn:btih:abc&dn=Pack.Name`, which is the legacy link form README publishes.
 *
 * It carries an infohash on purpose: without one the page cannot find its own entry in the library,
 * and everything that depends on knowing whose torrent this is silently does nothing.
 */
const MAGNET = 'bWFnbmV0Oj94dD11cm46YnRpaDphYmMmZG49UGFjay5OYW1l'

const downloadPage = async (search = '', magnet = MAGNET) => {
  const { default: Embed } = await import('../../src/router/embed')
  const { IntlRoot } = await import('../../src/i18n')
  return (
    <IntlRoot><MemoryRouter initialEntries={[`/download?magnet=${magnet}${search}`]}>
      <Embed mode="download" />
    </MemoryRouter></IntlRoot>
  )
}

const mount = async (search = '', magnet = MAGNET) => render(await downloadPage(search, magnet), sized())

/** The player, for the one test that checks this page is NOT what /watch renders. */
const mountPlayer = async (search = '') => {
  const { default: Embed } = await import('../../src/router/embed')
  const { IntlRoot } = await import('../../src/i18n')
  return render(
    <IntlRoot><MemoryRouter initialEntries={[`/watch?magnet=${MAGNET}${search}`]}>
      <Embed />
    </MemoryRouter></IntlRoot>,
    sized(),
  )
}

describe('the download route', () => {
  beforeEach(() => {
    state.current = torrent()
    thumb.current = null
    saved.zip = []
    saved.file = []
    saved.holds = false
    saved.progress = null
    saved.settle = null
    claimed.length = 0
    planned.length = 0
    plannedFor.length = 0
    released.count = 0
    released.in = []
    resumed.length = 0
    listed.current = [{ infoHash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', ephemeral: true, firstLast: false }]
  })

  it('stays the player on /watch, with the same query this page reads', async () => {
    /**
     * The one shipped consumer passes only `magnet`, on /watch. If this ever fails, the download
     * page has taken over a URL that is supposed to play.
     *
     * Only the ELEMENT is asserted, not any of its content: this file mocks the download hook and
     * leaves `usePlayerTorrent` real, so there is no torrent behind the player here and nothing for
     * it to name. That the player mounts at all is the whole claim.
     */
    const screen = await mountPlayer()
    await expect.poll(() => screen.container.querySelector('video')).not.toBeNull()
    expect(screen.container.querySelector('.cta'), 'the download card must not be mounted').toBeNull()
  })

  /**
   * The ROUTE is the whole of what chooses this page, and it has to do so with nothing in the query
   * saying so. The same URL used to be a player unless `mode=download` rode along, so a check that
   * only asserts the download card appears would have passed on the old code with the parameter and
   * on this one without it.
   */
  it('renders a download page instead of a player', async () => {
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()
    // the player must not be mounted behind it: it would claim its own viewer and read for nothing
    expect(screen.container.querySelector('video, main[data-widget] iframe')).toBeNull()
  })

  /**
   * `mode` is not a parameter of this app any more, so one left over in a copied query is inert
   * rather than contradicting the path it sits on.
   */
  it('ignores a stale mode=watch that rides along in the query', async () => {
    const screen = await mount('&mode=watch')
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()
    expect(screen.container.querySelector('video, main[data-widget] iframe')).toBeNull()
  })

  it('names a single file and offers it directly rather than as a zip of one', async () => {
    const screen = await mount('&files=2')
    await expect.element(screen.getByText('E03.mkv')).toBeInTheDocument()
    await expect.element(screen.getByText('1.6 GB')).toBeInTheDocument()

    await screen.getByRole('button', { name: 'Download' }).click()

    expect(saved.zip).toEqual([])
    expect(saved.file).toEqual([
      { index: 2, path: 'Pack.Name/E03.mkv', size: 1_600_000_000, viewer: 'viewer-1' },
    ])
  })

  /** The same rule as a library row's placeholder, drawn in the card's tile. */
  describe('draws what the link is about where its picture would be', () => {
    const glyph = (screen: Awaited<ReturnType<typeof mount>>) => screen.container.querySelector('.subject .glyph')!

    it('one video: a video file with its extension, inside the tile', async () => {
      const screen = await mount('&files=2')
      await expect.element(screen.getByText('E03.mkv')).toBeInTheDocument()
      const tile = glyph(screen)
      expect(tile.querySelector('.lucide-file-play')).not.toBeNull()
      const ext = tile.querySelector('.ext')!
      expect(ext.textContent).toBe('MKV')
      const inner = ext.getBoundingClientRect(), outer = tile.getBoundingClientRect()
      expect(inner.left).toBeGreaterThanOrEqual(outer.left)
      expect(inner.right).toBeLessThanOrEqual(outer.right)
      expect(inner.bottom).toBeLessThanOrEqual(outer.bottom)
    })

    it('one other file: a file with its extension', async () => {
      const screen = await mount('&files=3')
      await expect.element(screen.getByText('notes.txt')).toBeInTheDocument()
      expect(glyph(screen).querySelector('.lucide-file')).not.toBeNull()
      expect(glyph(screen).querySelector('.ext')?.textContent).toBe('TXT')
    })

    it('several files: the folder', async () => {
      const screen = await mount()
      await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()
      expect(glyph(screen).querySelector('.lucide-folder')).not.toBeNull()
      expect(glyph(screen).querySelector('.ext')).toBeNull()
    })

    it('before metadata, a video named on the magnet', async () => {
      state.current = torrent({ snapshot: { ...torrent().snapshot!, files: null }, handle: null })
      const screen = await mount('', btoa('magnet:?xt=urn:btih:abc&dn=Movie.2026.1080p.mkv'))
      await expect.element(screen.getByRole('button', { name: 'Loading torrent…' })).toBeInTheDocument()
      expect(glyph(screen).querySelector('.lucide-file-play')).not.toBeNull()
      expect(glyph(screen).querySelector('.ext')?.textContent).toBe('MKV')
    })

    it('a 16:9 picture fills the whole tile, cropped rather than letterboxed', async () => {
      const frame = document.createElement('canvas')
      frame.width = 320
      frame.height = 180
      thumb.current = frame.toDataURL()
      const screen = await mount('&files=2')
      await expect.element(screen.getByText('E03.mkv')).toBeInTheDocument()
      const img = glyph(screen).querySelector('img')!
      await expect.poll(() => img.complete && img.naturalWidth).toBe(320)
      const tile = glyph(screen)
      expect([img.offsetWidth, img.offsetHeight]).toEqual([tile.clientWidth, tile.clientHeight])
    })
  })

  /**
   * The regression this file exists for: a range must export the files it names.
   *
   * `1-2` on this torrent is E02 and E03. Reading by list position would export E01 and E02 under
   * those names, which is a silently wrong archive rather than a failure.
   */
  it('zips a range using the engine file indices, not positions in the filtered list', async () => {
    const screen = await mount('&files=1-2')
    await expect.element(screen.getByRole('button', { name: /Download 2 files as .zip/ })).toBeInTheDocument()
    // 1.5 GB + 1.6 GB, so the total describes the SELECTION rather than the torrent
    await expect.element(screen.getByText('3.1 GB · 2 files')).toBeInTheDocument()

    await screen.getByRole('button', { name: /Download 2 files as .zip/ }).click()

    expect(saved.file).toEqual([])
    expect(saved.zip).toHaveLength(1)
    expect(saved.zip[0]!.name).toBe('Pack.Name')
    expect(saved.zip[0]!.entries).toEqual([
      { index: 1, path: 'Pack.Name/E02.mkv', size: 1_500_000_000 },
      { index: 2, path: 'Pack.Name/E03.mkv', size: 1_600_000_000 },
    ])
    // and the export reads as the page's viewer, or the engine plans nothing and it crawls
    expect(saved.zip[0]!.viewer).toBe('viewer-1')
  })

  it('takes a comma list too', async () => {
    const screen = await mount('&files=0,3')
    await screen.getByRole('button', { name: /Download 2 files as .zip/ }).click()
    expect(saved.zip[0]!.entries.map((e) => e.index)).toEqual([0, 3])
  })

  it('downloads one file out of a multi-file selection from its own row', async () => {
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()

    // no click to open it: the list holds the choice this page is asking for, so it arrives open
    // every row announces its own file, so the list is not read as N identical buttons
    const rows = [...screen.container.querySelectorAll('.files .file button')]
    expect(rows.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Download E01.mkv', 'Download E02.mkv', 'Download E03.mkv', 'Download notes.txt',
    ])
    // which also means a row can be addressed by NAME here rather than by position
    await screen.getByRole('button', { name: 'Download E03.mkv', exact: true }).click()

    expect(saved.file).toEqual([
      { index: 2, path: 'Pack.Name/E03.mkv', size: 1_600_000_000, viewer: 'viewer-1' },
    ])
  })

  it('draws the files near the view of a pack of thousands, and downloads the last one from its own row', async () => {
    const many = Array.from({ length: 5_000 }, (_, i) => ({ path: `Pack.Name/${i}.bin`, size: 1_000, offset: i * 1_000 }))
    state.current = torrent()
    state.current.snapshot!.files!.files = many as never
    const screen = await mount()
    const rows = () => [...screen.container.querySelectorAll<HTMLElement>('.files .file')]
    await expect.poll(() => rows().length).toBeGreaterThan(0)
    expect(rows().length).toBeLessThanOrEqual(400)
    const list = screen.container.querySelector<HTMLElement>('.list')!
    await expect.poll(() => { list.scrollTop = list.scrollHeight; return rows().at(-1)?.querySelector('.name')?.textContent }).toBe('4999.bin')
    expect(rows().length).toBeLessThanOrEqual(400)
    rows().at(-1)!.querySelector('button')!.click()
    await expect.poll(() => saved.file.map(({ index, path }) => [index, path])).toEqual([[4_999, 'Pack.Name/4999.bin']])
  })

  it('says so instead of downloading something else when the selection names nothing real', async () => {
    // Widening to the whole torrent here would hand somebody a different release than they asked for
    const screen = await mount('&files=9')
    await expect.element(screen.getByText(/None of the requested files/)).toBeInTheDocument()
    await expect.element(screen.getByRole('button', { name: 'No matching files' })).toBeDisabled()
  })

  /**
   * `files` is embedder-written text in a URL, and its width is not this app's to assume.
   *
   * Both of these used to take the renderer out before anything rendered: the range was expanded
   * into an array one entry per index (a multi-GB allocation at this width), and the first index of
   * a multi-part list was found with `Math.min(...indices)`, which passes one argument per element
   * and throws RangeError above roughly 100k of them. The second threw inside a `useMemo` during
   * render, so the page did not stall, it never mounted at all.
   *
   * Asserted at the route rather than on the parser, because "the parser returns quickly" is not the
   * claim that matters; "there is a page" is.
   */
  it('survives a range far wider than any real torrent', async () => {
    const screen = await mount('&files=0-2000000000')
    // clamped to what the torrent actually has, not to what the URL asked for
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()
  })

  it('survives a huge multi-part list, which used to blow the call stack during render', async () => {
    const screen = await mount('&files=900-2000000000,1')
    await expect.element(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
    // only file 1 exists out of that selection, so it is delivered as a file rather than a zip
    await expect.element(screen.getByText('E02.mkv')).toBeInTheDocument()
  })

  it('does not let a wide selection reach the player either', async () => {
    // the selection is parsed on BOTH pages: the memo runs above the branch that picks one
    const screen = await mountPlayer('&files=0-2000000000')
    await expect.poll(() => screen.container.querySelector('video')).not.toBeNull()
  })

  it('waits for metadata before offering anything', async () => {
    state.current = torrent({ snapshot: { ...torrent().snapshot!, files: null }, handle: null })
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: 'Loading torrent…' })).toBeDisabled()
  })

  it('says that the torrent was removed in the library, rather than loading for good', async () => {
    state.current = torrent({ snapshot: null, handle: null, removed: true })
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: 'Nothing to download' })).toBeDisabled()
    expect(screen.container.querySelector('.failure')?.textContent).toBe('Torrent removed')
  })

  it('reports an engine failure rather than counting peers that will never arrive', async () => {
    state.current = torrent({ engineError: 'The download engine stopped. Reload the page to try again.' })
    const screen = await mount()
    await expect.element(screen.getByText(/The download engine stopped/)).toBeInTheDocument()
    expect(screen.container.querySelector('[data-testid="swarm"]')).toBeNull()
  })

  // a link nobody serves used to sit on "Loading torrent…" for good, with nothing saying why
  it('says no peers were found once the first search is over, and takes it back when one connects', async () => {
    const searching = (since: number) => torrent({ snapshot: { ...torrent().snapshot!, files: null, noPeersSince: Date.now() - since }, handle: null })
    state.current = searching(89_000)
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: 'Loading torrent…' })).toBeDisabled()
    expect(screen.container.querySelector('[role="status"]')).toBeNull()

    state.current = searching(91_000)
    await screen.rerender(await downloadPage())
    await expect.element(screen.getByRole('status')).toHaveTextContent('No peers found. Still searching.')
    // not drawn as a failure: nothing has failed, and the search goes on
    expect(screen.getByRole('status').element().className).toBe('note')

    state.current = torrent({ snapshot: { ...torrent().snapshot!, files: null }, handle: null })
    await screen.rerender(await downloadPage())
    expect(screen.container.querySelector('[role="status"]')).toBeNull()
  })

  it('leaves that line out under an engine failure, which stops the search', async () => {
    state.current = torrent({
      engineError: 'The download engine stopped. Reload the page to try again.',
      snapshot: { ...torrent().snapshot!, noPeersSince: Date.now() - 91_000 },
    })
    const screen = await mount()
    await expect.element(screen.getByText(/The download engine stopped/)).toBeInTheDocument()
    expect(screen.container.querySelector('[role="status"]')).toBeNull()
  })

  it('warns on /download when peers lack pieces to finish once the grace window elapses, and clears when held', async () => {
    const pieceLength = 1 << 20
    const unavailableSnap = (since: number) => torrent({
      snapshot: { ...torrent().snapshot!, unavailableSince: Date.now() - since },
    })
    state.current = unavailableSnap(59_000)
    const screen = await mount('&files=0')
    expect(screen.container.querySelector('.warning[role="status"]')).toBeNull()

    state.current = unavailableSnap(61_000)
    await screen.rerender(await downloadPage('&files=0'))
    const warn = screen.container.querySelector('.warning[role="status"]')
    expect(warn?.textContent).toBe('Peers do not have all the pieces. This torrent cannot finish.')

    // Hide the warning once every piece covering the selected file is locally held.
    const numPieces = 4300
    const full = new Uint8Array(Math.ceil(numPieces / 8)).fill(0xff)
    state.current = torrent({
      snapshot: {
        ...torrent().snapshot!,
        bitfield: { pieces: full, numPieces, pieceLength, length: 4_500_002_048 },
        unavailableSince: Date.now() - 61_000,
      },
    })
    await screen.rerender(await downloadPage('&files=0'))
    expect(screen.container.querySelector('.warning[role="status"]')).toBeNull()
  })

  /**
   * Arriving must cost nothing, which is the whole reason the page has a button.
   *
   * It used to claim a viewer the moment the file list landed, so opening a link started pulling
   * the first file of the selection at full speed into a browser's storage before anybody had
   * agreed to download anything, and the only sign of it was a peer count.
   */
  it('asks the engine for nothing until Download is pressed', async () => {
    const screen = await mount('&files=2')
    await expect.element(screen.getByRole('button', { name: 'Download' })).toBeEnabled()
    // a rendered file list proves the metadata arrived, so this is the held state and not a page still loading
    await expect.element(screen.getByText('E03.mkv')).toBeInTheDocument()
    expect(claimed).toEqual([])
    // a swarm readout under an unpressed button would be describing a transfer that must not exist
    expect(screen.container.querySelector('[data-testid="swarm"]')).toBeNull()

    await screen.getByRole('button', { name: 'Download' }).click()

    // the ENGINE index of the chosen file, not its position in the selection
    expect(claimed).toEqual([[2]])
  })

  it('claims the files of a zip, the first one first, which is where the archive starts writing', async () => {
    const screen = await mount('&files=1-2')
    await screen.getByRole('button', { name: /Download 2 files as .zip/ }).click()
    expect(claimed).toEqual([[1, 2]])
  })

  /**
   * Choosing what to take.
   *
   * The link decides what is on the table and the person decides what comes off it, which are two
   * different sets: `offered` and `entries` in the page. Nearly every check here is written against
   * the ENGINE's file indices rather than what is on screen, because that is the one mistake this
   * whole area makes silently, handing somebody an archive of the right names holding the wrong
   * episodes.
   */
  it('takes the files that are ticked and leaves out the ones that are not', async () => {
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()

    // addressed by NAME, so a row moving cannot make this tick something other than it meant to
    await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
    await screen.getByRole('checkbox', { name: 'notes.txt' }).click()

    // 1.4 GB + 1.6 GB: the size follows the ticks, not the link
    await expect.element(screen.getByText('3 GB · 2 files')).toBeInTheDocument()
    await screen.getByRole('button', { name: /Download 2 files as \.zip/ }).click()

    expect(saved.zip[0]!.entries.map((e) => e.index)).toEqual([0, 2])
  })

  /**
   * The regression this page has already had once, now reachable from a checkbox.
   *
   * `1-3` is E02, E03 and notes.txt, so unticking E03 leaves engine indices 1 and 3 while its
   * POSITION in the list on screen is 1. Anything that ticks by position exports E02 and E03.
   */
  it('ticks in engine indices, not in positions in the list on screen', async () => {
    const screen = await mount('&files=1-3')
    await screen.getByRole('checkbox', { name: 'E03.mkv' }).click()
    await screen.getByRole('button', { name: /Download 2 files as \.zip/ }).click()

    expect(saved.zip[0]!.entries.map((e) => e.index)).toEqual([1, 3])
  })

  it('hands over one ticked file directly rather than as a zip of one', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'Select none' }).click()
    await screen.getByRole('checkbox', { name: 'E03.mkv' }).click()

    await screen.getByRole('button', { name: 'Download', exact: true }).click()

    expect(saved.zip).toEqual([])
    expect(saved.file.map((f) => f.index)).toEqual([2])
  })

  /**
   * An empty selection is refused rather than treated as "everything".
   *
   * libtorrent accepts a torrent with every file skipped perfectly happily and then sits at 0 per
   * cent looking like a stalled download, so the page never sends one. The row buttons stay live
   * through it, because a row is its own action and Select none must not leave a page with nothing
   * on it that does anything.
   */
  it('refuses an empty selection, and still lets a single row be taken', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'Select none' }).click()

    await expect.element(screen.getByRole('button', { name: 'Select at least one file' })).toBeDisabled()
    await expect.element(screen.getByText('Nothing selected')).toBeInTheDocument()

    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()
    expect(saved.file.map((f) => f.index)).toEqual([0])
    expect(planned.map((plan) => plan.wanted), 'an empty plan stops the torrent dead').toEqual([[0]])
  })

  /**
   * The whole point of taking one file first: the rest are still there afterwards.
   *
   * The export resolves immediately in this file, so everything after the first click is the state
   * a finished download leaves behind. It used to be a state the page could not leave: the claim it
   * made was never handed back, so the engine kept that one file at normal priority and every other
   * at skip for as long as the tab was open.
   */
  it('lets the rest of the pack be taken after one file has been', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()

    await expect.element(screen.getByRole('button', { name: 'Download E03.mkv', exact: true })).toBeEnabled()
    await screen.getByRole('button', { name: 'Download E03.mkv', exact: true }).click()

    expect(saved.file.map((f) => f.index)).toEqual([0, 2])
    // and the engine was pointed at each in turn, rather than left anchored on the first
    expect(claimed).toEqual([[0], [2]])
  })

  it('says which files have already landed, so somebody coming back knows what is left', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()

    await expect
      .poll(() => [...screen.container.querySelectorAll('.files .file')]
        .filter((row) => row.querySelector('.mark.saved'))
        .map((row) => row.querySelector('.name')!.textContent))
      .toEqual(['E01.mkv'])
  })

  /**
   * What the SWARM is asked for, which is the half of a selection that is not on screen.
   *
   * The plan is what the engine writes over the whole torrent whenever nothing is claiming bytes,
   * so it is what "only these files" means once the reading stops. It is sent before the claim, and
   * again when the job ends, because the ticks can move while one runs.
   */
  it('tells the engine which files to want, in engine indices', async () => {
    const screen = await mount()
    await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
    await screen.getByRole('button', { name: /Download 3 files as \.zip/ }).click()

    expect(planned[0]).toEqual({ wanted: [0, 2, 3], firstLast: false })
  })

  it('plans its own torrent when the link spells the hash in base32 and the library in hex', async () => {
    listed.current = [{ infoHash: 'a'.repeat(40), magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`, ephemeral: true, firstLast: false }]
    const screen = await mount('', btoa(`magnet:?xt=urn:btih:${'VK'.repeat(16)}&dn=Pack.Name`))
    await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
    await screen.getByRole('button', { name: /Download 3 files as \.zip/ }).click()

    expect(planned[0]).toEqual({ wanted: [0, 2, 3], firstLast: false })
  })

  it('says "all of it" by leaving the list out, rather than by naming every index', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: /Download 4 files/ }).click()

    // absent is what survives a torrent gaining a file it did not have when this was decided
    expect(planned[0]).toEqual({ wanted: undefined, firstLast: false })
  })

  /**
   * The plan that MATTERS is the one sent when the job ends, and it follows the ticks as they move.
   *
   * A download is the only time the ticks and the engine can drift: the plan sent at the start names
   * what that job needs, and somebody carries on choosing while it runs. What the torrent is left
   * wanting has to be what is ticked when the reading stops, not what was ticked when it started,
   * and reading only `planned[0]` would never have noticed the difference.
   */
  it('plans what is ticked when a job ENDS, not what was ticked when it began', async () => {
    saved.holds = true
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()

    await expect.poll(() => planned.length).toBe(1)
    // everything is still ticked, and this row is one of them, so the plan says "all of it"
    expect(planned[0]).toEqual({ wanted: undefined, firstLast: false })

    await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
    await screen.getByRole('checkbox', { name: 'notes.txt' }).click()

    saved.settle!.resolve()
    await expect.poll(() => planned.length).toBe(2)
    expect(planned[1], 'the torrent was left wanting the selection the job started with')
      .toEqual({ wanted: [0, 2], firstLast: false })
  })

  /**
   * An embed on somebody else's site must not narrow a torrent the person keeps.
   *
   * A plan rewrites that torrent's file selection and clears its first-and-last flag, nothing in
   * the app shows either, and nothing offers a way to put them back. The positive control is in the
   * same test on purpose: this has to be a page that plans nothing, not a page that does nothing.
   */
  it('never plans a torrent the person has in their own library', async () => {
    listed.current = [{ infoHash: 'abc', magnet: 'magnet:?xt=urn:btih:abc', ephemeral: false, firstLast: true }]
    const screen = await mount()
    await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
    await screen.getByRole('button', { name: /Download 3 files as \.zip/ }).click()

    expect(planned, 'an embed narrowed a torrent that is not its own').toEqual([])
    expect(saved.zip, 'the export must still happen').toHaveLength(1)
  })

  /**
   * The claim is given back when the job ends, which is what stops the fetching.
   *
   * Without it a cancelled download carries on into browser storage until the tab is closed: the
   * button says stopped and the engine, which was never told, does not.
   */
  it('hands the claim back when a download ends', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()

    await expect.poll(() => released.count).toBe(1)
  })

  /**
   * Pad files are not the person's data and belong in nothing they see.
   *
   * They are zeroes a v2 or hybrid torrent inserts to push the next file onto a piece boundary. The
   * page reads the ENGINE's list, which has to keep them so that `files[i]` is still file i, so
   * every list drawn from it has to drop them by hand. Ticking one, or zipping one, would put a
   * folder of zeroes in somebody's archive under a name they have never seen.
   */
  it('never offers a pad file, and still names the real ones by their engine index', async () => {
    const base = torrent()
    state.current = torrent({
      snapshot: {
        ...base.snapshot!,
        files: {
          ...base.snapshot!.files!,
          files: [
            { path: 'Pack.Name/E01.mkv', size: 1_400_000_000, offset: 0, pad: false },
            { path: 'Pack.Name/.pad/262144', size: 262_144, offset: 1_400_000_000, pad: true },
            { path: 'Pack.Name/E02.mkv', size: 1_500_000_000, offset: 1_400_262_144, pad: false },
          ],
        },
      },
    })

    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: /Download 2 files as \.zip/ })).toBeInTheDocument()
    expect([...screen.container.querySelectorAll('.files .file .name')].map((n) => n.textContent))
      .toEqual(['E01.mkv', 'E02.mkv'])

    await screen.getByRole('button', { name: /Download 2 files as \.zip/ }).click()
    // 2, not 1: the second real file is at engine index 2 with the pad sitting between them
    expect(saved.zip[0]!.entries.map((e) => e.index)).toEqual([0, 2])
  })

  /**
   * Nothing is claimed back for a page that no longer exists.
   *
   * An export is aborted on unmount and its promise settles a turn later, after the hook has already
   * handed every claim back. A hold registered at that point recreates a viewer nothing will ever
   * remove, and a torrent with a viewer is one the storage budget may not reclaim, so what leaks is
   * a torrent that can never be evicted rather than a stray message.
   */
  it('registers no claim once the page has gone away', async () => {
    saved.holds = true
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E01.mkv', exact: true }).click()
    await expect.poll(() => saved.file.length, { timeout: 5_000 }).toBe(1)

    screen.unmount()
    saved.settle!.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
    // a turn for the rejection to reach the .finally, which is where the claim would be made
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(released.count, 'a claim was handed back for a page that is gone').toBe(0)
  })

  /** The page's torrent as the engine that runs now names it, or null while the next one has yet to list it. */
  const inEngine = (handle: number | null) => torrent({
    handle,
    ...(handle === null ? { snapshot: null } : { snapshot: { ...torrent().snapshot!, handle } }),
    claim: (toRead) => { if (handle !== null) claimed.push([handle, ...toRead]) },
    release: () => { if (handle !== null) released.in.push(handle) },
  })

  /**
   * A save goes on when another engine takes over, and that engine knows nothing of it: with no claim it holds the
   * torrent still, and what the page sends at the end under the old number would reach another torrent.
   */
  it('claims a running save\'s files again in the next engine, and ends it there', async () => {
    saved.holds = true
    state.current = inEngine(7)
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E02.mkv', exact: true }).click()
    await expect.poll(() => claimed).toEqual([[7, 1]])

    for (const handle of [null, 3]) {
      state.current = inEngine(handle)
      await screen.rerender(await downloadPage())
    }
    await expect.poll(() => claimed).toEqual([[7, 1], [3, 1]])
    await expect.element(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(saved.file, 'the page started the save again').toHaveLength(1)

    saved.settle!.resolve()
    await expect.poll(() => released.in).toEqual([3])
    expect(plannedFor, 'one as the save starts, and one as it ends').toEqual([7, 3])
  })

  it('claims nothing in the next engine for a save that has ended', async () => {
    state.current = inEngine(7)
    const screen = await mount()
    await screen.getByRole('button', { name: 'Download E02.mkv', exact: true }).click()
    await expect.poll(() => released.in).toEqual([7])
    claimed.length = 0
    state.current = inEngine(3)
    await screen.rerender(await downloadPage())
    await expect.element(screen.getByRole('button', { name: 'Download E02.mkv', exact: true })).toBeEnabled()
    expect(claimed).toEqual([])
  })

  it('claims the row that was pressed, not the head of the page selection', async () => {
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: /Download 4 files/ })).toBeInTheDocument()
    await screen.getByRole('button', { name: 'Download E03.mkv', exact: true }).click()
    expect(claimed).toEqual([[2]])
  })

  it('resumes a user-paused torrent before starting a download when chosen bytes are missing', async () => {
    const base = torrent()
    state.current = torrent({
      snapshot: {
        ...base.snapshot!,
        userPaused: true,
        bitfield: null,
      },
    })
    const screen = await mount('&files=2')
    await screen.getByRole('button', { name: 'Download', exact: true }).click()

    expect(resumed).toEqual([7])
    expect(saved.file).toHaveLength(1)
  })

  it('leaves a user-paused torrent paused when every chosen file is already held on disk', async () => {
    const base = torrent()
    state.current = torrent({
      snapshot: {
        ...base.snapshot!,
        userPaused: true,
        bitfield: {
          pieces: new Uint8Array(Math.ceil(4300 / 8)).fill(0xff),
          pieceLength: 1 << 20,
          numPieces: 4300,
          length: 4_500_002_048,
        },
      },
    })
    const screen = await mount('&files=2')
    await screen.getByRole('button', { name: 'Download', exact: true }).click()

    expect(resumed).toEqual([])
    expect(saved.file).toHaveLength(1)
  })

  it('does not call resume when the torrent is not user-paused', async () => {
    const screen = await mount('&files=2')
    await screen.getByRole('button', { name: 'Download', exact: true }).click()

    expect(resumed).toEqual([])
    expect(saved.file).toHaveLength(1)
  })

  describe('overall downloaded progress', () => {
    const piecesHeld = (numPieces: number, ...ranges: [number, number][]) => {
      const pieces = new Uint8Array(Math.ceil(numPieces / 8))
      for (const [from, to] of ranges) {
        for (let p = from; p <= to; p++) pieces[p >> 3] = (pieces[p >> 3] ?? 0) | (0x80 >> (p & 7))
      }
      return { pieces, pieceLength: 1 << 20, numPieces, length: 4_500_002_048 }
    }

    it('shows overall downloaded progress across non-sequential pieces instead of staying stuck on sequential writes', async () => {
      saved.holds = true
      const screen = await mount('&files=2')
      await screen.getByRole('button', { name: 'Download', exact: true }).click()
      await expect.poll(() => saved.progress !== null).toBe(true)

      saved.progress!(0.04)
      state.current = torrent({
        snapshot: {
          ...torrent().snapshot!,
          bitfield: piecesHeld(4300, [3530, 4291]),
        },
      })
      await screen.rerender(await downloadPage('&files=2'))

      await expect.element(screen.container.querySelector<HTMLElement>('.progress .line')!).toHaveTextContent('53%862.5 MB of 1.6 GB')
      expect((screen.container.querySelector('.progress .fill') as HTMLElement).style.width).toBe('53%')
      saved.settle?.resolve()
    })

    it('keeps the peers and the speed in place while both change', async () => {
      saved.holds = true
      const screen = await mount('&files=2')
      await screen.getByRole('button', { name: 'Download', exact: true }).click()
      await expect.poll(() => screen.container.querySelectorAll('.swarm .item')).toHaveLength(2)
      // where the peers end and the speed begins
      const places = () => {
        const [peers, speed] = [...screen.container.querySelectorAll('.swarm .item')].map((item) => {
          const drawn = document.createRange()
          drawn.selectNodeContents(item)
          return drawn.getBoundingClientRect()
        })
        return [Math.round(peers!.right), Math.round(speed!.left)]
      }
      const before = places()
      for (const [numPeers, displayDownloadRate] of [[1, 0], [9, 900], [132, 65_500], [7, 13_100_000]] as const) {
        const { status, ...rest } = torrent().snapshot!
        state.current = torrent({ snapshot: { ...rest, status: { ...status!, numPeers }, displayDownloadRate } })
        await screen.rerender(await downloadPage('&files=2'))
        await expect.element(screen.getByTestId('swarm')).toHaveTextContent(new RegExp(`^${numPeers} peer`))
        expect(places(), `${numPeers} peers, ${displayDownloadRate} B/s`).toEqual(before)
      }
      saved.settle?.resolve()
    })

    it('counts only the active job\'s files when showing overall progress for a multi-file zip', async () => {
      saved.holds = true
      const screen = await mount()
      await screen.getByRole('checkbox', { name: 'E02.mkv' }).click()
      await screen.getByRole('button', { name: /Download 3 files as \.zip/ }).click()
      await expect.poll(() => saved.progress !== null).toBe(true)

      // E02.mkv (unselected, pieces 1336..2764) is held on disk and must not inflate [0, 2, 3]'s progress.
      state.current = torrent({
        snapshot: {
          ...torrent().snapshot!,
          bitfield: piecesHeld(4300, [1336, 2764], [3530, 4291]),
        },
      })
      await screen.rerender(await downloadPage())

      await expect.element(screen.container.querySelector<HTMLElement>('.progress .line')!).toHaveTextContent('26%798.5 MB of 3 GB')
      saved.settle?.resolve()
    })

    it('does not move progress backwards when windowed storage drops pieces already written', async () => {
      saved.holds = true
      const screen = await mount('&files=2')
      await screen.getByRole('button', { name: 'Download', exact: true }).click()
      await expect.poll(() => saved.progress !== null).toBe(true)

      saved.progress!(0.6)
      // Pieces covering [0, 0.6) of E03.mkv were evicted after streaming; only [3720, 4025] ahead remain in the window.
      state.current = torrent({
        snapshot: {
          ...torrent().snapshot!,
          bitfield: piecesHeld(4300, [3720, 4025]),
        },
      })
      await screen.rerender(await downloadPage('&files=2'))

      await expect.element(screen.container.querySelector<HTMLElement>('.progress .line')!).toHaveTextContent('80%1.28 GB of 1.6 GB')
      saved.settle?.resolve()
    })

    it('floors progress below 100% until every byte of the job is downloaded', async () => {
      saved.holds = true
      const screen = await mount('&files=2')
      await screen.getByRole('button', { name: 'Download', exact: true }).click()
      await expect.poll(() => saved.progress !== null).toBe(true)

      state.current = torrent({
        snapshot: {
          ...torrent().snapshot!,
          bitfield: piecesHeld(4300, [2765, 4290]),
        },
      })
      await screen.rerender(await downloadPage('&files=2'))
      await expect.element(screen.container.querySelector<HTMLElement>('.progress .line')!).toHaveTextContent('99%1.6 GB of 1.6 GB')

      state.current = torrent({
        snapshot: {
          ...torrent().snapshot!,
          bitfield: piecesHeld(4300, [2765, 4291]),
        },
      })
      await screen.rerender(await downloadPage('&files=2'))
      await expect.element(screen.container.querySelector<HTMLElement>('.progress .line')!).toHaveTextContent('100%1.6 GB of 1.6 GB')
      saved.settle?.resolve()
    })
  })
})

describe('the offer to switch the VPN off once the FKN quota is used up', () => {
  afterEach(() => {
    quota.current = null
    localStorage.removeItem('ripple:quota-offer')
  })

  it('hangs under the header\'s switch, pointing at it', async () => {
    state.current = torrent()
    quota.current = {
      premium: false, overQuota: true, throttled: true, usedBytes: 5e9, limitBytes: 5e9, remainingBytes: 0,
      bytesPerSecond: 1_048_576, bitsPerSecond: 8_388_608,
    }
    const screen = await mount()
    const offer = () => document.querySelector<HTMLElement>('.react-tooltip[role="status"]')
    await expect.poll(() => offer()?.classList.contains('react-tooltip__show')).toBe(true)
    expect(offer()!.textContent).toBe('Your daily FKN quota is used up.Turn off VPNNo thanks')
    const control = screen.getByRole('switch', { name: /^VPN/ }).element()
    const at = control.getBoundingClientRect()
    const toggle = control.querySelector('.track')!.getBoundingClientRect()
    const box = offer()!.getBoundingClientRect()
    const arrow = offer()!.querySelector('.react-tooltip-arrow')!.getBoundingClientRect()
    expect(box.top).toBeGreaterThanOrEqual(at.bottom)
    expect(arrow.left + arrow.width / 2).toBeGreaterThan(toggle.left)
    expect(arrow.left + arrow.width / 2).toBeLessThan(toggle.right)
  })
})

/**
 * The way OUT of the download page, for a link whose torrent turns out to be watchable.
 *
 * Somebody handed a download link may not know Ripple can play it in the same tab, and the page had
 * no way of telling them. Offered only once the ENGINE has said there is something to play, because
 * the link itself says nothing about the files: a link that claimed a video would be a link choosing
 * what the page offers.
 */
describe('offering to watch instead', () => {
  beforeEach(() => { state.current = torrent() })

  it('offers Watch when the requested files include a video', async () => {
    const screen = await mount()
    const watch = screen.container.querySelector('a.watch') as HTMLAnchorElement
    expect(watch, 'no Watch link was offered for a pack of mkv files').toBeTruthy()
    // the PATH is what says it plays; there is no mode parameter to look for any more
    expect(watch.getAttribute('href')!.startsWith('/watch#')).toBe(true)
  })

  /**
   * The LARGEST video, addressed by its ENGINE index rather than its position in the list on screen.
   *
   * `files=1-3` is what makes this a real check: it selects E02, E03 and notes.txt, so the biggest
   * video is E03, at engine index 2 but position 1. Code that passed the position would send
   * `fileIndex=1` and play the wrong episode, and every number would still look plausible. Without
   * the selection the two coincide and the test would pass either way.
   */
  it('opens the largest video, by the torrent index and not the position on screen', async () => {
    const screen = await mount('&files=1-3')
    const href = (screen.container.querySelector('a.watch') as HTMLAnchorElement).getAttribute('href')!
    expect(href).toContain('fileIndex=2')
    expect(href, 'the position was used instead of the engine index').not.toContain('fileIndex=1')
  })

  it('keeps the link\'s language on the way to the player, and refuses what the player would', async () => {
    const screen = await mount('&language=fr')
    expect((screen.container.querySelector('a.watch') as HTMLAnchorElement).getAttribute('href')).toContain('language=fr')
    await screen.unmount()
    const refused = await mount('&language=xx')
    expect((refused.container.querySelector('a.watch') as HTMLAnchorElement).getAttribute('href')).not.toContain('language')
  })

  /** A link naming the subtitles should not offer to play the video it did not ask for. */
  it('asks only about the files the link named', async () => {
    const screen = await mount('&files=3')
    expect(screen.container.querySelector('a.watch')).toBeNull()
  })

  it('names the file when there is more than one to choose between', async () => {
    const screen = await mount()
    expect(screen.container.querySelector('a.watch')!.textContent).toContain('E03.mkv')
    const one = await mount('&files=0')
    expect(one.container.querySelector('a.watch')!.textContent?.trim()).toBe('Watch')
  })

  /**
   * Nothing to offer before metadata, which is the case the file list used to paper over. The link
   * carries no description of the torrent any more, so the page has nothing to go on until the
   * engine answers, and says so rather than guessing.
   */
  it('offers nothing until the engine has said what is in there', async () => {
    state.current = torrent({ snapshot: { ...torrent().snapshot!, files: null } })
    const screen = await mount()
    expect(screen.container.querySelector('a.watch')).toBeNull()
    await expect.element(screen.getByText('Reading the torrent from the network')).toBeVisible()
  })
})


/** What the card shows in each state of the page, by name: its words, then the hints its buttons carry. */
const everyState = async () => {
  state.current = torrent()
  saved.holds = true
  const shown: Record<string, string[]> = {}
  let screen = await mount()
  const card = () => screen.container.querySelector('.card')!
  const read = (name: string) => {
    shown[name] = [...wordsIn(card()), ...[...card().querySelectorAll('[data-tooltip-content]')].map(hinted => hinted.getAttribute('data-tooltip-content')!)]
  }
  const press = async (selector: string, index = 0) => userEvent.click([...card().querySelectorAll(selector)][index] as HTMLElement)
  const job = async (selector: string, index: number, name: string) => {
    await press(selector, index)
    await expect.poll(() => saved.settle).not.toBeNull()
    read(name)
  }
  const settled = async (settle: (job: NonNullable<typeof saved.settle>) => void) => {
    settle(saved.settle!)
    saved.settle = null
    await expect.poll(() => card().querySelector('.progress')).toBeNull()
  }

  await expect.poll(() => card().querySelectorAll('.file').length).toBe(4)
  read('file list')
  await press('.file input', 1)
  read('three ticked')
  await press('.bulk button', 1)
  read('none ticked')
  await press('.file input', 2)
  read('one ticked')
  await job('.cta', 0, 'downloading')
  await settled(({ resolve }) => resolve())
  read('one saved')
  await press('.bulk button', 0)
  await job('.cta', 0, 'downloading all')
  await settled(({ resolve }) => resolve())
  read('all saved')
  await job('.file button', 0, 'downloading a row')
  await settled(({ reject }) => reject(new Error('gone')))
  read('stopped')
  await job('.file button', 0, 'downloading a row again')
  await settled(({ reject }) => reject('gone'))
  read('stopped for no reason')
  await press('.file button', 0)
  await expect.poll(() => saved.settle).not.toBeNull()
  // in the save's own words, once another engine takes over (tests/torrent/save-engine-change.test.ts)
  const words = intl.formatMessage({ id: 'The download stopped. Start it again.', defaultMessage: 'The download stopped. Start it again.' })
  await settled(({ reject }) => reject(new DownloadUnavailableError(words)))
  read('engine replaced')

  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  const note = () => card().querySelector('[data-testid="share-note"]')?.textContent
  for (const [name, answer] of [['magnet copied', 'resolve'], ['magnet refused', 'reject']] as const) {
    if (answer === 'reject') copy.mockRejectedValue(new Error('refused'))
    const before = note()
    await press('.share button', 0)
    await expect.poll(note).not.toBe(before)
    read(name)
  }
  copy.mockRestore()
  for (const result of ['saved', 'no-metadata', 'failed'] as const) {
    exported.result = result
    const before = note()
    await press('.share button', 1)
    await expect.poll(() => exported.settle).not.toBeNull()
    if (result === 'saved') read('the .torrent building')
    exported.settle!()
    exported.settle = null
    await expect.poll(note).not.toBe(before)
    read(`the .torrent ${result}`)
  }
  await screen.unmount()

  for (const [name, over, search, magnet] of [
    ['out of room', { storageFull: true }, '', MAGNET],
    ['before its file list', { snapshot: { ...torrent().snapshot!, files: null } }, '', MAGNET],
    ['no matching files', {}, '&files=9', MAGNET],
    ['no magnet', { snapshot: null, handle: null, unreadable: true }, '', ''],
    ['a magnet the engine cannot add', { snapshot: null, handle: null, unreadable: true }, '', MAGNET],
  ] as const) {
    state.current = torrent(over)
    screen = await mount(search, magnet)
    read(name)
    await screen.unmount()
  }
  return shown
}

const SHARE = ['Copy magnet', 'Save .torrent']
const BULK = ['Select all', 'Select none']
const HINTS = ['Copy this torrent\'s magnet link', 'Save the .torrent file for this torrent']
const SWARM = ['Cancel', '82 peers', '8.7 MB/s']
/** The four rows, each with its name, its size, the mark `marks` gives it, its button and the name the button announces. */
const rows = (...marks: (string | undefined)[]) => [['E01.mkv', '1.4 GB'], ['E02.mkv', '1.5 GB'], ['E03.mkv', '1.6 GB'], ['notes.txt', '2 kB']]
  .flatMap(([name, size], i) => [name!, size!, ...marks[i] ? [marks[i]] : [], 'Download', `Download ${name}`])
const ALL_SAVED = rows('Saved', 'Saved', 'Saved', 'Saved')
const READY = ['Pack.Name', '4.5 GB · 4 files', 'Download 4 files as .zip', 'Watch E03.mkv', ...SHARE]
const after = (...notes: string[]) => [...READY, ...notes, '4 files', ...BULK, ...ALL_SAVED, ...HINTS]
const ENGLISH = {
  'file list': [...READY, '4 files', ...BULK, ...rows(), ...HINTS],
  'three ticked': ['Pack.Name', '3 GB · 3 files', 'Download 3 files as .zip', 'Watch E03.mkv', ...SHARE, '3 of 4 files', ...BULK, ...rows(), ...HINTS],
  'none ticked': ['Pack.Name', 'Nothing selected', 'Select at least one file', 'Watch E03.mkv', ...SHARE, '0 of 4 files', ...BULK, ...rows(), ...HINTS],
  'one ticked': ['Pack.Name', '1.6 GB', 'Download', 'Watch E03.mkv', ...SHARE, '1 of 4 files', ...BULK, ...rows(), ...HINTS],
  downloading: [
    'Pack.Name', '1.6 GB', 'Downloading', ...SHARE, '0%', '0 bytes of 1.6 GB', ...SWARM, '1 of 4 files', ...BULK,
    ...rows(undefined, undefined, 'Downloading'), ...HINTS,
  ],
  'one saved': ['Pack.Name', '1.6 GB', 'Download', 'Watch E03.mkv', ...SHARE, 'Saved E03.mkv', '1 of 4 files', ...BULK, ...rows(undefined, undefined, 'Saved'), ...HINTS],
  'downloading all': [
    'Pack.Name', '4.5 GB · 4 files', 'Downloading', ...SHARE, '0%', '0 bytes of 4.5 GB', ...SWARM, '4 files', ...BULK,
    ...rows('Downloading', 'Downloading', 'Downloading', 'Downloading'), ...HINTS,
  ],
  'all saved': after('Saved 4 files'),
  'downloading a row': [
    'Pack.Name', '4.5 GB · 4 files', 'Downloading E01.mkv', ...SHARE, '0%', '0 bytes of 1.4 GB', ...SWARM, '4 files', ...BULK,
    ...rows('Downloading', 'Saved', 'Saved', 'Saved'), ...HINTS,
  ],
  stopped: after('The download stopped: gone'),
  'downloading a row again': [
    'Pack.Name', '4.5 GB · 4 files', 'Downloading E01.mkv', ...SHARE, '0%', '0 bytes of 1.4 GB', ...SWARM, '4 files', ...BULK,
    ...rows('Downloading', 'Saved', 'Saved', 'Saved'), ...HINTS,
  ],
  'stopped for no reason': after('The download stopped: unknown error'),
  'engine replaced': after('The download stopped. Start it again.'),
  'magnet copied': after('Magnet copied', 'The download stopped. Start it again.'),
  'magnet refused': after('Could not copy the magnet', 'The download stopped. Start it again.'),
  'the .torrent building': [
    ...READY.slice(0, -1), 'Building…', 'Could not copy the magnet', 'The download stopped. Start it again.', '4 files', ...BULK, ...ALL_SAVED, ...HINTS,
  ],
  'the .torrent saved': after('Saved the .torrent', 'The download stopped. Start it again.'),
  'the .torrent no-metadata': after('The metadata has not arrived yet', 'The download stopped. Start it again.'),
  'the .torrent failed': after('The .torrent could not be built', 'The download stopped. Start it again.'),
  'out of room': [...READY, 'Out of storage space. Remove a download in Ripple to free room.', '4 files', ...BULK, ...rows(), ...HINTS],
  'before its file list': ['Pack.Name', 'Reading the torrent from the network', 'Loading torrent…', ...SHARE, ...HINTS],
  'no matching files': ['Pack.Name', 'None of the requested files are in this torrent', 'No matching files', ...SHARE, ...HINTS],
  'no magnet': ['this torrent', 'Nothing to download', 'That is not a valid magnet link'],
  'a magnet the engine cannot add': ['Pack.Name', 'Nothing to download', 'That is not a valid magnet link'],
}

/** Each English text of the walk above in German, but for the names, which stay as they are. A space read is any space. */
const GERMAN: Record<string, string> = {
  'Copy magnet': 'Magnet-Link kopieren', 'Save .torrent': '.torrent speichern', 'Select all': 'Alle wählen', 'Select none': 'Keine wählen',
  'Copy this torrent\'s magnet link': 'Magnet-Link dieses Torrents kopieren', 'Save the .torrent file for this torrent': '.torrent-Datei für diesen Torrent speichern',
  Cancel: 'Abbrechen', '82 peers': '82 Peers', '8.7 MB/s': '8,7 MB/s', '1.4 GB': '1,4 GB', '1.5 GB': '1,5 GB', '1.6 GB': '1,6 GB',
  Download: 'Herunterladen', 'Download E01.mkv': 'E01.mkv herunterladen', 'Download E02.mkv': 'E02.mkv herunterladen',
  'Download E03.mkv': 'E03.mkv herunterladen', 'Download notes.txt': 'notes.txt herunterladen', Saved: 'Gespeichert', Downloading: 'Lädt herunter',
  '4.5 GB · 4 files': '4,5 GB · 4 Dateien', 'Download 4 files as .zip': '4 Dateien als .zip herunterladen', 'Watch E03.mkv': 'E03.mkv ansehen',
  '4 files': '4 Dateien', '3 GB · 3 files': '3 GB · 3 Dateien', 'Download 3 files as .zip': '3 Dateien als .zip herunterladen',
  '3 of 4 files': '3 von 4 Dateien', 'Nothing selected': 'Nichts ausgewählt', 'Select at least one file': 'Wähle mindestens eine Datei',
  '0 of 4 files': '0 von 4 Dateien', '1 of 4 files': '1 von 4 Dateien', '0%': '0 %', '0 bytes of 1.6 GB': '0 Byte von 1,6 GB',
  '0 bytes of 4.5 GB': '0 Byte von 4,5 GB', '0 bytes of 1.4 GB': '0 Byte von 1,4 GB', 'Saved E03.mkv': 'E03.mkv gespeichert',
  'Saved 4 files': '4 Dateien gespeichert', 'Downloading E01.mkv': 'E01.mkv wird heruntergeladen',
  'The download stopped: gone': 'Der Download wurde gestoppt: gone', 'The download stopped: unknown error': 'Der Download wurde gestoppt: unbekannter Fehler',
  'The download stopped. Start it again.': 'Der Download wurde gestoppt. Starte ihn erneut.', 'Magnet copied': 'Magnet-Link kopiert',
  'Could not copy the magnet': 'Magnet-Link konnte nicht kopiert werden', 'Building…': 'Wird erstellt…', 'Saved the .torrent': '.torrent-Datei gespeichert',
  'The metadata has not arrived yet': 'Die Metadaten sind noch nicht da', 'The .torrent could not be built': 'Die .torrent-Datei konnte nicht erstellt werden',
  'Out of storage space. Remove a download in Ripple to free room.': 'Kein Speicherplatz mehr. Entferne einen Download in Ripple, um Platz zu schaffen.',
  'Reading the torrent from the network': 'Torrent wird aus dem Netzwerk gelesen', 'Loading torrent…': 'Torrent wird geladen…',
  'None of the requested files are in this torrent': 'Keine der angeforderten Dateien ist in diesem Torrent', 'No matching files': 'Keine passenden Dateien',
  'this torrent': 'dieser Torrent', 'Nothing to download': 'Nichts zum Herunterladen',
  'That is not a valid magnet link': 'Das ist kein gültiger Magnet-Link',
}

describe('the download page\'s words', () => {
  afterEach(() => {
    saved.holds = false
    saved.progress = null
    saved.settle = null
    return showEnglish()
  })

  it('in English, as they read before the page was translated', async () => {
    expect(await everyState()).toEqual(ENGLISH)
  })

  it('in German, each value where German puts it', async () => {
    await showIn('de', de, 'de-DE')
    const german = Object.fromEntries(Object.entries(ENGLISH).map(([state, words]) => [state, words.map(word => GERMAN[word] ?? word)]))
    expect(await everyState()).toEqual(german)
  })
})
