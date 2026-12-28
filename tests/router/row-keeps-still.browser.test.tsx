import type { Catalogue } from '../../src/i18n'
import type { Torrent } from '../../src/torrent/types'

import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { IntlRoot } from '../../src/i18n'
import { TorrentRow } from '../../src/router/torrent-cards'
import { style } from '../../src/router/home-style'
import { showEnglish, showIn } from '../i18n/show-in'

vi.mock('../../src/torrent/use-thumbnails', () => ({ useThumbnail: () => null }))

const CATALOGUES = import.meta.glob<Catalogue>('../../src/locales/*.json', { import: 'default', eager: true })
const WIDTHS = [320, 360, 375, 390, 411, 430, 460, 500, 600, 700, 720, 760, 800, 900, 1280]

/** What a download goes through by itself, the first four within two seconds of its add. */
const LIFE: Partial<Torrent>[] = [
  { state: 'queued' },
  { state: 'checking', progress: 0.5 },
  { state: 'downloading', peers: 1 },
  { state: 'downloading', peers: 27, down: 2_100_000, downloaded: 30_000_000, progress: 0.231, eta: '47s' },
  { state: 'downloading', peers: 999, down: 999.9e6, up: 999.9e6, downloaded: 129_000_000, progress: 0.9996, eta: '59m 59s' },
  { state: 'paused', downloaded: 30_000_000, progress: 0.231 },
]
const row = (over: Partial<Torrent>, id: number): Torrent => ({
  id: String(id), infoHash: `${id}`.padStart(40, 'a'), magnet: 'magnet:?xt=urn:btih:abc', name: 'Sintel', size: 129_300_000, downloaded: 0, progress: 0, state: 'queued',
  down: 0, up: 0, peers: 0, seeds: 0, eta: '-', flags: 0, queuePosition: -1, stats: null, addedAt: 1_000,
  files: [{ name: 'Sintel/Sintel.mp4', size: 129_300_000, index: 0 }], ...over,
})
const noop = () => {}
const handlers = { onToggle: noop, onSave: noop, onSaveZip: noop, onStart: noop, onOptions: noop, onSelect: noop, onPick: noop, selected: false, checked: false, savedToUserStorage: false }

afterEach(async () => { await showEnglish(); await page.viewport(1280, 720) })

it('leaves the same space for the peer count across plural forms', async () => {
  const counts = [0, 1, 2, 3, 11, 100, 101, 102, 103, 111, 999]
  for (const [path, words] of Object.entries(CATALOGUES)) {
    const language = path.replace(/.*\/|\.json/g, '')
    await showIn(language, words)
    const screen = await render(
      <IntlRoot><MemoryRouter><div css={style}><main>
        {counts.map((peers) => <TorrentRow key={peers} t={row({ peers }, peers)} {...handlers}/>)}
      </main></div></MemoryRouter></IntlRoot>,
    )
    const labels = [...screen.container.querySelectorAll('.meta .peers')]
    expect(labels).toHaveLength(counts.length)
    const widths = labels.map((label) => label.getBoundingClientRect().width)
    expect.soft(new Set(widths).size, `${language} widths ${widths.join(', ')}`).toBe(1)
    await screen.unmount()
  }
}, 60_000)

// A finger lands where the eye saw the button a moment before. On a phone 7 of 321 presses on Watch, made right after an add,
// opened the details: "Queued" had become "Downloading", and the buttons had gone to the next line (2026-12-24).
it('a row keeps its buttons where they are while its download starts and goes on, in every language and width', async () => {
  const moved: string[] = []
  for (const [language, words] of [['en', undefined] as const, ...Object.entries(CATALOGUES).map(([path, words]) => [path.replace(/.*\/|\.json/g, ''), words] as const)]) {
    await (words ? showIn(language, words) : showEnglish())
    const rows = [false, true].map((ephemeral) => LIFE.map((over, i) => row({ ...over, ephemeral }, i + (ephemeral ? LIFE.length : 0))))
    const screen = await render(
      <IntlRoot><MemoryRouter><div css={style}><main>
        {rows.flat().map((t) => <TorrentRow key={t.id} t={t} rates={{ down: [0, 1], up: [0, 1] }} {...handlers}/>)}
      </main></div></MemoryRouter></IntlRoot>,
    )
    for (const width of WIDTHS) {
      await page.viewport(width, 900)
      const places = [...screen.container.querySelectorAll('.torrent')].map((one) => {
        const { left, top, height } = one.getBoundingClientRect()
        const buttons = [...one.querySelectorAll('.actions > *')].map((button) => button.getBoundingClientRect()).map((at) => `${Math.round(at.left - left)},${Math.round(at.top - top)}`)
        return `${buttons.join(' ')} of ${Math.round(height)}`
      })
      for (const kind of [places.slice(0, LIFE.length), places.slice(LIFE.length)]) {
        expect(kind[0]!.split(' ').length, 'a row has no three buttons').toBe(5)
        if (new Set(kind).size > 1) moved.push(`${language} at ${width}: ${kind.join(' | ')}`)
      }
    }
    await screen.unmount()
  }
  expect(moved).toEqual([])
}, 120_000)

// At 768 px, an iPad's width, the badge and the buttons beside them left them 130 px: this name took five lines, the figures four
it('a row has room for its name and its figures at every width of a tablet, in every language', async () => {
  const squeezed: string[] = []
  const lines = (boxes: Iterable<DOMRect>) => new Set([...boxes].filter((at) => at.width > 1).map((at) => Math.round(at.top / 8))).size
  for (const [path, words] of [['English', null] as const, ...Object.entries(CATALOGUES)]) {
    await (words ? showIn(path.replace(/.*\/|\.json/g, ''), words) : showEnglish())
    const t = row({ ...LIFE[4]!, name: 'Orbital.Gardeners.S01.1080p.WEB-DL.DDP5.1.H.264' }, 1)
    const screen = await render(
      <IntlRoot><MemoryRouter><div css={style}><main><TorrentRow t={t} rates={{ down: [0, 1], up: [0, 1] }} {...handlers}/></main></div></MemoryRouter></IntlRoot>,
    )
    for (const width of [701, 744, 768, 820, 900, 1000, 1001, 1024, 1180]) {
      await page.viewport(width, 900)
      const text = document.createRange()
      text.selectNodeContents(screen.container.querySelector('.title strong')!)
      const name = lines(text.getClientRects())
      // by its boxes: an arrow out of a fallback font stands higher than the figure beside it
      const figures = lines([...screen.container.querySelectorAll('.meta > *')].map((figure) => figure.getBoundingClientRect()))
      if (name > 2 || figures > 3) squeezed.push(`${path} at ${width}: ${name} and ${figures} lines`)
    }
    await screen.unmount()
  }
  expect(squeezed).toEqual([])
}, 60_000)
