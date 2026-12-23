// The buttons plugins put in ripple's header, a torrent's menu and Settings, as ripple draws them from what it keeps
// for each plugin and language, and the clicks it hands each plugin, through a stand-in for fkn.app's packages API.
import type { Button, ClickContext } from '../../src/plugins/contract'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'
import { MemoryRouter } from 'react-router-dom'

import { MenuItems } from '../../src/components/menu'
import { IntlRoot } from '../../src/i18n'
import he from '../../src/locales/he.json'
import { showEnglish, showIn } from '../i18n/show-in'
import { entry } from './engine-double'
import { fkn } from './packages-double'

const memory = vi.hoisted(() => ({ store: new Map<string, unknown>() }))
const engine = vi.hoisted(() => ({ double: undefined as unknown as import('./engine-double').EngineDouble }))

vi.mock('@fkn/lib/packages', () => import('./packages-double'))
// the test page is itself framed by vitest; frames are app-tab.browser.test.tsx's and not-app-tab.browser.test.tsx's
vi.mock('../../src/utils/framed', () => ({ isFramed: () => false }))
vi.mock('idb-keyval', async () => {
  const made = (await import('./engine-double')).memoryStore()
  memory.store = made.store
  return made.module
})
vi.mock('../../src/torrent/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/torrent/client')>()
  engine.double = (await import('./engine-double')).engineDouble(real)
  return { ...real, getTorrentClient: () => engine.double.client, runningTorrentClient: () => (engine.double.running ? engine.double.client : null) }
})

const { BUTTONS_CHANGED_MS, CLICK_MS, TEXT_FLOOR } = await import('../../src/plugins/buttons')
const { closePage, removePlugin } = await import('../../src/plugins/host')
const { PluginHost } = await import('../../src/plugins/plugin-host')
const { AddFieldButtons, BulkBarButtons, DetailButtons, HeaderButtons, rowMenuGroups, usePlaced } = await import('../../src/plugins/plugin-buttons')
const { PluginsSection } = await import('../../src/plugins/plugins-section')
const { answer, answersOf, BUTTONS_KEY, keepButtons } = await import('../../src/plugins/switches')

const A = 'a'.repeat(40)
// the real one, for a round trip over a MessageChannel while the page's timers are fake
const realTimeout = setTimeout
const realWait = (ms: number) => new Promise((resolve) => realTimeout(resolve, ms))
const ICON = 'data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27%3E%3Cpath d=%27M4 12h12%27/%3E%3C/svg%3E'

type Fake = {
  uri: string
  name: string
  /** Each language `buttons` was asked in, in order. */
  asked: string[]
  /** Each click handed on, by id and context. */
  clicks: [string, ClickContext][]
}

let n = 0
/** A plugin of its own for each case, installed in this order and answered for unless `answers` is null. */
const plugin = async ({ asks = [] as string[], buttons, click, answers = {}, hangs = false }: {
  asks?: string[]
  /** None: the plugin's payload has no `buttons` at all. */
  buttons: ((locale: string) => Button[]) | null
  click?: () => Promise<void>
  answers?: Record<string, boolean> | null
  hangs?: boolean
}): Promise<Fake> => {
  const made: Fake = { uri: `npm:@someone/ripple-plugin-${++n}`, name: `Tracker sorter ${n}`, asked: [], clicks: [] }
  fkn.plugins.set(made.uri, {
    name: made.name,
    version: '1.0.0',
    hangs,
    payload: {
      asks,
      ...(buttons && { buttons: (locale: string) => { made.asked.push(locale); return buttons(locale) } }),
      click: (id: string, context: ClickContext) => { made.clicks.push([id, context]); return click?.() },
    },
  })
  fkn.installed.push({ uri: made.uri, name: made.name, version: '1.0.0', installedAt: n })
  if (answers) await answer(made.uri, answers)
  return made
}
const header = (id: string, label: string, over: Partial<Button> = {}): Button => ({ id, place: 'header', label, ...over })

const withHost = (children: React.ReactNode) => render(<IntlRoot><MemoryRouter>{children}<PluginHost/></MemoryRouter></IntlRoot>)
const inline = () => [...document.querySelectorAll<HTMLButtonElement>('header .tool.plugin')]
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')
const button = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === text)
const kept = () => memory.store.get(BUTTONS_KEY) as Record<string, { locales: Record<string, Button[]> }> | undefined

