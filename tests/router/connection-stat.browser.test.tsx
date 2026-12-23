import type { Account, AccountInfo } from '../../src/torrent/use-account'
import type { InboundNow } from '../../src/torrent/inbound'
import type { Reachability } from '../../src/torrent/client'

import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from '@vitest/browser/context'

import { IntlRoot } from '../../src/i18n'

const fkn = vi.hoisted(() => ({ connect: vi.fn(async () => false) }))
vi.mock('@fkn/lib', async (importOriginal) => ({ ...(await importOriginal<typeof import('@fkn/lib')>()), connect: fkn.connect }))

/**
 * The inbound stat, and specifically its tolerance of an engine older than itself.
 *
 * A deploy is not atomic and a browser tab is not a single version. The page can be the new build
 * while the engine chunk behind it is the one the service worker already had, and `engine-share`
 * hands a tab state produced by whichever OTHER tab owns the engine, which during a rollout is
 * routinely the old one. So this component receives a `Reachability` from a version it was not
 * compiled against, and has to render anyway.
 *
 * It did not. `listeners.some(...)` on a pre-0.3.13 payload threw
 * `Cannot read properties of undefined (reading 'some')`, and because a stat strip is rendered
 * inside the route, that took the entire page down to React Router's error screen. Caught on
 * torrent.fkn.app immediately after the deploy on 2026-08-16.
 */

const legacy = (over: Partial<Reachability> = {}) => ({
  // exactly the shape an engine before 0.3.13 sends: no `listeners`, no `portOpen`
  listening: { tcp: '0.0.0.0:41337' },
  listenFailed: [],
  inbound: 3,
  inboundByTransport: { utp: 2, tcp: 1 },
  lastInbound: null,
  port: 41337,
  ...over,
}) as Reachability

const current = (over: Partial<Reachability> = {}): Reachability => ({
  ...legacy(),
  listeners: [{ transport: 'udp', port: 41337, up: true, healing: false, attempts: 0 }],
  portOpen: true,
  ...over,
})

/**
 * `inboundNow` is what the strip COUNTS, and it comes from the worker rather than from the engine's
 * `Reachability`: everything on that type is a running total since the session started.
 *
 * Omitting it is the older-engine case and has to render, which is why the prop is optional.
 */
const mount = async (reachable: Reachability | null, inboundNow?: InboundNow, account?: Pick<Account, 'ready' | 'info'>) => {
  const { ConnectionStat } = await import('../../src/router/header-stats')
  return render(<IntlRoot><ConnectionStat reachable={reachable} inboundNow={inboundNow} account={account}/></IntlRoot>)
}

const live = (byTransport: Record<string, number>): InboundNow => ({
  total: Object.values(byTransport).reduce((sum, n) => sum + n, 0),
  byTransport,
})

const text = (screen: Awaited<ReturnType<typeof mount>>) =>
  screen.container.querySelector('.stat strong')?.textContent

