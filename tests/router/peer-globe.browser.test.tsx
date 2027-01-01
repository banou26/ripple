import type { Torrent } from '../../src/torrent/types'
import type { PeerInfo } from '../../src/torrent/worker'

import { page, userEvent } from '@vitest/browser/context'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-react'

let detailCb: ((detail: unknown) => void) | null = null
const sendDetail = (detail: unknown) => { detailCb?.(detail) }

vi.mock('../../src/torrent/client', () => {
  const client = {
    inspect: () => {},
    onDetail: (cb: (d: unknown) => void) => { detailCb = cb; return () => { detailCb = null } },
    setPlan: () => {},
    addTrackers: async () => [],
  }
  return { getTorrentClient: () => client, runningTorrentClient: () => null }
})

const { TorrentDetailDock } = await import('../../src/router/torrent-detail')
const { IntlRoot } = await import('../../src/i18n')

const baseTorrent: Torrent = {
  id: '7',
  infoHash: 'aabbccddeeff00112233445566778899aabbccdd',
  magnet: 'magnet:?xt=urn:btih:aabbccddeeff00112233445566778899aabbccdd',
  name: 'Big Buck Bunny',
  size: 2_000_000_000,
  downloaded: 1_000_000_000,
  progress: 0.5,
  state: 'downloading',
  down: 500_000,
  up: 50_000,
  peers: 5,
  seeds: 2,
  eta: '4m',
  addedAt: 1_754_990_000_000,
  flags: 0,
  queuePosition: -1,
  stats: null,
  files: [{ name: 'E01.mkv', size: 2_000_000_000, index: 0 }],
}

const peer = (endpoint: string, over: Partial<PeerInfo> = {}): PeerInfo => ({
  endpoint,
  transport: 'tcp',
  client: 'qBittorrent 4.6.5',
  flags: 0,
  source: 0,
  connectionType: 0,
  downloadRate: 0,
  uploadRate: 0,
  payloadDownloadRate: 0,
  payloadUploadRate: 0,
  totalDownload: 0,
  totalUpload: 0,
  progress: 0.4,
  rtt: 25,
  numPieces: 50,
  requestsInFlight: 0,
  failCount: 0,
  ...over,
})

const MIXED_PEERS: PeerInfo[] = [
  peer('202.12.27.33:51413', { downloadRate: 400_000 }),
  peer('8.8.8.8:51413', { downloadRate: 120_000 }),
  peer('8.8.4.4:51413', { uploadRate: 50_000 }),
  peer('webrtc:3', { transport: 'webrtc', downloadRate: 800_000 }),
  peer('192.168.1.5:6881', { downloadRate: 20_000 }),
]

const mountAt = async (width: number, peers: PeerInfo[]) => {
  onTestFinished(() => page.viewport(1280, 720))
  await page.viewport(Math.max(width, 390), 844)
  detailCb = null
  const container = document.createElement('div')
  container.style.cssText = `width: ${width}px;`
  document.body.append(container)
  onTestFinished(() => container.remove())
  const screen = await render(
    <TorrentDetailDock t={baseTorrent} handle={7} saving={{}} onSave={() => {}} onClose={() => {}}/>,
    { container, wrapper: IntlRoot },
  )
  const peersTab = [...screen.container.querySelectorAll<HTMLButtonElement>('.tabs button')]
    .find((b) => b.textContent?.startsWith('Peers'))!
  await userEvent.click(peersTab)
  sendDetail({ handle: 7, peers, trackers: [] })
  return screen
}

const canvasHasInk = (canvas: HTMLCanvasElement) => {
  const ctx = canvas.getContext('2d')!
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  let nonTransparent = 0
  for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) > 0) nonTransparent++
  return nonTransparent > 100
}