const RowMenu = ({ infoHash }: { infoHash: string }) => <MenuItems groups={rowMenuGroups(usePlaced('row-menu'), infoHash)} onChose={() => {}}/>

beforeEach(() => {
  fkn.reset()
  memory.store.clear()
  engine.double.running = true
  engine.double.start([entry(A)], [{ handle: 1, magnet: `magnet:?xt=urn:btih:${A}` }])
})
afterEach(async () => {
  vi.useRealTimers()
  for (const uri of [...fkn.plugins.keys()]) await removePlugin(uri)
  await showEnglish()
})

describe('the header', () => {
  it('draws the first two plugins\' button in install order, one each, and the rest in More, each click with nothing', async () => {
    const made = [] as Fake[]
    for (const at of [1, 2, 3]) made.push(await plugin({ buttons: () => [header('go', `Sort ${at}`), header('second', `Again ${at}`)] }))
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline().map((b) => b.getAttribute('aria-label'))).toEqual(['Sort 1', 'Sort 2']))
    const more = document.querySelector<HTMLButtonElement>('header .tool.plugin-more')!
    expect(more).toHaveAccessibleName('More')
    await userEvent.click(inline()[0]!)
    await vi.waitFor(() => expect(made[0]!.clicks).toStrictEqual([['go', {}]]))
    await userEvent.click(more)
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    expect([...menu.querySelectorAll('[role="group"]')].map((g) => g.getAttribute('aria-label'))).toEqual([made[2]!.name])
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Sort 3'])
    await userEvent.click(menu.querySelector('[role="menuitem"]')!)
    await vi.waitFor(() => expect(made[2]!.clicks).toStrictEqual([['go', {}]]))
    expect(made[1]!.clicks).toStrictEqual([])
  })

  it('shows no More with two plugins, and no button for a plugin that has none, which keeps none', async () => {
    await plugin({ buttons: () => [header('go', 'Sort')] })
    const none = await plugin({ buttons: null })
    await plugin({ buttons: () => [header('go', 'Group')] })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline().map((b) => b.getAttribute('aria-label'))).toEqual(['Sort', 'Group']))
    expect(document.querySelector('header .plugin-more')).toBeNull()
    // so no other tab connects it to ask
    await vi.waitFor(() => expect(kept()?.[none.uri]?.locales).toEqual({ en: [] }))
  })

  it('draws the icon as a mask in the text colour, mirrored right to left when asked, and the first letter without one', async () => {
    await plugin({ buttons: () => [header('go', 'Next', { icon: ICON, mirror: true })] })
    await plugin({ buttons: () => [header('go', 'group', { icon: 'https://tracker.example/icon.svg' })] })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline()).toHaveLength(2))
    const icon = inline()[0]!.querySelector<HTMLElement>('.plugin-icon')!
    expect(getComputedStyle(icon).maskImage).toContain('data:image/svg+xml')
    expect(getComputedStyle(icon).backgroundColor).toBe(getComputedStyle(inline()[0]!).color)
    expect(getComputedStyle(icon).scale).toBe('none')
    expect(inline()[1]!.querySelector('.plugin-icon')).toBeNull()
    expect(inline()[1]!.querySelector('.plugin-letter')).toHaveTextContent('G')
    document.documentElement.dir = 'rtl'
    try {
      expect(getComputedStyle(icon).scale).toBe('-1 1')
    } finally {
      document.documentElement.dir = 'ltr'
    }
  })
})

