import type { Torrent } from '../../src/torrent/types'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'
import { TORRENT_FLAG } from 'libtorrent-wasm'

import { IntlRoot } from '../../src/i18n'

/**
 * The shape of a library row, measured rather than described.
 *
 * Every claim here is about geometry or about what is on screen at a given state, and both are the
 * kind of thing that looks right in one row and wrong in a list. The picture in particular is a
 * replaced element in a baseline-aligned context, which is a layout that fails quietly: it renders,
 * it just hangs the row off the bottom of the image.
 */
const thumbnail = { current: null as string | null }
// the row's renders, counted from inside it: a Profiler around a memoized row reports the renders it skipped
const renders = { row: 0 }
vi.mock('../../src/torrent/use-thumbnails', () => ({
  useThumbnail: () => { renders.row++; return thumbnail.current },
  useThumbnailGeneration: () => {},
}))

const torrent = (over: Partial<Torrent> = {}): Torrent => ({
  id: '7',
  magnet: 'magnet:?xt=urn:btih:abc&dn=Pack',
  infoHash: 'abc',
  name: 'Some.Release.Name.S01.1080p',
  size: 4_500_000_000,
  downloaded: 2_250_000_000,
  progress: 0.5,
  state: 'downloading',
  down: 8_700_000,
  up: 120_000,
  peers: 82,
  seeds: 12,
  eta: '4m',
  etaSeconds: 240,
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
    remaining: 2_250_000_000,
  },
  files: [
    { name: 'Pack/E01.mkv', size: 1_400_000_000, index: 0 },
    { name: 'Pack/E02.mkv', size: 1_500_000_000, index: 1 },
    { name: 'Pack/E03.mkv', size: 1_600_000_000, index: 2 },
  ],
  ...over,
})

const sized = () => {
  const container = document.createElement('div')
  container.style.cssText = 'width: 1200px; height: 400px;'
  document.body.append(container)
  return { container }
}

const handlers = () => ({
  onToggle: vi.fn(), onSave: vi.fn(), onSaveZip: vi.fn(),
  onStart: vi.fn(), onOptions: vi.fn(), selected: false, onSelect: vi.fn(), checked: false, onPick: vi.fn(), savedToUserStorage: false,
})

/**
 * The page's own style element has to be mounted around the row.
 *
 * Every rule for `.torrent` is nested inside it and scoped to it, so a row rendered bare has NO css:
 * it renders correctly and reports every box at the origin with zero size, which makes a geometry
 * assertion pass or fail on nothing at all.
 */
const inPage = async (t: Torrent, extra: Partial<Torrent> = {}, over: Partial<ReturnType<typeof handlers>> & { transport?: 'relay' | 'direct', parentGroupId?: string, saving?: number } = {}) => {
  const { TorrentRow } = await import('../../src/router/torrent-cards')
  const { style } = await import('../../src/router/home-style')
  const props = { ...handlers(), ...over }
  const screen = await render(
    <IntlRoot><MemoryRouter>
      <div css={style}><main><TorrentRow t={{ ...t, ...extra }} {...props} /></main></div>
    </MemoryRouter></IntlRoot>,
    sized(),
  )
  return { screen, props }
}

const mount = async (t: Torrent) => (await inPage(t)).screen

const box = (el: Element | null) => el?.getBoundingClientRect() ?? null

const DESKTOP = { width: 1280, height: 720 }

