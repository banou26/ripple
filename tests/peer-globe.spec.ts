import { expect, test } from './offline'

const HASH = 'a'.repeat(40)
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Globe.Test`

const PEERS = [
  { endpoint: '202.12.27.33:51413', transport: 'tcp', client: 'qBittorrent 4.6.5', flags: 1 << 10, source: 1, connectionType: 0, downloadRate: 400_000, uploadRate: 0, payloadDownloadRate: 400_000, payloadUploadRate: 0, totalDownload: 1_000_000, totalUpload: 0, progress: 1, rtt: 40, numPieces: 100, requestsInFlight: 0, failCount: 0 },
  { endpoint: '8.8.8.8:51413', transport: 'utp', client: 'Transmission 4.0', flags: 0, source: 2, connectionType: 0, downloadRate: 120_000, uploadRate: 20_000, payloadDownloadRate: 120_000, payloadUploadRate: 20_000, totalDownload: 500_000, totalUpload: 50_000, progress: 0.6, rtt: 20, numPieces: 60, requestsInFlight: 2, failCount: 0 },
  { endpoint: 'webrtc:3', transport: 'webrtc', client: 'Ripple', flags: 0, source: 1, connectionType: 0, downloadRate: 800_000, uploadRate: 0, payloadDownloadRate: 800_000, payloadUploadRate: 0, totalDownload: 2_000_000, totalUpload: 0, progress: 0.9, rtt: 15, numPieces: 90, requestsInFlight: 1, failCount: 0 },
  { endpoint: '192.168.1.9:6881', transport: 'tcp', client: 'LAN', flags: 0, source: 0, connectionType: 0, downloadRate: 10_000, uploadRate: 0, payloadDownloadRate: 10_000, payloadUploadRate: 0, totalDownload: 100_000, totalUpload: 0, progress: 0.5, rtt: 2, numPieces: 50, requestsInFlight: 0, failCount: 0 },
]

test('renders the offline 3D peer globe on desktop and phone with zero external requests', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  await page.addInitScript(() => {
    try { localStorage.setItem('ripple:setup-check-seen', '1') } catch {}
    const listeners = new Set<(event: { data: unknown }) => void>()
    const realWorker = window.Worker
    class FakeWorker {
      onmessage: ((event: { data: unknown }) => void) | null = null
      onerror: ((event: unknown) => void) | null = null
      constructor(url: string | URL, opts?: WorkerOptions) {
        if (!String(url).includes('worker-')) return new realWorker(url, opts) as unknown as FakeWorker
        Object.assign(window, {
          __postEngine: (data: unknown) => {
            const event = { data }
            this.onmessage?.(event)
            for (const cb of listeners) cb(event)
          },
          __engineReady: true,
        })
      }
      addEventListener(type: string, cb: (event: { data: unknown }) => void) {
        if (type === 'message') listeners.add(cb)
      }
      removeEventListener(type: string, cb: (event: { data: unknown }) => void) {
        if (type === 'message') listeners.delete(cb)
      }
      postMessage() {}
      terminate() {}
    }
    window.Worker = FakeWorker as unknown as typeof Worker
  })

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.waitForFunction(() => (window as unknown as { __engineReady?: boolean }).__engineReady === true)

  const sendState = (peers: typeof PEERS) => page.evaluate(([hash, magnet, list]) => {
    const post = (window as unknown as { __postEngine: (msg: unknown) => void }).__postEngine
    post({ type: 'ready' })
    post({ type: 'list', list: [{ infoHash: hash, magnet, name: 'Globe.Test', size: 1_000_000, addedAt: 1, started: true }] })
    post({
      type: 'state',
      torrents: [{
        handle: 1,
        magnet,
        files: { files: [{ path: 'Globe.Test.mkv', size: 1_000_000 }], contentSize: 1_000_000, pieceLength: 16_384 },
        status: { state: 3, paused: false, progress: 0.5, totalDone: 500_000, totalWanted: 1_000_000, downloadRate: 500_000, uploadRate: 20_000, numPeers: list.length, numSeeds: 1, savePath: `/dl/${hash}` },
        bitfield: null,
        recovery: null,
        userPaused: false,
        windowed: false,
        swarmDownloads: -1,
        uptime: { activeSeconds: 10, seedingSeconds: 0 },
        sessionUptime: { activeSeconds: 10, seedingSeconds: 0 },
        totals: {},
      }],
      detail: { handle: 1, peers: list, trackers: [] },
    })
  }, [HASH, MAGNET, peers] as const)

  await sendState(PEERS)
  await page.locator('.torrent', { hasText: 'Globe.Test' }).click()
  const dock = page.locator('main + section')
  await dock.locator('.tabs button').nth(2).click()
  await expect(dock.locator('.none')).toBeVisible()
  await sendState(PEERS)

  const globe = dock.locator('[data-peer-globe]')
  await expect(globe).toHaveAttribute('data-loaded', 'true')
  await expect(globe).toHaveAttribute('data-mapped-peers', '2')
  await expect(globe).toHaveAttribute('data-countries', '2')
  await expect(globe).toContainText('2 peers')
  await expect(globe).toContainText('2 countries')

  // Phone layout switches cleanly between List and Globe without horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 })
  const toggle = dock.locator('.peers-switch')
  await expect(toggle).toBeVisible()
  await toggle.getByRole('button', { name: 'Globe' }).click()
  await expect(globe).toHaveAttribute('data-loaded', 'true')
  const overflow = await dock.locator('.pane').evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(overflow).toBeLessThanOrEqual(1)
  expect(pageErrors).toEqual([])
})