describe('the Peers 3D globe', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('renders side-by-side at desktop width, excludes WebRTC and private peers, rotates by drag and keys, and makes no network requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const screen = await mountAt(1280, MIXED_PEERS)
    await expect.poll(() => screen.container.querySelector('[data-peer-globe]')?.getAttribute('data-loaded')).toBe('true')
    const globe = screen.container.querySelector<HTMLElement>('[data-peer-globe]')!
    expect(globe.getAttribute('data-mapped-peers')).toBe('3')
    expect(globe.getAttribute('data-countries')).toBe('2')
    expect(screen.container.querySelector('.rows.peers')).toBeTruthy()
    expect(globe.textContent).toContain('3 peers')
    expect(globe.textContent).toContain('2 countries')

    const canvas = globe.querySelector<HTMLCanvasElement>('canvas')!
    expect(canvasHasInk(canvas)).toBe(true)

    const initialYaw = Number(canvas.dataset.yaw)
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 120, clientY: 120, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 180, clientY: 100, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 180, clientY: 100, bubbles: true }))
    expect(Number(canvas.dataset.yaw)).not.toBeCloseTo(initialYaw, 2)

    const afterDragYaw = Number(canvas.dataset.yaw)
    canvas.focus()
    await userEvent.keyboard('{ArrowRight}')
    await expect.poll(() => Number(canvas.dataset.yaw)).toBeGreaterThan(afterDragYaw)

    // Subsequent peer polls must not snap the user's rotated orientation back to clusters[0]
    const yawBeforePoll = Number(canvas.dataset.yaw)
    sendDetail({ handle: 7, peers: [...MIXED_PEERS], trackers: [] })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    expect(Number(canvas.dataset.yaw)).toBeCloseTo(yawBeforePoll, 3)

    // Clicking the center selects the busiest country (Japan, auto-centered before user rotated; press Home to recenter)
    await userEvent.keyboard('{Home}')
    const rect = canvas.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, clientX: cx, clientY: cy, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, clientX: cx, clientY: cy, bubbles: true }))
    await expect.poll(() => globe.getAttribute('data-selected')).toBe('JP')
    expect(globe.textContent).toContain('Japan')
    expect(globe.textContent).toContain('1 peer')

    const external = fetchSpy.mock.calls
      .map(([input]) => new URL(String(input), window.location.href).origin)
      .filter((origin) => origin !== window.location.origin)
    expect(external).toEqual([])
  })

  it('defaults to List view below 1060px and toggles cleanly to Globe without horizontal overflow', async () => {
    for (const width of [900, 390]) {
      const screen = await mountAt(width, MIXED_PEERS)
      await expect.poll(() => screen.container.querySelector('.rows.peers')).toBeTruthy()
      expect(screen.container.querySelector('[data-peer-globe]')).toBeNull()
      const globeBtn = [...screen.container.querySelectorAll<HTMLButtonElement>('.peers-switch button')]
        .find((b) => b.textContent === 'Globe')!
      await userEvent.click(globeBtn)
      await expect.poll(() => screen.container.querySelector('[data-peer-globe]')?.getAttribute('data-loaded')).toBe('true')
      expect(screen.container.querySelector('.rows.peers')).toBeNull()
      const pane = screen.container.querySelector<HTMLElement>('.pane')!
      expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1)
      const listBtn = [...screen.container.querySelectorAll<HTMLButtonElement>('.peers-switch button')]
        .find((b) => b.textContent === 'List')!
      await userEvent.click(listBtn)
      expect(screen.container.querySelector('.rows.peers')).toBeTruthy()
      screen.unmount()
    }
  })

  it('shows No public locations when only documentation, private, or WebRTC peers are connected', async () => {
    const screen = await mountAt(1280, [
      peer('203.0.113.7:51413'),
      peer('192.168.1.5:6881'),
      peer('webrtc:3', { transport: 'webrtc' }),
    ])
    await expect.poll(() => screen.container.querySelector('[data-peer-globe]')?.getAttribute('data-loaded')).toBe('true')
    const globe = screen.container.querySelector<HTMLElement>('[data-peer-globe]')!
    expect(globe.getAttribute('data-mapped-peers')).toBe('0')
    expect(globe.getAttribute('data-countries')).toBe('0')
    expect(globe.textContent).toContain('No public locations')
  })
})