describe('the inbound stat', () => {
  describe('against an engine that predates it', () => {
    it('renders instead of throwing', async () => {
      const screen = await mount(legacy())
      expect(screen.container.querySelector('.stat')).not.toBeNull()
    })

    /**
     * `portOpen` defaults to true, not false. An old engine cannot tell us whether the port is
     * still held, and reporting "closed" would be inventing a fault out of a missing field, which
     * is the same sin as the stale readout this whole feature was built to remove.
     */
    it('does not invent a fault out of a field the engine never sent', async () => {
      const screen = await mount(legacy())
      expect(text(screen)).not.toContain('closed')
      expect(text(screen)).not.toContain('reconnecting')
      expect(text(screen)).toContain(':41337')
    })

    it('still shows a listen failure, which every version has always sent', async () => {
      const screen = await mount(legacy({ listenFailed: ['listening on 0.0.0.0:41337 failed: nope'] }))
      expect(text(screen)).toBe('Failed')
    })
  })

  describe('against a current engine', () => {
    it('names the port and who is connected in through it right now', async () => {
      const screen = await mount(current(), live({ tcp: 2, utp: 1 }))
      expect(text(screen)).toBe(':41337 · 2 tcp · 1 utp')
    })

    /**
     * THE BUG THIS READOUT KEPT CAUSING. `reachable.inbound` is every connection accepted since the
     * session started, and it was read as a live peer count and reported twice: once as
     * `69 tcp · 19 utp` beside a torrent with one peer, and again as `3 tcp` after a unit was
     * appended. The label counts the live figure now, so a session with a long history and nobody
     * on it says so.
     */
    it('shows no count when nobody is connected in, however long the history is', async () => {
      const screen = await mount(current({ inbound: 91, inboundByTransport: { tcp: 72, utp: 19 } }), live({}))
      expect(text(screen)).toBe(':41337')
    })

    it('ignores the running total entirely when counting', async () => {
      const screen = await mount(current({ inbound: 91, inboundByTransport: { tcp: 72, utp: 19 } }), live({ tcp: 1 }))
      expect(text(screen)).toBe(':41337 · 1 tcp')
    })

    /**
     * The split itself must stay: which of uTP and TCP is getting through is the whole point of this
     * readout, and it was moved to the tooltip once and had to be moved back.
     */
    it('keeps the transport split, which is what the readout is for', async () => {
      const screen = await mount(current(), live({ tcp: 1, utp: 2 }))
      expect(text(screen)).toContain('2 utp')
      expect(text(screen)).toContain('1 tcp')
    })

    /**
     * The label carries no explanation, so the TOOLTIP is the only place a reader can learn that
     * these are totals rather than current peers. That makes the next test load bearing rather than
     * decorative: without it this readout is a number anybody would misread, which is what happened
     * twice.
     */
    it('keeps the label to the numbers, with no unit words on the strip', async () => {
      const screen = await mount(current(), live({ tcp: 1 }))
      expect(text(screen)).not.toMatch(/dialled/)
      expect(text(screen)).toMatch(/^:41337 /)
    })

    /**
     * The tooltip carries both facts, because they are different questions and only one of them is a
     * reason to go looking at a router. Nobody connected right now is ordinary; nothing ever having
     * reached the port is not.
     */
    it('says in the tooltip how many are connected in now', async () => {
      const screen = await mount(current(), live({ tcp: 2, utp: 1 }))
      const title = screen.container.querySelector('.stat')?.getAttribute('data-tooltip-content') ?? ''
      expect(title).toMatch(/3 peers connected in on port 41337/)
      expect(title).toMatch(/2 tcp · 1 utp/)
    })

    it('still says in the tooltip that the port itself has worked', async () => {
      const screen = await mount(current({ inbound: 91 }), live({}))
      const title = screen.container.querySelector('.stat')?.getAttribute('data-tooltip-content') ?? ''
      expect(title).toBe('Nobody connected in on port 41337. 91 accepted this session.')
    })

    it('claims no accepted connections when nothing has reached it', async () => {
      const screen = await mount(current({ inbound: 0, inboundByTransport: {} }), live({}))
      const title = screen.container.querySelector('.stat')?.getAttribute('data-tooltip-content') ?? ''
      expect(title).toMatch(/Nobody connected in on port 41337/)
      expect(title).not.toMatch(/accepted/)
    })

    it('counts one connection in the singular', async () => {
      const screen = await mount(current(), live({ tcp: 1 }))
      const title = screen.container.querySelector('.stat')?.getAttribute('data-tooltip-content') ?? ''
      expect(title).toMatch(/1 peer connected in/)
    })

    it('writes the port the way a port is written', async () => {
      const screen = await mount(current())
      expect(text(screen)).toMatch(/^:41337/)
    })

    it('says the port is being reclaimed while its socket heals', async () => {
      const screen = await mount(current({
        portOpen: false,
        listeners: [{ transport: 'udp', port: 41337, up: false, healing: true, attempts: 1 }],
      }))
      expect(text(screen)).toBe(':41337 · reconnecting')
    })

    it('still says the port is being reclaimed once the VPN switch calls it unreachable', async () => {
      const screen = await mount({
        ...current({ portOpen: false, listeners: [{ transport: 'udp', port: 41337, up: false, healing: true, attempts: 90 }] }),
        healingLong: true,
      })
      expect(text(screen)).toBe(':41337 · reconnecting')
    })

    /** Healed onto a different number: nothing is in an error state and the announce is now wrong. */
    it('says the port is closed once the acceptor has moved off it', async () => {
      const screen = await mount(current({
        portOpen: false,
        listeners: [{ transport: 'udp', port: 45678, up: true, healing: false, attempts: 3 }],
      }))
      expect(text(screen)).toBe(':41337 · closed')
    })

    it('shows nothing at all before the first reading', async () => {
      const screen = await mount(null)
      expect(screen.container.querySelector('.stat')).toBeNull()
    })

    it('says unreachable when no port was ever reserved', async () => {
      const screen = await mount(current({ port: null, portOpen: false, listeners: [] }))
      expect(text(screen)).toBe('Unreachable')
    })
  })
})

