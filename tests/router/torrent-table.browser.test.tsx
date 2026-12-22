import type { Torrent } from '../../src/torrent/types'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from '@vitest/browser/context'

import { IntlRoot } from '../../src/i18n'
import de from '../../src/locales/de.json'
import { TorrentTable } from '../../src/router/torrent-table'
import { showEnglish, showIn } from '../i18n/show-in'

/**
 * The dense view of the library.
 *
 * It carries fewer affordances than the cards on purpose, so what is worth pinning is the part that
 * would be silently wrong: that it is a real table a screen reader can navigate, that `aria-sort`
 * names the ordered column and only that one, and that the temporary marker survives here too. A
 * grid of divs would look identical and announce nothing.
 */
let n = 0
const t = (over: Partial<Torrent> = {}): Torrent => ({
  id: 'id-' + (n++),
  name: 'A release',
  size: 1_400_000_000,
  downloaded: 0,
  progress: 0.5,
  state: 'downloading',
  down: 1_000_000,
  up: 2_000,
  peers: 12,
  seeds: 3,
  eta: '2m 00s',
  flags: 0,
  queuePosition: -1,
  stats: null,
  addedAt: Date.now() - 3_600_000,
  ...over,
})

const HASH = 'ab'.repeat(20)
/** A temporary row the engine reports at `savePath`. */
const temporaryAt = (savePath: string, over: Partial<Torrent> = {}) => t({ ephemeral: true, infoHash: HASH, stats: { savePath } as Torrent['stats'], ...over })

const mount = (over: Partial<Parameters<typeof TorrentTable>[0]> = {}) => {
  const props = {
    torrents: [t()],
    sortKey: 'added' as const,
    sortDir: 'desc' as const,
    onSort: vi.fn(),
    selectedKey: null,
    onSelect: vi.fn(),
    onOptions: vi.fn(),
    picked: new Set<string>() as ReadonlySet<string>,
    onPick: vi.fn(),
    ...over,
  }
  return { props, screen: render(<IntlRoot><TorrentTable {...props}/></IntlRoot>) }
}