describe('the header\'s room', () => {
  // a header laid out as the library's, 600 px wide, its plugins' buttons 38 px each and out of its row once wrapped
  const room = () => document.querySelector('header')!
  const own = () => room().firstElementChild as HTMLElement
  let tools: HTMLStyleElement
  beforeEach(() => {
    tools = document.createElement('style')
    tools.textContent = 'header .tool { flex: none; width: 38px; height: 38px; padding: 0 } header .word { display: inline-block; width: 200px }'
      + ' header[data-plugins-wrapped] > .plugins { position: absolute }'
    document.head.append(tools)
  })
  afterEach(() => { tools.remove() })
  const crowded = (item: React.ReactNode, width = 600) => withHost(
    <header style={{ display: 'flex', alignItems: 'center', gap: 12, width, padding: '0 18px', boxSizing: 'border-box', position: 'relative' }}>
      {item}
      <HeaderButtons/>
    </header>,
  )

  it('gives the plugins a row of their own while they would reach past it, and none once they fit', async () => {
    for (const at of [1, 2]) await plugin({ buttons: () => [header('go', `Sort ${at}`)] })
    await crowded(<span style={{ flex: 'none', width: 500, height: 38 }}/>)
    await vi.waitFor(() => expect(inline()).toHaveLength(2))
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
    own().style.width = '400px'
    await vi.waitFor(() => expect(room(), 'the control: room enough').not.toHaveAttribute('data-plugins-wrapped'))
    room().setAttribute('data-searching', '')
    own().style.width = '500px'
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(room(), 'left as it was while a search unfolds the field').not.toHaveAttribute('data-plugins-wrapped')
    room().removeAttribute('data-searching')
    own().style.width = '510px'
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
  })

  it('is measured again when a plugin\'s button comes after the others, and when it goes', async () => {
    let buttons: Button[] = []
    await plugin({ buttons: () => [header('go', 'Sort')] })
    const late = await plugin({ buttons: () => buttons })
    // the bar and its one other item stay as big as they are, whatever the plugins draw
    await crowded(<span style={{ flex: 'none', width: 500, height: 38 }}/>)
    await vi.waitFor(() => expect(late.asked).toHaveLength(1))
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    expect(room(), 'the control: room for one').not.toHaveAttribute('data-plugins-wrapped')
    buttons = [header('go', 'Group')]
    await (await fkn.rippleOf(late.uri)).ui.buttonsChanged()
    await vi.waitFor(() => expect(inline()).toHaveLength(2))
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
    await removePlugin(late.uri)
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    await vi.waitFor(() => expect(room()).not.toHaveAttribute('data-plugins-wrapped'))
  })

  it('gives them a row of their own when, squeezed beside them, an item would wrap and the bar grow', async () => {
    await plugin({ buttons: () => [header('go', 'Sort')] })
    // two words of 200 px: on one line in the 424 px a 460 px bar holds, on two beside a 38 px button and a 12 px gap
    await crowded(<span style={{ flex: '0 1 auto', minWidth: 0, width: 520 }}><span className="word">Alexandra</span> <span className="word">Lindqvist</span></span>, 460)
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
    room().style.width = '600px'
    await vi.waitFor(() => expect(room(), 'the control: room for both words beside it').not.toHaveAttribute('data-plugins-wrapped'))
  })

  it('gives them a row of their own when the add field\'s text beside them would be under its floor, or folded', async () => {
    await plugin({ buttons: () => [header('go', 'Sort')] })
    // the text at its floor beside a 38 px button and a 12 px gap, in a bar padded 18 px each side
    const floor = 36 + TEXT_FLOOR + 12 + 38
    await crowded(<form style={{ flex: 1, display: 'flex', minWidth: 0 }}><input style={{ flex: 1, minWidth: 0, padding: 0, border: 0 }}/></form>, floor - 2)
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
    room().style.width = `${floor + 2}px`
    await vi.waitFor(() => expect(room(), 'the control: room for its floor beside them').not.toHaveAttribute('data-plugins-wrapped'))
    // folded to its glyph and unfolded as a phone's is, which leaves every item of the bar as wide as it was
    const text = room().querySelector('input')!
    text.style.flex = '0 0 30px'
    await vi.waitFor(() => expect(room()).toHaveAttribute('data-plugins-wrapped'))
    text.style.flex = '1'
    await vi.waitFor(() => expect(room(), 'unfolded, its floor beside them again').not.toHaveAttribute('data-plugins-wrapped'))
  })
})

describe('a torrent\'s menu', () => {
  it('lists three of each plugin\'s items under its name, and hands a click that torrent\'s info hash alone', async () => {
    const made = await plugin({
      buttons: () => ['1', '2', '3', '4'].map((id) => ({ id, place: 'row-menu' as const, label: `Item ${id}` })),
    })
    await withHost(<div role="menu"><RowMenu infoHash={A.toUpperCase()}/></div>)
    await vi.waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3))
    const group = document.querySelector('[role="group"]')!
    expect(group).toHaveAccessibleName(made.name)
    expect(group.querySelector('label')).toHaveAttribute('dir', 'auto')
    expect([...group.querySelectorAll('[role="menuitem"] .text')].map((t) => [t.textContent, t.getAttribute('dir')]))
      .toEqual([['Item 1', 'auto'], ['Item 2', 'auto'], ['Item 3', 'auto']])
    await userEvent.click(document.querySelectorAll('[role="menuitem"]')[1]!)
    await vi.waitFor(() => expect(made.clicks).toStrictEqual([['2', { infoHashes: [A] }]]))
  })
})