/**
 * The relays refuse a TCP listener to a session with no FKN account, and the engine parks it with `authRequired`. The
 * UDP socket still holds the port, so `portOpen` stays true and the port alone would read as reachable.
 */
describe('the inbound stat of a visitor whose listener needs an account', () => {
  const refused = (authRequired?: boolean) => current({
    listeners: [
      { transport: 'udp', port: 41337, up: true, healing: false, attempts: 0 },
      { transport: 'tcp', port: null, up: false, healing: false, attempts: 0, ...authRequired === undefined ? {} : { authRequired } },
    ],
  })
  const signedOut = { ready: true, info: null }
  const tooltip = (element: Element | null | undefined) => element?.getAttribute('data-tooltip-content')
  const button = (screen: Awaited<ReturnType<typeof mount>>) => screen.container.querySelector('.stat button')

  it('offers to sign in to FKN in place of the port', async () => {
    const screen = await mount(refused(true), live({}), signedOut)
    expect(button(screen)?.textContent).toBe('Sign in to FKN')
    expect(tooltip(screen.container.querySelector('.stat'))).toBe('Connect an FKN account so peers can connect to you while seeding.')
    expect(screen.container.querySelector('.stat')?.textContent).not.toContain('41337')
  })

  // react-tooltip opens on the anchor's own focus event, which does not bubble up from the button to the cell
  it('gives the button the tooltip too, so a keyboard reaches it', async () => {
    const screen = await mount(refused(true), live({}), signedOut)
    expect(tooltip(button(screen))).toBe('Connect an FKN account so peers can connect to you while seeding.')
  })

  it('asks FKN to connect, once, when pressed', async () => {
    fkn.connect.mockClear()
    const screen = await mount(refused(true), live({}), signedOut)
    await userEvent.click(screen.getByRole('button', { name: 'Sign in to FKN' }))
    expect(fkn.connect).toHaveBeenCalledTimes(1)
  })

  it('shows the port once an account is connected', async () => {
    const screen = await mount(refused(true), live({}), { ready: true, info: { name: 'banou', premium: false } as unknown as AccountInfo })
    expect(button(screen)).toBeNull()
    expect(text(screen)).toBe(':41337')
  })

  it('shows the port while the account is not known yet', async () => {
    const screen = await mount(refused(true), live({}), { ready: false, info: null })
    expect(button(screen)).toBeNull()
    expect(text(screen)).toBe(':41337')
  })

  it('shows the port to an engine that never says a listener needs an account', async () => {
    const screen = await mount(refused(), live({}), signedOut)
    expect(button(screen)).toBeNull()
    expect(text(screen)).toBe(':41337')
  })

  it('shows the port when no listener needs an account', async () => {
    const screen = await mount(refused(false), live({}), signedOut)
    expect(button(screen)).toBeNull()
    expect(text(screen)).toBe(':41337')
  })
})

describe('the DHT stat', () => {
  it('says how many nodes the DHT knows, none included', async () => {
    const { DhtStat } = await import('../../src/router/header-stats')
    for (const nodes of [0, 312]) {
      const screen = await render(<IntlRoot><DhtStat nodes={nodes}/></IntlRoot>)
      expect([...screen.container.querySelectorAll('.stat.dht > *')].map((part) => part.textContent)).toEqual(['DHT nodes', String(nodes)])
      await screen.unmount()
    }
  })
})

describe('the strip\'s speeds', () => {
  it('take their direction\'s hue only while bytes move', async () => {
    const { SpeedStat } = await import('../../src/router/header-stats')
    const { style } = await import('../../src/router/home-style')
    const { STATE_DOWN, STATE_UP } = await import('../../src/theme')
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`
    const colours = async (down: number, up: number) => {
      const screen = await render(
        <IntlRoot><div css={style}><section className="stats">
          <SpeedStat dir="down" big bps={down} room="" label="Download"/>
          <SpeedStat dir="up" bps={up} room="" label="Upload"/>
        </section></div></IntlRoot>,
      )
      const read = [...screen.container.querySelectorAll('.stat strong')].map((el) => getComputedStyle(el).color)
      await screen.unmount()
      return read
    }
    expect(await colours(5_000_000, 20_000)).toEqual([rgb(STATE_DOWN), rgb(STATE_UP)])
    const idle = await colours(0, 0)
    expect(idle).toHaveLength(2)
    for (const colour of idle) expect([rgb(STATE_DOWN), rgb(STATE_UP)]).not.toContain(colour)
  })
})