describe('a library row', () => {
  // the viewport is shared by every test in the file, so a phone-sized one has to be handed back
  afterEach(async () => { await page.viewport(DESKTOP.width, DESKTOP.height) })

  it('holds the picture column even with no picture, so a mixed list stays aligned', async () => {
    thumbnail.current = null
    const screen = await mount(torrent())
    const placeholder = screen.container.querySelector('.poster.placeholder')
    expect(placeholder, 'the box is kept and filled with an icon').not.toBeNull()
    expect(screen.container.querySelector('img.poster')).toBeNull()
    expect(box(placeholder)!.width).toBeGreaterThan(80)
    // a pack of three is the one case that keeps the folder
    expect(placeholder!.querySelector('.lucide-folder')).not.toBeNull()
    expect(placeholder!.querySelector('.ext')).toBeNull()
  })

  /**
   * As it was on screen: a row synced from another device, holding one .mkv and with no picture
   * yet, drew the folder every placeholder drew.
   */
  describe('with no picture, says what the torrent is', () => {
    const RELEASE = 'Some.Show.S09E09.1080p.WEB.h264-GROUP[example.org].mkv'
    const ghost = (over: Partial<Torrent> = {}) => torrent({
      state: 'missing', name: RELEASE, progress: 0, downloaded: 0,
      files: [{ name: RELEASE, size: 1_000_000_000, index: 0 }], ...over,
    })

    it('a single .mkv is a video file with MKV under its icon', async () => {
      thumbnail.current = null
      const screen = await mount(ghost())
      const placeholder = screen.container.querySelector('.poster.placeholder')!
      expect(placeholder.querySelector('.lucide-folder')).toBeNull()
      const icon = placeholder.querySelector('.lucide-file-play')
      const ext = placeholder.querySelector('.ext')
      expect(icon).not.toBeNull()
      expect(ext?.textContent).toBe('MKV')
      // under the icon, and inside the box
      expect(box(ext)!.top).toBeGreaterThanOrEqual(box(icon)!.bottom)
      expect(box(ext)!.bottom).toBeLessThanOrEqual(box(placeholder)!.bottom)
      expect(box(ext)!.left).toBeGreaterThanOrEqual(box(placeholder)!.left)
      expect(box(ext)!.right).toBeLessThanOrEqual(box(placeholder)!.right)
    })

    it('reads the name when the entry carries no file list', async () => {
      thumbnail.current = null
      const screen = await mount(ghost({ files: undefined }))
      expect(screen.container.querySelector('.poster.placeholder .lucide-file-play')).not.toBeNull()
      expect(screen.container.querySelector('.poster.placeholder .ext')?.textContent).toBe('MKV')
    })

    it('a single file of another kind is a file with its extension', async () => {
      thumbnail.current = null
      const screen = await mount(ghost({ name: 'ubuntu.iso', files: [{ name: 'ubuntu.iso', size: 6_000_000_000, index: 0 }] }))
      expect(screen.container.querySelector('.poster.placeholder .lucide-file')).not.toBeNull()
      expect(screen.container.querySelector('.poster.placeholder .ext')?.textContent).toBe('ISO')
    })
  })

  /**
   * The row aligns on the text BASELINE, and a replaced element's baseline is its bottom edge, so an
   * unaligned picture would sit with its underside on the title's baseline and push the card open.
   * Measured against the title rather than asserted as a style, because align-self is only one of
   * several ways to get this wrong.
   */
  it('puts the picture beside the title rather than hanging the row off its underside', async () => {
    thumbnail.current = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
    const screen = await mount(torrent())
    await expect.poll(() => screen.container.querySelector('img.poster')).not.toBeNull()

    const poster = box(screen.container.querySelector('img.poster'))!
    const title = box(screen.container.querySelector('.title strong'))!
    const card = box(screen.container.querySelector('.torrent'))!

    // to the LEFT of everything, not inline with the name
    expect(poster.right).toBeLessThanOrEqual(title.left)
    // and inside the card, which is what an unaligned replaced element breaks
    expect(poster.top).toBeGreaterThanOrEqual(card.top)
    expect(poster.bottom).toBeLessThanOrEqual(card.bottom + 1)
  })

  it.each([1280, 360])('keeps a row the same height when its preview is upright at %i px', async (width) => {
    await page.viewport(width, 720)
    const picture = (w: number, h: number) => {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      return canvas.toDataURL()
    }
    thumbnail.current = picture(355, 200)
    const screen = await mount(torrent({ name: 'Clip.ts', progress: 1, state: 'seeding', down: 0, up: 0 }))
    screen.container.style.width = '100%'
    const poster = screen.container.querySelector<HTMLImageElement>('img.poster')
    const row = screen.container.querySelector('.torrent')
    if (!poster || !row) throw new Error('no row with a preview')
    await expect.poll(() => poster.naturalWidth).toBe(355)
    const before = row.getBoundingClientRect()
    expect(before.width).toBeLessThanOrEqual(width)
    const size = poster.getBoundingClientRect()
    expect(size.height).toBeGreaterThanOrEqual(64)
    poster.src = picture(112, 200)
    await expect.poll(() => poster.naturalWidth).toBe(112)
    expect(row.getBoundingClientRect().height).toBeCloseTo(before.height, 1)
    expect(poster.getBoundingClientRect().height).toBeCloseTo(size.height, 1)
  })

  it('shows the bar while there is progress to watch', async () => {
    thumbnail.current = null
    const screen = await mount(torrent({ progress: 0.5 }))
    const bar = screen.container.querySelector('.bar .fill') as HTMLElement
    expect(bar).not.toBeNull()
    expect(bar.style.width).toBe('50%')
  })

  /** At 100% it is a solid bar restating the percentage already printed beside the name. */
  it('drops the bar once there is nothing left to watch', async () => {
    thumbnail.current = null
    const screen = await mount(torrent({ progress: 1, state: 'seeding' }))
    expect(screen.container.querySelector('.bar')).toBeNull()
    await expect.element(screen.getByText('100%')).toBeInTheDocument()
  })

  /** The width moves on every engine tick, so an animated width never settles while a download runs. */
  it('moves the bar in a step rather than animating it', async () => {
    thumbnail.current = null
    const { TorrentRow } = await import('../../src/router/torrent-cards')
    const { style } = await import('../../src/router/home-style')
    const props = handlers()
    const row = (t: Torrent) => (
      <IntlRoot><MemoryRouter><div css={style}><main><TorrentRow t={t} {...props} /></main></div></MemoryRouter></IntlRoot>
    )
    const screen = await render(row(torrent({ progress: 0.2 })), sized())
    const fill = screen.container.querySelector('.bar .fill') as HTMLElement
    // a transition starts only from a style the browser has already computed
    expect(getComputedStyle(fill).width).not.toBe('')

    await screen.rerender(row(torrent({ progress: 0.6 })))
    expect(fill.style.width).toBe('60%')
    expect(fill.getAnimations()).toEqual([])
  })

  /** Every engine tick hands every row new objects, which mostly carry the values the row already shows. */
  describe('on an engine tick', () => {
    const RATES = { down: [0, 8_700_000], up: [0, 120_000] }
    const ticking = async () => {
      thumbnail.current = null
      const { TorrentRow } = await import('../../src/router/torrent-cards')
      const { style } = await import('../../src/router/home-style')
      const props = handlers()
      const row = (t: Torrent, over: Partial<ReturnType<typeof handlers> & { rates: typeof RATES }> = {}) => (
        <IntlRoot><MemoryRouter>
          <div css={style}><main><TorrentRow t={t} {...props} rates={structuredClone(RATES)} {...over} /></main></div>
        </MemoryRouter></IntlRoot>
      )
      const screen = await render(row(torrent()), sized())
      renders.row = 0
      return { screen, row }
    }

    it('skips the render of a row whose values did not move', async () => {
      const { screen, row } = await ticking()
      await screen.rerender(row(structuredClone(torrent())))
      expect(renders.row).toBe(0)
    })

    it('renders a row whose values moved', async () => {
      const { screen, row } = await ticking()
      await screen.rerender(row(torrent({ peers: 83 })))
      expect(renders.row).toBe(1)
      await expect.element(screen.getByText('83 peers')).toBeInTheDocument()
      // the speed graph's window moved on by one sample
      await screen.rerender(row(torrent({ peers: 83 }), { rates: { ...RATES, down: [8_700_000, 8_700_000] } }))
      expect(renders.row).toBe(2)
    })

    /** So a handler made inline in the page renders every row on every tick. */
    it('renders a row again when it is handed a new handler', async () => {
      const { screen, row } = await ticking()
      await screen.rerender(row(structuredClone(torrent()), { onToggle: vi.fn() }))
      expect(renders.row).toBe(1)
    })
  })

  /** A check runs 0 to 1 over an already complete torrent, so this is the one full-progress case. */
  it('keeps the bar while a recheck runs, even at full progress', async () => {
    thumbnail.current = null
    const screen = await mount(torrent({ progress: 1, state: 'checking' }))
    expect(screen.container.querySelector('.bar')).not.toBeNull()
  })

  /**
   * Both routes to the options, which have to be two ways into one thing rather than two features.
   * The row is the only place either is offered, so a row that forgets to wire one of them takes
   * every per-torrent setting with it silently.
   */
  it('offers its options by right-click and by button, naming the same torrent', async () => {
    thumbnail.current = null
    const t = torrent()
    const { screen, props } = await inPage(t)

    screen.container.querySelector('.torrent')!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 90 }),
    )
    expect(props.onOptions).toHaveBeenCalledTimes(1)
    expect(props.onOptions.mock.calls[0]![0].id).toBe(t.id)
    // a point means the menu; the row must not decide which surface, only where
    expect(props.onOptions.mock.calls[0]![1]).toEqual({ x: 120, y: 90 })

    await screen.getByRole('button', { name: `Options for ${t.name}` }).click()
    expect(props.onOptions).toHaveBeenCalledTimes(2)
    // null means the dialog, which is not anchored to anything
    expect(props.onOptions.mock.calls[1]![1]).toBeNull()
  })

  it('passes parentGroupId only when rendered inside a group', async () => {
    thumbnail.current = null
    const tLoose = torrent({ name: 'Loose.Item' })
    const loose = await inPage(tLoose)
    await loose.screen.getByRole('button', { name: `Options for ${tLoose.name}` }).click()
    expect(loose.props.onOptions).toHaveBeenCalledWith(tLoose, null)
    await loose.screen.unmount()

    const tGrouped = torrent({ name: 'Grouped.Item' })
    const grouped = await inPage(tGrouped, {}, { parentGroupId: 'g1' })
    await grouped.screen.getByRole('button', { name: `Options for ${tGrouped.name}` }).click()
    expect(grouped.props.onOptions).toHaveBeenCalledWith(tGrouped, null, 'g1')
  })

  /**
   * Taking over the right button removes Inspect, Copy and Save as, so there has to be a way back.
   * Both modifiers are honoured because Ctrl is the secondary click on macOS while Shift is the
   * one that reads naturally elsewhere, and the menu states the keys in its own footer rather than
   * leaving the escape hatch to be discovered.
   */
  it.each([['shift', { shiftKey: true }], ['ctrl', { ctrlKey: true }]])(
    'lets %s + right-click through to the browser',
    async (_name, modifier) => {
      thumbnail.current = null
      const { screen, props } = await inPage(torrent())
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...modifier })
      screen.container.querySelector('.torrent')!.dispatchEvent(event)

      expect(props.onOptions).not.toHaveBeenCalled()
      // not prevented, so the browser goes on to draw its own menu
      expect(event.defaultPrevented).toBe(false)
    },
  )



  it('keeps the whole row on one line, with the buttons at the end', async () => {
    thumbnail.current = null
    const screen = await mount(torrent())
    const poster = box(screen.container.querySelector('.poster'))!
    const body = box(screen.container.querySelector('.body'))!
    const actions = box(screen.container.querySelector('.actions'))!
    expect(poster.right).toBeLessThanOrEqual(body.left)
    expect(body.right).toBeLessThanOrEqual(actions.left + 1)
    // the buttons are centred against the row, not stretched down its full height
    expect(actions.height).toBeLessThan(poster.height + 1)
  })

  /**
   * The state, the percentage and the buttons are one right-hand group and have to read as one.
   *
   * They used to sit at three different heights: the first two at the end of the title row, the
   * third centred against the whole body, which looks like three things each aligned to something
   * different. Centres are compared rather than tops, because they are different heights by design.
   */
  it('puts the state, the percentage and the buttons on one line', async () => {
    thumbnail.current = null
    const screen = await mount(torrent())
    const middle = (sel: string) => { const b = box(screen.container.querySelector(sel))!; return b.top + b.height / 2 }
    const badge = middle('.badge')
    expect(Math.abs(middle('.pct') - badge)).toBeLessThan(2)
    expect(Math.abs(middle('.actions') - badge)).toBeLessThan(2)
    // left to right in that order, all of them past the text
    const body = box(screen.container.querySelector('.body'))!
    expect(box(screen.container.querySelector('.badge'))!.left).toBeGreaterThanOrEqual(body.right)
  })

  /**
   * The picture is a column of the whole card, not a thing beside one line of it.
   *
   * With the caveat that the card grows by the entire file list when that is opened, so following it
   * without limit turns a 16:9 frame into a tall column of one cropped stripe. A season pack is 24
   * rows, which is where this stops being a detail.
   */

  /**
   * On a phone the row would otherwise squeeze the picture, the text AND six buttons onto one line.
   *
   * The breakpoint had to be rewritten with the layout: the old rule widened `.actions` inside a
   * container that no longer exists, so without this the buttons would simply have stayed inline and
   * crushed the name.
   */
  it('gives the buttons their own line on a phone, keeping the picture beside the text', async () => {
    thumbnail.current = null
    await page.viewport(390, 780)
    const screen = await mount(torrent())

    const poster = box(screen.container.querySelector('.poster'))!
    const body = box(screen.container.querySelector('.body'))!
    const side = box(screen.container.querySelector('.side'))!

    // the picture is still its own column, beside everything rather than above it
    expect(poster.right).toBeLessThanOrEqual(body.left)
    expect(side.left).toBeGreaterThanOrEqual(poster.right)
    // and the right-hand group dropped under the name instead of squeezing it
    expect(side.top).toBeGreaterThanOrEqual(body.bottom - 1)
    expect(body.right).toBeGreaterThan(body.left + 100)
  })

  /**
   * A torrent moves between missing and present at runtime, and the picture hook is called above
   * that branch precisely so the hook count does not change with it. Rendering both in turn is what
   * would surface the violation React reports as a corrupted render.
   */
  it('survives moving between missing and present', async () => {
    thumbnail.current = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=='
    const { TorrentRow } = await import('../../src/router/torrent-cards')
    const { style } = await import('../../src/router/home-style')
    const props = handlers()
    const row = (t: Torrent) => (
      <IntlRoot><MemoryRouter><div css={style}><main><TorrentRow t={t} {...props} /></main></div></MemoryRouter></IntlRoot>
    )
    const screen = await render(row(torrent()), sized())

    screen.rerender(row(torrent({ state: 'missing' })))
    // its size, rather than the "Not on this device" its chip and its heading already say
    await expect.element(screen.getByText('4.5 GB')).toBeInTheDocument()
    expect(screen.container.querySelector('.meta')?.textContent).toBe('4.5 GB')
    // the cached picture is still shown for a torrent whose files are gone
    expect(screen.container.querySelector('img.poster')).not.toBeNull()

    screen.rerender(row(torrent()))
    await expect.element(screen.getByText('82 peers')).toBeInTheDocument()
  })

  /** Read off the page rather than the theme, so a selector that stops matching fails here. */
  it('paints a row\'s state on its edge, chip, bar and percentage, and Files missing in grey, never the error hue', async () => {
    thumbnail.current = null
    const { CONTROL_BG, STATE_DOWN, STATE_ERROR, STATE_MISSING, STATE_MISSING_EDGE, tint } = await import('../../src/theme')
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
    const paints = async (over: Partial<Torrent>) => {
      const { container } = (await inPage(torrent(over))).screen
      const row = container.querySelector('.torrent')!
      const colour = (selector: string, property: 'color' | 'backgroundColor') => {
        const el = container.querySelector(selector)
        return el ? getComputedStyle(el)[property] : null
      }
      return {
        edge: getComputedStyle(row, '::before').backgroundColor,
        chip: colour('.badge', 'color'),
        chipBg: colour('.badge', 'backgroundColor'),
        bar: colour('.bar .fill', 'backgroundColor'),
        pct: colour('.side .pct', 'color'),
      }
    }
    const down = rgb(STATE_DOWN)
    expect(await paints({})).toEqual({ edge: down, chip: down, chipBg: tint(STATE_DOWN), bar: down, pct: down })
    expect((await paints({ state: 'retrying' })).edge).toBe(rgb(STATE_ERROR))

    // on the neutral fill, since grey words on a grey tint fall under AA
    const missing = await paints({ state: 'missing' })
    expect(missing.edge).toBe(rgb(STATE_MISSING_EDGE))
    expect([missing.chip, missing.chipBg]).toEqual([rgb(STATE_MISSING), rgb(CONTROL_BG)])
    expect(missing.edge).not.toBe(rgb(STATE_ERROR))

    // a row the engine has not reported yet may turn out finished or paused, so it waits in the same grey
    const starting = await paints({ state: 'starting', id: 'starting:abc' })
    expect([starting.edge, starting.chip, starting.chipBg]).toEqual([rgb(STATE_MISSING_EDGE), rgb(STATE_MISSING), rgb(CONTROL_BG)])
  })

  it('writes a speed in its direction\'s hue only while bytes move', async () => {
    thumbnail.current = null
    const { STATE_DOWN, STATE_UP } = await import('../../src/theme')
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
    const speeds = async (over: Partial<Torrent>) => {
      const { container } = (await inPage(torrent(over))).screen
      return [...container.querySelectorAll('.meta .rate')].map((el) => getComputedStyle(el).color)
    }
    expect(await speeds({})).toEqual([rgb(STATE_DOWN), rgb(STATE_UP)])
    const idle = await speeds({ down: 0, up: 0 })
    expect(idle).toHaveLength(2)
    for (const colour of idle) expect([rgb(STATE_DOWN), rgb(STATE_UP)]).not.toContain(colour)
  })

  /** An entry restored from another device can carry no size, and a row of it says none rather than a zero. */
  it('writes no size on a row not on this device whose size nobody knows', async () => {
    thumbnail.current = null
    const screen = await mount(torrent({ state: 'missing', size: 0 }))
    expect(screen.container.querySelector('.meta')?.textContent).toBe('')
  })

  /** A created source has no swarm to fetch from, so the row's one line is also its only way out. */
  it('tells a missing created source to be made again, with no download offered', async () => {
    thumbnail.current = null
    const { TorrentRow } = await import('../../src/router/torrent-cards')
    const { style } = await import('../../src/router/home-style')
    const screen = await render(
      <IntlRoot><MemoryRouter>
        <div css={style}><main><TorrentRow t={torrent({ state: 'missing', saveTo: 'source' })} {...handlers()} /></main></div>
      </MemoryRouter></IntlRoot>,
      sized(),
    )
    await expect.element(screen.getByText('Source files unavailable. Create it again from the same files.')).toBeInTheDocument()
    expect(screen.container.querySelector('button[aria-label^="Download "]')).toBeNull()
  })

  it('says how long is left, and nothing of it while nothing comes in', async () => {
    thumbnail.current = null
    const { screen } = await inPage(torrent())
    expect(screen.container.querySelector('.meta')?.textContent).toContain('4m left')
    const { screen: stalled } = await inPage(torrent({ eta: '-', etaSeconds: undefined }))
    expect(stalled.container.querySelector('.meta')?.textContent).toMatch(/peers$/)
  })

  // only where the engine may take it back: a torrent in its own directory in browser storage
  it('says a temporary download may be deleted only where Ripple may delete it', async () => {
    thumbnail.current = null
    const hash = 'ab'.repeat(20)
    const markAt = async (savePath: string) => {
      const screen = await mount(torrent({ ephemeral: true, infoHash: hash, stats: { ...torrent().stats!, savePath } }))
      const mark = screen.container.querySelector('.temp')
      const said = [mark?.textContent, mark?.getAttribute('data-tooltip-content') ?? null]
      await screen.unmount()
      return said
    }
    expect(await markAt(`/dl/${hash}`)).toEqual(['Temporary', 'May be deleted to free space. Open options to keep it.'])
    for (const path of [`/native/${hash}`, '/dl', `/source/${hash}`]) expect(await markAt(path), path).toEqual(['Temporary', null])
  })

  it('keeps Seeding and adds an Incomplete button with a hover hint when files or pieces are missing', async () => {
    thumbnail.current = null
    const stats = { ...torrent().stats!, numPieces: 10, numPiecesHave: 4 }
    const pack = torrent({ state: 'seeding', progress: 1, wantedFiles: [0], stats })
    const { screen, props } = await inPage(pack)
    expect(screen.container.querySelector('.badge')?.textContent).toBe('Seeding')
    const chip = screen.container.querySelector<HTMLButtonElement>('button.temp.incomplete')!
    expect(chip).not.toBeNull()
    expect(chip.textContent).toBe('Incomplete')
    expect(chip.getAttribute('data-tooltip-content')).toBe('Not all of this torrent is downloaded. Open options to download the rest.')
    chip.click()
    expect(props.onOptions).toHaveBeenCalledWith(pack, null)
    await screen.unmount()

    const windowed = await mount(torrent({ state: 'seeding', progress: 1, ephemeral: true, files: [{ name: 'film.mkv', size: 1_000_000, index: 0 }], stats }))
    expect(windowed.container.querySelector('.badge')?.textContent).toBe('Seeding')
    expect(windowed.container.querySelector('button.temp.incomplete')?.textContent).toBe('Incomplete')
    await windowed.unmount()

    const complete = await mount(torrent({ state: 'seeding', progress: 1, stats: { ...torrent().stats!, numPieces: 10, numPiecesHave: 10 } }))
    expect(complete.container.querySelector('button.temp.incomplete')).toBeNull()
    await complete.unmount()

    const active = await mount(torrent({ state: 'downloading', progress: 0.5, wantedFiles: [0], stats }))
    expect(active.container.querySelector('button.temp.incomplete')).toBeNull()
    await active.unmount()

    const folderRow = await mount(torrent({ state: 'seeding', progress: 1, wantedFiles: [0], stats: { ...stats, savePath: `/native/${'ab'.repeat(20)}` } }))
    expect(folderRow.container.querySelector('button.temp.incomplete')).toBeNull()
  })

  it('reads the chosen files with the whole in brackets once files are left out, and as before while none is', async () => {
    thumbnail.current = null
    // a hybrid's 16 KiB pieces: a pad pushes b onto piece 2; pieces 0, 1 and 4 are held
    const pack = {
      size: 85_536,
      downloaded: 52_768,
      files: [
        { name: 'Pack/a.mkv', size: 20_000, offset: 0, index: 0 },
        { name: 'Pack/.pad/12768', size: 12_768, offset: 20_000, index: 1, pad: true },
        { name: 'Pack/b.mkv', size: 32_768, offset: 32_768, index: 2 },
        { name: 'Pack/c.mkv', size: 32_768, offset: 65_536, index: 3 },
      ],
      bitfield: { pieces: new Uint8Array([0b1100_1000]), numPieces: 6, pieceLength: 16_384, length: 98_304 },
    }
    const pairOf = async (over: Partial<Torrent>) => (await mount(torrent({ ...pack, ...over }))).container.querySelector<HTMLElement>('.pair')!
    const pair = await pairOf({ wantedFiles: [0, 3] })
    expect(pair.textContent).toBe('36.4 kB / 52.8 kB (85.5 kB)')
    expect(pair.dataset.room!.split('\n').every((line) => line.endsWith(' / 52.8 kB (85.5 kB)')), 'its room is the bracketed text\'s').toBe(true)
    expect((await pairOf({})).textContent).toBe('52.8 kB / 85.5 kB')
  })

  /**
   * Selection is what fills the docked details panel, so the ordinary click on a card has to be it.
   * The panel lives at the bottom of the page now rather than inside the row, which is why none of
   * these look at the row for it.
   */
  describe('selection', () => {
    it('selects the torrent when the card is clicked', async () => {
      thumbnail.current = null
      const t = torrent()
      const { screen, props } = await inPage(t)
      ;(screen.container.querySelector('.torrent') as HTMLElement).click()
      expect(props.onSelect).toHaveBeenCalledTimes(1)
      expect(props.onSelect.mock.calls[0]![0].id).toBe(t.id)
    })

    /**
     * Clicking an already-selected row asks for it AGAIN rather than asking to clear it. The row
     * has no way to know it is the selected one for that purpose, and it must not: a dock that
     * toggles shut under a second click closes while the user is reading it, and rows are big
     * enough that clicking one twice is ordinary. Closing has its own controls.
     */
    it('keeps asking for the same torrent when its row is clicked again', async () => {
      thumbnail.current = null
      const t = torrent()
      const { TorrentRow } = await import('../../src/router/torrent-cards')
      const { style } = await import('../../src/router/home-style')
      const props = handlers()
      const screen = await render(
        <IntlRoot><MemoryRouter>
          <div css={style}><main><TorrentRow t={t} {...props} selected/></main></div>
        </MemoryRouter></IntlRoot>,
        sized(),
      )
      const card = screen.container.querySelector('.torrent') as HTMLElement
      card.click()
      card.click()
      expect(props.onSelect).toHaveBeenCalledTimes(2)
      // the same torrent both times, and never a null or an "unselect" signal
      for (const call of props.onSelect.mock.calls) expect(call[0].id).toBe(t.id)
    })

    /** Every button already does something. Selecting as well would fire two actions per click. */
    it('does not select when an action button is used', async () => {
      thumbnail.current = null
      const t = torrent()
      const { screen, props } = await inPage(t)
      await screen.getByRole('button', { name: `Pause ${t.name}` }).click()
      expect(props.onToggle).toHaveBeenCalled()
      expect(props.onSelect).not.toHaveBeenCalled()
    })

    it('does not select when the watch link is followed', async () => {
      thumbnail.current = null
      const { screen, props } = await inPage(torrent())
      const link = screen.container.querySelector<HTMLElement>('a.primary')
      expect(link, 'the watch link').not.toBeNull()
      link!.click()
      expect(props.onSelect).not.toHaveBeenCalled()
    })

    it('opens from a row whose engine is still starting, as it is there for a second and more on every load', async () => {
      const t = torrent({ state: 'starting', id: 'starting:abc' })
      const { screen, props } = await inPage(t)
      ;(screen.container.querySelector('.starting .title') as HTMLElement).click()
      expect(props.onSelect.mock.calls.map(([row]) => (row as Torrent).id)).toEqual([t.id])
      const { screen: open } = await inPage(t, {}, { selected: true })
      const card = open.container.querySelector('.starting')!
      expect([card.classList.contains('selected'), card.getAttribute('aria-current')]).toEqual([true, 'true'])
    })

    it('marks the selected row for anyone reading the page', async () => {
      thumbnail.current = null
      const { TorrentRow } = await import('../../src/router/torrent-cards')
      const { style } = await import('../../src/router/home-style')
      const props = handlers()
      const screen = await render(
        <IntlRoot><MemoryRouter>
          <div css={style}><main><TorrentRow t={torrent()} {...props} selected/></main></div>
        </MemoryRouter></IntlRoot>,
        sized(),
      )
      const card = screen.container.querySelector('.torrent')!
      expect(card.classList.contains('selected')).toBe(true)
      expect(card.getAttribute('aria-current')).toBe('true')
    })

    /**
     * The right button opens the menu and leaves the dock alone.
     *
     * It used to select first, so the menu and the dock could not disagree about the subject, and
     * that meant asking for a menu also opened the detail panel or swapped what an open one showed.
     * The menu never needed it: it is given its own torrent and opens at the pointer on that row.
     */
    it('opens the menu on right-click without opening the detail panel', async () => {
      thumbnail.current = null
      const t = torrent()
      const { screen, props } = await inPage(t)
      screen.container.querySelector('.torrent')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      )
      expect(props.onOptions).toHaveBeenCalledWith(expect.objectContaining({ id: t.id }), { x: 10, y: 10 })
      // the control for this negative is the first case in this block: the LEFT button on the same
      // element does still call onSelect, so an onSelect that never fires means the button, not a
      // handler this test failed to reach
      expect(props.onSelect).not.toHaveBeenCalled()
    })
  })


  /**
   * The action strip, which is deliberately four controls and not seven.
   *
   * It carried Watch, Save, Pause, Embed, Recheck, Remove and then an options button wedged on the
   * end, and had visibly run out of room. Embed and Recheck are occasional, Remove is destructive
   * and does not belong one stray click away from Pause, and none of the three earns a permanent
   * place on every row. They moved into the menu, which can afford to name and explain them.
   */
  describe('the action strip', () => {
    const names = (screen: Awaited<ReturnType<typeof mount>>) =>
      [...screen.container.querySelectorAll('.actions a, .actions button')]
        .map((el) => el.getAttribute('aria-label'))

    it('keeps only what people reach for constantly', async () => {
      thumbnail.current = null
      const t = torrent({ progress: 1, state: 'seeding' })
      const screen = await mount(t)
      // the fixture is a multi-file torrent, so the save is a zip; one file would say "to disk"
      expect(names(screen)).toEqual([
        `Watch ${t.name}`,
        `Save ${t.name} as a zip`,
        `Stop ${t.name}`,
        `Options for ${t.name}`,
      ])
    })

    it('says how long a finished torrent has seeded, running or stopped, and not a download', async () => {
      thumbnail.current = null
      for (const [state, seeded] of [['seeding', true], ['completed', true], ['downloading', false], ['paused', false]] as const) {
        const screen = await mount(torrent({ progress: seeded ? 1 : 0.5, state }))
        const line = screen.container.querySelector('.seeded')
        if (seeded) expect(line?.textContent, state).toMatch(/^seeded for \S/)
        else expect(line, state).toBeNull()
        screen.unmount()
      }
    })

    // qBittorrent's words: Stop and Start for a finished torrent, Pause and Resume for one still downloading
    it('says Stop on a seeding torrent and Start on a completed one, and Pause and Resume on a download', async () => {
      thumbnail.current = null
      const words = {
        downloading: ['Pause', 'Pause', 'pause'], paused: ['Resume', 'Resume', 'play'], queued: ['Resume', 'Resume', 'play'],
        seeding: ['Stop', 'Stop', 'square'], completed: ['Start', 'Start', 'play'],
      } as const
      for (const [state, [label, hint, icon]] of Object.entries(words)) {
        // a Queued row Ripple parked, which libtorrent's queue does not hold
        const flags = state === 'queued' ? TORRENT_FLAG.paused : 0
        const t = torrent({ progress: state === 'seeding' || state === 'completed' ? 1 : 0.5, state: state as Torrent['state'], flags })
        const { screen, props } = await inPage(t)
        const control = screen.getByRole('button', { name: `${label} ${t.name}` })
        await expect.element(control).toHaveAttribute('data-tooltip-content', hint)
        expect(control.element().querySelector('svg')!.classList, state).toContain(`lucide-${icon}`)
        await control.click()
        expect(props.onToggle, state).toHaveBeenCalledOnce()
        screen.unmount()
      }
    })

    // the beats before libtorrent's queue starts every new or reloaded torrent, so the control does not change under a press
    it('says Pause on a torrent the queue holds or the engine has not reported on, with the Pause icon', async () => {
      thumbnail.current = null
      for (const flags of [TORRENT_FLAG.paused | TORRENT_FLAG.autoManaged, 0]) {
        const t = torrent({ state: 'queued', flags })
        const { screen } = await inPage(t)
        const control = screen.getByRole('button', { name: `Pause ${t.name}` })
        await expect.element(control).toHaveAttribute('data-tooltip-content', 'Pause')
        expect(control.element().querySelector('svg')!.classList, String(flags)).toContain('lucide-pause')
        screen.unmount()
      }
    })

    it('has moved the rest into the menu rather than shrinking them', async () => {
      thumbnail.current = null
      const screen = await mount(torrent({ progress: 1 }))
      const labels = names(screen).join(' ')
      for (const gone of ['Embed', 'Recheck', 'Remove']) expect(labels).not.toContain(gone)
    })

    /** Offering to save a second copy of a file the user already has is an action with no outcome. */
    it('drops the save button once the files are in the user\'s own folder', async () => {
      thumbnail.current = null
      const t = torrent({ progress: 1, state: 'seeding' })
      const { TorrentRow } = await import('../../src/router/torrent-cards')
      const { style } = await import('../../src/router/home-style')
      const screen = await render(
        <IntlRoot><MemoryRouter>
          <div css={style}><main><TorrentRow t={t} {...handlers()} savedToUserStorage/></main></div>
        </MemoryRouter></IntlRoot>,
        sized(),
      )
      const labels = [...screen.container.querySelectorAll('.actions a, .actions button')]
        .map((el) => el.getAttribute('aria-label'))
      expect(labels.join(' ')).not.toContain('Save ')
      expect(labels).toContain(`Watch ${t.name}`)
    })

    it('writes how far its own save has come in place of the icon, and takes no second press', async () => {
      thumbnail.current = null
      const t = torrent({ progress: 1, state: 'seeding' })
      const { screen } = await inPage(t, {}, { saving: 0.42 })
      const save = screen.getByRole('button', { name: `Save ${t.name} as a zip` })
      await expect.element(save).toBeDisabled()
      expect(save.element().textContent).toBe('42%')
    })

    it('offers no save while the download is still running', async () => {
      thumbnail.current = null
      const t = torrent({ progress: 0.5 })
      const screen = await mount(t)
      expect(names(screen).join(' ')).not.toContain('Save ')
    })

    /** A shape with no words needs a name for anyone who cannot see it, and a tip for anyone who can. */
    it('names every icon for a screen reader and for a hover', async () => {
      thumbnail.current = null
      const screen = await mount(torrent({ progress: 1 }))
      for (const el of screen.container.querySelectorAll('.actions a, .actions button')) {
        expect(el.getAttribute('aria-label')).toBeTruthy()
        // the hover text now rides a hint rather than the native title; see components/hint.tsx
        expect(el.getAttribute('data-tooltip-content')).toBeTruthy()
        expect(el.querySelector('svg, .saving')).not.toBeNull()
      }
    })
  })

  /**
   * The box that ticks a row for a bulk action. It is not the selection above: that one fills the
   * detail panel, and ticking a row must leave the panel as it was.
   */
  describe('the bulk selection box', () => {
    const label = (screen: { container: HTMLElement }) => screen.container.querySelector<HTMLElement>('.row-check')!

    it('ticks the torrent without selecting it for the detail panel, wherever its hit area is pressed', async () => {
      thumbnail.current = null
      const t = torrent()
      const { screen, props } = await inPage(t)
      // the label's own click is what a finger beside the box makes
      label(screen).click()
      expect(props.onPick).toHaveBeenCalledTimes(1)
      expect(props.onPick.mock.calls[0]![0].id).toBe(t.id)
      expect(props.onSelect).not.toHaveBeenCalled()
      // the control: the same row still selects on an ordinary click
      ;(screen.container.querySelector('.title') as HTMLElement).click()
      expect(props.onSelect).toHaveBeenCalledTimes(1)
    })

    it('ticks a torrent whose files are gone without selecting it either', async () => {
      thumbnail.current = null
      const { screen, props } = await inPage(torrent({ state: 'missing' }))
      await screen.getByRole('checkbox', { name: 'Select Some.Release.Name.S01.1080p' }).click()
      expect(props.onPick).toHaveBeenCalledTimes(1)
      expect(props.onSelect).not.toHaveBeenCalled()
    })

    it('is reached by Tab and ticked by Space', async () => {
      thumbnail.current = null
      const { screen, props } = await inPage(torrent())
      ;(document.activeElement as HTMLElement | null)?.blur()
      await userEvent.tab()
      expect(document.activeElement).toBe(screen.container.querySelector('.row-check input'))
      await userEvent.keyboard(' ')
      expect(props.onPick).toHaveBeenCalledTimes(1)
      expect(props.onSelect).not.toHaveBeenCalled()
    })

    it('shows ticked as ticked', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent(), {}, { checked: true })
      expect(screen.container.querySelector<HTMLInputElement>('.row-check input')!.checked).toBe(true)
    })

    it('is not offered on a row the engine has not reported yet, nor any button, as no command can reach it', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent({ state: 'starting', id: 'starting:abc' }))
      expect(screen.container.querySelector('.torrent.starting'), 'the control: the row is drawn').not.toBeNull()
      expect(screen.container.querySelectorAll('.row-check, button')).toHaveLength(0)
    })

    /** Over the picture's corner rather than beside it, so the name keeps every pixel it had. */
    it('takes a finger-sized area on a phone and no width from the name', async () => {
      thumbnail.current = null
      await page.viewport(390, 780)
      const { screen } = await inPage(torrent())
      const hit = box(label(screen))!
      expect(hit.width).toBeGreaterThanOrEqual(40)
      expect(hit.height).toBeGreaterThanOrEqual(40)
      expect(hit.right).toBeLessThanOrEqual(box(screen.container.querySelector('.title strong'))!.left)
      // the control: the same row with no box, since a torrent with no info hash cannot be ticked
      const { screen: plain } = await inPage(torrent({ infoHash: undefined }))
      expect(plain.container.querySelector('.row-check')).toBeNull()
      expect(box(screen.container.querySelector('.body'))!.width).toBe(box(plain.container.querySelector('.body'))!.width)
    })
  })

  /*
   * With the VPN off nothing calls a torrent with no peers stalled, so without this line a magnet nobody serves
   * reads Downloading at 0 B/s for good.
   */
  describe('a download that found nobody', () => {
    const alone = { peers: 0, down: 0, noPeers: true }

    it('says so among its figures with the VPN off, and that the search goes on', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent(alone), {}, { transport: 'direct' })
      expect(screen.container.querySelector('.meta .retry')?.textContent).toBe('No peers found with the VPN off. Still searching.')
    })

    // 30 s later the retry line says it for good there, and two lines in turn would say one thing twice
    it('says nothing of it behind the relay, where the retry line comes', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent(alone), {}, { transport: 'relay' })
      expect(screen.container.querySelector('.meta .retry')).toBeNull()
    })

    // behind the relay the engine retries such a download from 2 minutes in, and that line says more
    it('leaves the place to the retry line where there is one', async () => {
      thumbnail.current = null
      const retry = { reason: 'stalled' as const, attempt: 1, retryInSeconds: 30 }
      const { screen } = await inPage(torrent({ ...alone, state: 'retrying', retry }), {}, { transport: 'relay' })
      expect([...screen.container.querySelectorAll('.meta .retry')].map((line) => line.textContent)).toEqual(['Not connected to any peers · retrying in 30s'])
    })

    it('says nothing while it has a peer or has not searched for long (control)', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent({ peers: 0, down: 0, noPeers: false }), {}, { transport: 'direct' })
      expect(screen.container.querySelector('.meta .retry')).toBeNull()
    })
  })

  describe('a download whose peers lack pieces to finish', () => {
    it('warns in the meta line that the torrent cannot finish', async () => {
      thumbnail.current = null
      const { screen } = await inPage(torrent({ unavailable: true }), {}, { transport: 'relay' })
      const warning = screen.container.querySelector('.meta .unavailable')
      expect(warning?.textContent).toBe('Peers do not have all the pieces. This torrent cannot finish.')
      expect(warning?.getAttribute('role')).toBe('status')
    })

    it('hides the warning when retry owns the slot or pieces are available', async () => {
      thumbnail.current = null
      const retry = { reason: 'stalled' as const, attempt: 1, retryInSeconds: 30 }
      const { screen: retrying } = await inPage(torrent({ unavailable: true, retry }), {}, { transport: 'relay' })
      expect(retrying.container.querySelector('.meta .unavailable')).toBeNull()
      await retrying.unmount()

      const { screen: ok } = await inPage(torrent({ unavailable: false }), {}, { transport: 'relay' })
      expect(ok.container.querySelector('.meta .unavailable')).toBeNull()
    })
  })

})