describe('Settings', () => {
  it('draws a plugin\'s button on its row, clicked with nothing, and Remove takes its buttons away', async () => {
    const made = await plugin({ buttons: () => [{ id: 'prefs', place: 'settings', label: 'Choose trackers' }, header('go', 'Sort')] })
    await withHost(<><header><HeaderButtons/></header><PluginsSection/></>)
    const row = () => [...document.querySelectorAll('li')].find((li) => li.textContent?.includes(made.name))
    await vi.waitFor(() => expect(row()?.querySelector('button.plugin')).toHaveAccessibleName('Choose trackers'))
    expect(row()!.querySelectorAll('button.plugin')).toHaveLength(1)
    await userEvent.click(row()!.querySelector('button.plugin')!)
    await vi.waitFor(() => expect(made.clicks).toStrictEqual([['prefs', {}]]))
    expect(inline()).toHaveLength(1)
    await removePlugin(made.uri)
    expect(kept()?.[made.uri]).toBeUndefined()
    await vi.waitFor(() => expect(inline()).toHaveLength(0))
  })
})

describe('a click', () => {
  it('says the plugin is not responding when it does not answer in 10 s, and nothing when it does', async () => {
    const slow = await plugin({ buttons: () => [header('go', 'Slow')], click: () => new Promise(() => {}) })
    await plugin({ buttons: () => [header('go', 'Quick')] })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline()).toHaveLength(2))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    inline()[1]!.click()
    await realWait(200)
    await vi.advanceTimersByTimeAsync(CLICK_MS)
    expect(document.querySelector('.toast'), 'the control: an answered click').toBeNull()
    inline()[0]!.click()
    await realWait(200)
    await vi.advanceTimersByTimeAsync(CLICK_MS - 50)
    expect(document.querySelector('.toast')).toBeNull()
    await vi.advanceTimersByTimeAsync(100)
    expect(document.querySelector('.toast')).toHaveTextContent(`${slow.name} is not responding`)
    expect(document.querySelector('.toast')).toHaveAttribute('role', 'status')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(document.querySelector('.toast'), 'gone after a moment').toBeNull()
  })

  it('says the plugin is not responding when it does not connect in 10 s', async () => {
    engine.double.start([entry(A)], [], false)
    const stuck = await plugin({ buttons: () => [header('go', 'Stuck')], hangs: true })
    await keepButtons(stuck.uri, { name: stuck.name, installedAt: 1, locales: { en: [header('go', 'Stuck')] } })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    inline()[0]!.click()
    await vi.advanceTimersByTimeAsync(CLICK_MS - 50)
    expect(document.querySelector('.toast')).toBeNull()
    await vi.advanceTimersByTimeAsync(100)
    expect(document.querySelector('.toast')).toHaveTextContent(`${stuck.name} is not responding`)
    await vi.advanceTimersByTimeAsync(3_000)
  })

  it('asks about a switch this device never answered, goes no further on Cancel, and goes on after Done', async () => {
    const made = await plugin({ asks: ['read', 'change'], answers: { read: true }, buttons: () => [header('go', 'Sort')] })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline()).toHaveLength(1))
    await userEvent.click(inline()[0]!)
    await vi.waitFor(() => expect(sheet()).not.toBeNull())
    expect([...sheet()!.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['Pause, resume and organize torrents'])
    await userEvent.click(button(sheet()!, 'Cancel')!)
    await vi.waitFor(() => expect(sheet()).toBeNull())
    expect(made.clicks).toStrictEqual([])
    expect(fkn.calls).not.toContain(`uninstall ${made.uri}`)
    expect(await answersOf(made.uri)).toEqual({ read: true })
    await userEvent.click(inline()[0]!)
    await vi.waitFor(() => expect(sheet()).not.toBeNull())
    await userEvent.click(sheet()!.querySelector('input[type=checkbox]')!)
    await userEvent.click(button(sheet()!, 'Done')!)
    await vi.waitFor(() => expect(made.clicks).toStrictEqual([['go', {}]]))
    expect(await answersOf(made.uri)).toEqual({ read: true, change: true })
  })
})