describe('the torrent table', () => {
  it('is a real table with column headers, so a screen reader can place a cell', async () => {
    const { screen } = mount()
    const c = (await screen).container
    expect(c.querySelector('table')).not.toBeNull()
    expect([...c.querySelectorAll('thead th')].every((th) => th.getAttribute('scope') === 'col')).toBe(true)
  })

  /** exactly one column claims a direction, and the rest say they could be sorted and are not */
  it('marks only the ordered column with aria-sort', async () => {
    const { screen } = mount({ sortKey: 'size', sortDir: 'asc' })
    const c = (await screen).container
    const sorted = [...c.querySelectorAll('th')].filter((th) => {
      const v = th.getAttribute('aria-sort')
      return v === 'ascending' || v === 'descending'
    })
    expect(sorted).toHaveLength(1)
    expect(sorted[0]!.textContent).toContain('Size')
    expect(sorted[0]!.getAttribute('aria-sort')).toBe('ascending')
  })

  /**
   * A column that cannot be sorted must not say `none`, which claims it could be. State is derived
   * from engine flags and has no order worth having.
   */
  it('leaves an unsortable column without a sort state at all', async () => {
    const { screen } = mount()
    const state = [...(await screen).container.querySelectorAll('th')].find((th) => th.textContent?.includes('State'))
    expect(state?.hasAttribute('aria-sort')).toBe(false)
  })

  /* clicked through the DOM: a header button's accessible name is its own text, and the sorted one
     also carries an arrow, so a role query by label is the wrong handle for it */
  const header = (c: HTMLElement, label: string) =>
    [...c.querySelectorAll('thead th button')].find((b) => b.textContent?.trim().startsWith(label)) as HTMLButtonElement

  it('flips the direction when the ordered column is clicked again', async () => {
    const { props, screen } = mount({ sortKey: 'size', sortDir: 'asc' })
    header((await screen).container, 'Size').click()
    expect(props.onSort).toHaveBeenCalledWith('size', 'desc')
  })

  it('starts a different column in the direction that answers it', async () => {
    const { props, screen } = mount({ sortKey: 'name', sortDir: 'asc' })
    header((await screen).container, 'Peers').click()
    expect(props.onSort).toHaveBeenCalledWith('peers', 'desc')
  })

  it('marks a temporary download here too, with the same explanation', async () => {
    const { screen } = mount({ torrents: [temporaryAt(`/cache/${HASH}`, { name: 'cached one' })] })
    const marker = (await screen).container.querySelector('.temp')
    expect(marker).not.toBeNull()
    expect(marker?.getAttribute('data-tooltip-content')).toMatch(/deleted to free space/)
    expect(marker?.getAttribute('aria-label')).toBe('Temporary download')
  })

  it('marks a temporary download Ripple never deletes without saying it may be deleted', async () => {
    const { screen } = mount({ torrents: [`/native/${HASH}`, '/dl', `/source/${HASH}`].map((path) => temporaryAt(path)) })
    const markers = [...(await screen).container.querySelectorAll('.temp')]
    expect(markers.map((marker) => [marker.getAttribute('aria-label'), marker.hasAttribute('data-tooltip-content')])).toEqual([
      ['Temporary download', false], ['Temporary download', false], ['Temporary download', false],
    ])
  })

  it('leaves an ordinary download unmarked', async () => {
    const { screen } = mount({ torrents: [t({ ephemeral: false })] })
    expect((await screen).container.querySelector('.temp')).toBeNull()
  })

  it('marks an incomplete finished download while keeping Seeding, and leaves complete seeds unmarked', async () => {
    const partial = t({
      state: 'seeding',
      progress: 1,
      files: [{ name: 'a.mkv', size: 100, index: 0 }, { name: 'b.mkv', size: 100, index: 1 }],
      wantedFiles: [0],
      stats: { numPieces: 10, numPiecesHave: 5 } as Torrent['stats'],
    })
    const whole = t({
      state: 'seeding',
      progress: 1,
      files: [{ name: 'a.mkv', size: 100, index: 0 }],
      stats: { numPieces: 10, numPiecesHave: 10 } as Torrent['stats'],
    })
    const { screen } = mount({ torrents: [partial, whole] })
    const rows = [...(await screen).container.querySelectorAll('tbody tr')]
    expect(rows[0]!.querySelector('.badge')?.textContent).toBe('Seeding')
    const mark = rows[0]!.querySelector('.temp.incomplete')
    expect(mark?.getAttribute('aria-label')).toBe('Incomplete download')
    expect(mark?.getAttribute('data-tooltip-content')).toBe('Not all of this torrent is downloaded. Open options to download the rest.')
    expect(rows[1]!.querySelector('.temp.incomplete')).toBeNull()
  })

  /**
   * A ghost has no peers and no size to report, and a zero would be a claim rather than an absence.
   * The hyphen is what `eta` already uses for the same reason.
   */
  it('writes a hyphen rather than a zero for what a ghost cannot know', async () => {
    const { screen } = mount({ torrents: [t({ state: 'missing', size: 0, down: 0, up: 0 })] })
    const cells = [...(await screen).container.querySelectorAll('tbody td')].map((td) => td.textContent?.trim())
    expect(cells).toContain('-')
    expect(cells).not.toContain('0')
  })

  it('selects a row when it is clicked', async () => {
    const rows = [t({ name: 'pick me' })]
    const { props, screen } = mount({ torrents: rows })
    await (await screen).getByText('pick me').click()
    expect(props.onSelect).toHaveBeenCalledWith(rows[0])
  })

  /** A right-click is the only other way to a row's options, and Safari on an iPhone sends none on a long press. */
  it('opens a row\'s options from its own button, without opening the details', async () => {
    const rows = [t({ name: 'share me' })]
    const { props, screen } = mount({ torrents: rows })
    await (await screen).getByRole('button', { name: 'Options for share me' }).click()
    expect(props.onOptions).toHaveBeenCalledWith(rows[0], null)
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('shows which row the dock is about', async () => {
    const rows = [t(), t()]
    const { screen } = mount({ torrents: rows, selectedKey: rows[1]!.id })
    const selected = (await screen).container.querySelectorAll('tbody tr[data-selected]')
    expect(selected).toHaveLength(1)
  })

  // 0.285 is 28.499... as a double, so the bar fills 28% and the figure beside it says the same
  it('rounds the percent as the bar does', async () => {
    const { screen } = mount({ torrents: [t({ progress: 0.285 })] })
    expect((await screen).container.querySelector('.pct')?.textContent).toBe('28%')
  })

  /** The box ticks a row for a bulk action and leaves the dock's row as it was. */
  it('ticks a row from its box without selecting it for the dock', async () => {
    const rows = [t({ infoHash: 'a'.repeat(40), name: 'pick me' })]
    const { props, screen } = mount({ torrents: rows })
    await (await screen).getByRole('checkbox', { name: 'Select pick me' }).click()
    expect(props.onPick).toHaveBeenCalledWith(rows[0], false)
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('keeps the ticked rows and the dock\'s row apart', async () => {
    const rows = [t({ infoHash: 'b'.repeat(40) }), t({ infoHash: 'c'.repeat(40) })]
    const { screen } = mount({ torrents: rows, picked: new Set([rows[0]!.infoHash!]), selectedKey: rows[1]!.infoHash! })
    const [first, second] = [...(await screen).container.querySelectorAll('tbody tr')]
    expect(first!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true)
    expect(first!.hasAttribute('data-selected')).toBe(false)
    expect(second!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false)
    expect(second!.hasAttribute('data-selected')).toBe(true)
  })

  it('offers no box on a row the engine has not reported yet', async () => {
    const { screen } = mount({ torrents: [t({ infoHash: 'd'.repeat(40), state: 'starting' })] })
    expect((await screen).container.querySelector('input[type="checkbox"]')).toBeNull()
  })

  /** A click just above or below the box ticks it; were it to reach the row, it would open the details instead. */
  it('ticks from anywhere in the box\'s cell, not only on the box', async () => {
    const rows = [t({ infoHash: 'e'.repeat(40), name: 'near miss' })]
    const { props, screen } = mount({ torrents: rows })
    const cell = (await screen).container.querySelector<HTMLElement>('tbody td.check')!
    const { height } = cell.getBoundingClientRect()
    await userEvent.click(cell, { position: { x: 1, y: 1 } })
    await userEvent.click(cell, { position: { x: 1, y: height - 1 } })
    expect(props.onPick).toHaveBeenCalledTimes(2)
    expect(props.onSelect).not.toHaveBeenCalled()
  })

  it('gives the box a finger-sized area on a phone, partly in the name\'s padding', async () => {
    await page.viewport(390, 844)
    try {
      const { screen } = mount({ torrents: [t({ infoHash: 'f'.repeat(40) })] })
      const cell = (await screen).container.querySelector('tbody td.check')!.getBoundingClientRect()
      const ticks = (x: number, y: number) => !!document.elementFromPoint(x, y)?.closest('.row-check')
      expect(cell.height).toBeGreaterThanOrEqual(40)
      for (const [x, y] of [[cell.left + 1, cell.top + 1], [cell.left + 39, cell.top + 1], [cell.left + 1, cell.bottom - 1], [cell.left + 39, cell.bottom - 1]] as const) {
        expect(ticks(x, y), `${x - cell.left}, ${y - cell.top}`).toBe(true)
      }
    } finally {
      await page.viewport(1280, 720)
    }
  })

  it('renders a row per torrent and nothing extra', async () => {
    const { screen } = mount({ torrents: [t(), t(), t()] })
    expect((await screen).container.querySelectorAll('tbody tr')).toHaveLength(3)
  })

  it('sizes a torrent with files left out by the chosen ones, the whole in brackets', async () => {
    const files = [
      { name: 'Pack/a.mkv', size: 20_000, offset: 0, index: 0 },
      { name: 'Pack/.pad/12768', size: 12_768, offset: 20_000, index: 1, pad: true },
      { name: 'Pack/b.mkv', size: 32_768, offset: 32_768, index: 2 },
    ]
    const { screen } = mount({ torrents: [t({ size: 52_768, files, wantedFiles: [2] }), t({ size: 52_768, files })] })
    expect([...(await screen).container.querySelectorAll('td.c-size')].map((td) => td.textContent)).toEqual(['32.8 kB (52.8 kB)', '52.8 kB'])
  })

  /** Read off the page rather than the theme, so a selector that stops matching fails here. */
  it('paints a row\'s state on its edge, chip, bar and percentage, and a speed in its hue only while it moves', async () => {
    const { STATE_DOWN, STATE_MISSING, STATE_MISSING_EDGE, STATE_PAUSED, STATE_UP } = await import('../../src/theme')
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
    const { screen } = mount({
      torrents: [t({ name: 'moving' }), t({ name: 'held', state: 'paused', down: 0, up: 0 }), t({ name: 'gone', state: 'missing', down: 0, up: 0 })],
    })
    const c = (await screen).container
    const paints = (name: string) => {
      const row = [...c.querySelectorAll('tbody tr')].find((tr) => tr.querySelector('.title')!.textContent === name)!
      const colour = (selector: string, property: 'color' | 'backgroundColor' = 'color') => getComputedStyle(row.querySelector(selector)!)[property]
      return {
        edge: getComputedStyle(row.querySelector('td')!).boxShadow,
        chip: colour('.badge'),
        bar: colour('.bar .fill', 'backgroundColor'),
        pct: colour('.pct'),
        down: colour('.c-down'),
        up: colour('.c-up'),
      }
    }
    const moving = paints('moving')
    expect(moving.edge).toContain(rgb(STATE_DOWN))
    expect([moving.chip, moving.bar, moving.pct, moving.down, moving.up]).toEqual([rgb(STATE_DOWN), rgb(STATE_DOWN), rgb(STATE_DOWN), rgb(STATE_DOWN), rgb(STATE_UP)])

    const held = paints('held')
    expect(held.edge).toContain(rgb(STATE_PAUSED))
    expect([held.chip, held.bar, held.pct]).toEqual([rgb(STATE_PAUSED), rgb(STATE_PAUSED), rgb(STATE_PAUSED)])
    expect([rgb(STATE_DOWN), rgb(STATE_UP)]).not.toContain(held.down)
    expect([rgb(STATE_DOWN), rgb(STATE_UP)]).not.toContain(held.up)

    const gone = paints('gone')
    expect([gone.edge.includes(rgb(STATE_MISSING_EDGE)), gone.chip]).toEqual([true, rgb(STATE_MISSING)])
  })

  describe('in the language of the page', () => {
    afterEach(showEnglish)

    it('words every column, its sort and its row', async () => {
      await showIn('de', de)
      const { screen } = mount({ sortKey: 'size', sortDir: 'asc', torrents: [temporaryAt(`/dl/${HASH}`, { state: 'seeding' })] })
      const c = (await screen).container
      expect([...c.querySelectorAll('thead th button')].map((b) => b.textContent)).toEqual([
        'Name', 'Größe↑', 'Fortschritt', 'Zustand', 'Download', 'Upload', 'Peers', 'Hinzugefügt',
      ])
      expect(c.querySelector('thead .c-size button')?.getAttribute('data-tooltip-content')).toBe('Sortieren nach: Größe')
      expect(c.querySelector('.badge')?.textContent).toBe('Seeden')
      expect(c.querySelector('.pct')?.textContent).toMatch(/^50\s%$/u)
      expect(c.querySelector('.temp')?.getAttribute('aria-label')).toBe('Temporärer Download')
      expect(c.querySelector('.temp')?.getAttribute('data-tooltip-content')).toBe('Kann gelöscht werden, um Platz freizugeben. Öffne die Optionen, um ihn zu behalten.')
    })
  })

  // the table has no line under a row as the cards do, so it is said on the state, with the VPN off as there
  it('says on its state that a download found nobody, with the VPN off', async () => {
    const alone = t({ peers: 0, down: 0, noPeers: true })
    const badge = async (over: Partial<Parameters<typeof TorrentTable>[0]>) => {
      const screen = await mount(over).screen
      const element = screen.container.querySelector('td.c-status .badge')!
      const said = [element.textContent, element.getAttribute('data-tooltip-content')]
      await screen.unmount()
      return said
    }
    expect(await badge({ torrents: [alone], transport: 'direct' })).toEqual(['Downloading', 'No peers found with the VPN off. Still searching.'])
    // behind the relay the state itself turns to Retrying 30 s later
    expect(await badge({ torrents: [alone], transport: 'relay' })).toEqual(['Downloading', null])
    // THE CONTROL: one that has peers, or has not searched for long
    expect(await badge({ torrents: [t({ noPeers: false })], transport: 'direct' })).toEqual(['Downloading', null])
  })

  it('marks rows whose peers lack pieces to finish in both the name cell and state badge', async () => {
    const stuck = t({ unavailable: true })
    const screen = await mount({ torrents: [stuck], transport: 'relay' }).screen
    const mark = screen.container.querySelector('td.name .temp.unavailable')
    expect(mark?.getAttribute('role')).toBe('img')
    expect(mark?.getAttribute('aria-label')).toBe('Peers do not have all the pieces. This torrent cannot finish.')
    expect(mark?.getAttribute('data-tooltip-content')).toBe('Peers do not have all the pieces. This torrent cannot finish.')
    expect(screen.container.querySelector('td.c-status .badge')?.getAttribute('data-tooltip-content')).toBe('Peers do not have all the pieces. This torrent cannot finish.')
    await screen.unmount()

    const normal = await mount({ torrents: [t({ unavailable: false })], transport: 'relay' }).screen
    expect(normal.container.querySelector('td.name .temp.unavailable')).toBeNull()
    expect(normal.container.querySelector('td.c-status .badge')?.getAttribute('data-tooltip-content')).toBeNull()
  })
})