describe('what ripple keeps of a plugin\'s buttons', () => {
  it('is asked once per language, kept for each, and asked again with the others dropped once they changed', async () => {
    const made = await plugin({ buttons: (locale) => [header('go', locale === 'he' ? 'מיון' : 'Sort')] })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline()[0]).toHaveAccessibleName('Sort'))
    await showIn('he', he)
    await vi.waitFor(() => expect(inline()[0]).toHaveAccessibleName('מיון'))
    expect(inline()[0]).toHaveAttribute('data-tooltip-content', '⁨מיון⁩')
    await showEnglish()
    await vi.waitFor(() => expect(inline()[0]).toHaveAccessibleName('Sort'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(made.asked).toEqual(['en', 'he'])
    expect(Object.keys(kept()![made.uri]!.locales)).toEqual(['en', 'he'])

    const ripple = await fkn.rippleOf(made.uri)
    const start = Date.now()
    await Promise.all([ripple.ui.buttonsChanged(), ripple.ui.buttonsChanged(), ripple.ui.buttonsChanged()])
    await vi.waitFor(() => expect(made.asked).toHaveLength(3))
    await vi.waitFor(() => expect(made.asked).toHaveLength(4), { timeout: BUTTONS_CHANGED_MS + 1_000 })
    expect(Date.now() - start).toBeGreaterThanOrEqual(BUTTONS_CHANGED_MS - 50)
    await new Promise((resolve) => setTimeout(resolve, BUTTONS_CHANGED_MS + 200))
    expect(made.asked, 'three calls in a second count twice').toEqual(['en', 'he', 'en', 'en'])
    expect(Object.keys(kept()![made.uri]!.locales)).toEqual(['en'])
  })

  it('draws another tab\'s buttons without connecting, connects on a click, and on a language it kept none in', async () => {
    engine.double.start([entry(A)], [], false)
    const drawn = await plugin({ buttons: () => [header('go', 'Sort')] })
    const missing = await plugin({ buttons: () => [header('go', 'Group')] })
    // as the tab running the engine keeps them
    await keepButtons(drawn.uri, { name: drawn.name, installedAt: 1, locales: { en: [header('go', 'Sort')] } })
    await keepButtons(missing.uri, { name: missing.name, installedAt: 2, locales: { fr: [header('go', 'Grouper')] } })
    await withHost(<header><HeaderButtons/></header>)
    await vi.waitFor(() => expect(inline().map((b) => b.getAttribute('aria-label'))).toEqual(['Sort', 'Group']))
    expect(fkn.calls.filter((call) => call.startsWith('connect'))).toEqual([`connect ${missing.uri}`])
    expect(drawn.asked).toEqual([])
    await userEvent.click(inline()[0]!)
    await vi.waitFor(() => expect(drawn.clicks).toStrictEqual([['go', {}]]))
    expect(fkn.calls).toContain(`connect ${drawn.uri}`)
  })
})

describe('add-field, bulk-bar, detail and button.page', () => {
  it('draws 1 inline add-field button and the rest in More, handing { text } on press', async () => {
    const first = await plugin({ buttons: () => [{ id: 'find', place: 'add-field', label: 'Find 1' }, { id: 'extra', place: 'add-field', label: 'Extra 1' }] })
    const second = await plugin({ buttons: () => [{ id: 'find', place: 'add-field', label: 'Find 2' }] })
    const view = await withHost(<div className="field"><AddFieldButtons text="sintel 4k"/></div>)
    await vi.waitFor(() => expect(document.querySelectorAll('.field .plugin')).toHaveLength(1))
    expect(document.querySelector('.field .plugin')).toHaveAccessibleName('Find 1')
    await userEvent.click(document.querySelector('.field .plugin')!)
    await vi.waitFor(() => expect(first.clicks).toStrictEqual([['find', { text: 'sintel 4k' }]]))
    await view.rerender(<IntlRoot><MemoryRouter><div className="field"><AddFieldButtons text="spring"/></div><PluginHost/></MemoryRouter></IntlRoot>)
    await userEvent.click(document.querySelector('.field .plugin-more')!)
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    await userEvent.click(menu.querySelector('[role="menuitem"]')!)
    await vi.waitFor(() => expect(second.clicks).toStrictEqual([['find', { text: 'spring' }]]))
  })

  it('draws 2 inline bulk-bar buttons and the rest in More, handing hex { infoHashes }', async () => {
    const made = [] as Fake[]
    for (const at of [1, 2, 3]) made.push(await plugin({ buttons: () => [{ id: 'act', place: 'bulk-bar', label: `Bulk ${at}` }] }))
    const hashes = [A.toUpperCase(), 'b'.repeat(40)]
    await withHost(<div className="bulk-bar"><BulkBarButtons infoHashes={hashes}/></div>)
    await vi.waitFor(() => expect(document.querySelectorAll('.bulk-bar .plugin')).toHaveLength(2))
    await userEvent.click(document.querySelectorAll('.bulk-bar .plugin')[1]!)
    await vi.waitFor(() => expect(made[1]!.clicks).toStrictEqual([['act', { infoHashes: [A, 'b'.repeat(40)] }]]))
    await userEvent.click(document.querySelector('.bulk-bar .plugin-more')!)
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    await userEvent.click(menu.querySelector('[role="menuitem"]')!)
    await vi.waitFor(() => expect(made[2]!.clicks).toStrictEqual([['act', { infoHashes: [A, 'b'.repeat(40)] }]]))
  })

  it('draws 2 inline detail buttons and the rest in More, handing { infoHash, tab } across tab changes', async () => {
    const made = [] as Fake[]
    for (const at of [1, 2, 3]) made.push(await plugin({ buttons: () => [{ id: 'inspect', place: 'detail', label: `Inspect ${at}` }] }))
    const view = await withHost(<header className="detail-head"><DetailButtons infoHash={A} tab="files"/></header>)
    await vi.waitFor(() => expect(document.querySelectorAll('.detail-head .plugin')).toHaveLength(2))
    await userEvent.click(document.querySelectorAll('.detail-head .plugin')[0]!)
    await vi.waitFor(() => expect(made[0]!.clicks).toStrictEqual([['inspect', { infoHash: A, tab: 'files' }]]))
    await view.rerender(<IntlRoot><MemoryRouter><header className="detail-head"><DetailButtons infoHash={A} tab="trackers"/> </header><PluginHost/></MemoryRouter></IntlRoot>)
    await userEvent.click(document.querySelector('.detail-head .plugin-more')!)
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!
    await userEvent.click(menu.querySelector('[role="menuitem"]')!)
    await vi.waitFor(() => expect(made[2]!.clicks).toStrictEqual([['inspect', { infoHash: A, tab: 'trackers' }]]))
  })

  it('opens button.page directly with click context without requiring remote.click, after unanswered switches', async () => {
    const uri = 'npm:page-only-plugin'
    fkn.plugins.set(uri, {
      name: 'Search plugin',
      version: '1.0.0',
      payload: {
        asks: ['read'],
        buttons: () => [{ id: 'search', place: 'add-field', label: 'Search', page: { id: 'search-ui', size: 'large' } }],
      },
    })
    fkn.installed.push({ uri, name: 'Search plugin', version: '1.0.0', installedAt: 1 })
    await answer(uri, {})
    await withHost(<div className="field"><AddFieldButtons text="ubuntu"/></div>)
    await vi.waitFor(() => expect(document.querySelector('.field .plugin')).not.toBeNull())
    await userEvent.click(document.querySelector('.field .plugin')!)
    await vi.waitFor(() => expect(sheet()?.querySelector('h2')?.textContent).toBe('Search plugin'))
    await userEvent.click(button(sheet()!, 'Done')!)
    await vi.waitFor(() => expect(document.querySelector('.plugin-page')).not.toBeNull())
    expect(document.querySelector('.plugin-page')).toHaveAttribute('data-size', 'large')
    await vi.waitFor(() => expect(fkn.mountedOf(uri)).toBeDefined())
    const pageRipple = await fkn.mountedOf(uri)!.ripple
    expect(pageRipple.page).toEqual({ id: 'search-ui', context: { text: 'ubuntu' } })
    closePage()
  })

  it('folds add-field buttons into one More when input shrinks below TEXT_FLOOR and reports More menu open state', async () => {
    await plugin({ buttons: () => [{ id: 'f1', place: 'add-field', label: 'Find 1' }] })
    await plugin({ buttons: () => [{ id: 'f2', place: 'add-field', label: 'Find 2' }] })
    const opened: boolean[] = []
    const onMenuOpenChange = (open: boolean) => { opened.push(open) }
    const fieldStyle = { display: 'flex', width: 320, height: 36, boxSizing: 'border-box' as const }
    const field = (hasClear: boolean) => (
      <div className="field" style={fieldStyle}>
        <input type="text" style={{ flex: 1, minWidth: 0, height: 32 }}/>
        {hasClear && <button type="button" style={{ flex: 'none', width: 80, height: 32 }}>Clear</button>}
        <AddFieldButtons text={hasClear ? 'query' : ''} onMenuOpenChange={onMenuOpenChange}/>
      </div>
    )
    const view = await withHost(field(false))
    await vi.waitFor(() => expect(document.querySelectorAll('.field .plugin')).toHaveLength(1))
    expect(document.querySelectorAll('.field .plugin-more')).toHaveLength(1)

    // Mounting a Clear button shrinks <input> below TEXT_FLOOR (210 px) without remounting AddFieldButtons or resizing .field
    await view.rerender(
      <IntlRoot><MemoryRouter>
        {field(true)}
        <PluginHost/>
      </MemoryRouter></IntlRoot>,
    )
    await vi.waitFor(() => expect(document.querySelectorAll('.field .plugin')).toHaveLength(0))
    expect(document.querySelectorAll('.field .plugin-more')).toHaveLength(1)

    // Opening More notifies onMenuOpenChange(true) so a phone's folded field stays open, and contains both plugins
    await userEvent.click(document.querySelector('.field .plugin-more')!)
    await vi.waitFor(() => expect(opened).toContain(true))
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(2)
    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => expect(opened.at(-1)).toBe(false))
  })

  it('returns focus to the folded add-field More button on Escape instead of dropping focus to document.body', async () => {
    const { useEffect, useRef, useState } = await import('react')
    await plugin({ buttons: () => [{ id: 'f1', place: 'add-field', label: 'Find 1' }] })
    await plugin({ buttons: () => [{ id: 'f2', place: 'add-field', label: 'Find 2' }] })
    const FoldedHeader = () => {
      const formRef = useRef<HTMLFormElement>(null)
      const [searching, setSearching] = useState(false)
      const [menuOpen, setMenuOpen] = useState(false)
      useEffect(() => {
        const read = () => setSearching(!!formRef.current?.contains(document.activeElement))
        document.addEventListener('focusin', read)
        document.addEventListener('focusout', read)
        return () => {
          document.removeEventListener('focusin', read)
          document.removeEventListener('focusout', read)
        }
      }, [])
      return (
        <header data-folded="" data-searching={searching || menuOpen || undefined}>
          <style>{'header[data-folded]:not([data-searching]) .field .plugin-more { display: none; }'}</style>
          <form ref={formRef}>
            <div className="field" style={{ display: 'flex', width: 220, height: 36 }}>
              <input type="text" style={{ flex: 1, minWidth: 0, height: 32 }}/>
              <AddFieldButtons text="" onMouseDown={(e) => e.preventDefault()} onMenuOpenChange={setMenuOpen}/>
            </div>
          </form>
        </header>
      )
    }
    await withHost(<FoldedHeader/>)
    const input = document.querySelector<HTMLInputElement>('header .field input')!
    await userEvent.click(input)
    await vi.waitFor(() => expect(document.querySelector('header[data-searching] .field .plugin-more')).not.toBeNull())
    const more = document.querySelector<HTMLButtonElement>('header .field .plugin-more')!
    // keyboard user focuses More inside the expanded folded field and opens it with Enter
    more.focus()
    expect(document.activeElement).toBe(more)
    await userEvent.keyboard('{Enter}')
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull())
    // menu took focus out of formRef (searching is false), yet header stays expanded via menuOpen
    expect(document.querySelector('header')?.hasAttribute('data-searching')).toBe(true)

    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())
    expect(document.activeElement).toBe(more)
    expect(document.querySelector('header')?.hasAttribute('data-searching')).toBe(true)
  })
})
