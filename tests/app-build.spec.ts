// What building ripple as an app, rather than as a library, gives a visitor, on the built bytes: a return visit runs the
// hash-named entry from the service worker's cache, the engine's wasm arrives as a file of its own, and the manifest,
// which the build leaves as it is, names icons that are there.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from './offline'

const MAGNET = 'input[aria-label="Add a magnet link, or search"]'

test('the footer links to Discord, the GitHub repository and the build commit', async ({ page }) => {
  await page.goto('/')
  const footer = page.getByRole('contentinfo')
  const discord = footer.getByRole('link', { name: 'The Orange Room on Discord', exact: true })
  await expect(discord).toHaveAttribute('href', 'https://discord.gg/ng6MtBRjUV')
  await expect(discord).toHaveAttribute('target', '_blank')
  await expect(discord).toHaveAttribute('rel', /\bnoreferrer\b/)
  const repo = footer.getByRole('link', { name: 'GitHub', exact: true })
  await expect(repo).toHaveAttribute('href', 'https://github.com/banou26/ripple')
  await expect(repo).toHaveAttribute('target', '_blank')
  await expect(repo).toHaveAttribute('rel', /\bnoreferrer\b/)
  await expect(footer.locator('a.build')).toHaveAttribute('href', /^https:\/\/github\.com\/banou26\/ripple\/commit\/(?:[0-9a-f]{40}|main)$/)
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 720 })
    await footer.scrollIntoViewIfNeeded()
    await expect(repo.locator('svg')).toBeInViewport({ ratio: 1 })
    await repo.click({ trial: true })
    await expect(discord.locator('svg')).toBeInViewport({ ratio: 1 })
    await discord.click({ trial: true })
  }
})

test('the page is dark before its script has come', async ({ page }) => {
  await page.route(/\/index-[\w-]+\.js$/, (route) => route.abort())
  await page.goto('/')
  await expect(page.locator('.mount')).toHaveCount(0)
  // what the browser paints a page with that says nothing of its colours: 18 in Chromium, 255 where it takes the page for a light one
  const canvas = await page.evaluate(() => { document.body.style.color = 'Canvas'; return getComputedStyle(document.body).color })
  expect(Number(/\d+/.exec(canvas)![0]), canvas).toBeLessThan(64)
})

test('a return visit runs the entry from the service worker cache, with no request to the server', async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'Playwright newCDPSession is Chromium-only')
  const entry = /<script type="module"[^>]* src="([^"]+)"/.exec(await (await request.get('/')).text())?.[1]
  expect(entry, 'the page loads no module').toBeDefined()
  await page.goto('/')
  await expect(page.locator(MAGNET)).toBeVisible()
  // a worker is active only once its install has run the precache
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 30_000 }).toBe(true)

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const answered = new Map<string, string>()
  cdp.on('Network.responseReceived', ({ response }) => {
    answered.set(new URL(response.url).pathname, response.fromServiceWorker ? `worker ${response.serviceWorkerResponseSource}` : 'server')
  })
  await page.reload()
  await expect(page.locator(MAGNET)).toBeVisible()
  expect(answered.get(entry!)).toBe('worker cache-storage')
  // the control: the document is never the worker's to answer
  expect(answered.get('/')).toBe('server')
})

test('the page comes up where the storage is too full to keep the scripts of a new release', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'no other browser lets a test set the quota')
  await page.goto('/')
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated')
  // as right after a release, none of its scripts is kept
  await page.evaluate(async () => { for (const key of await caches.keys()) await caches.delete(key) })
  const session = await context.newCDPSession(page)
  await session.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin, quotaSize: 1 })
  await page.reload()
  await expect(page.locator('main')).toBeVisible()
  const kept = await page.evaluate(async () => (await caches.open('full')).put('/x', new Response('x')).then(() => 'kept', (error: DOMException) => error.name))
  expect(kept, 'the control: the storage is full').toBe('QuotaExceededError')
})

test('the engine starts on its wasm, fetched as a file', async ({ page }) => {
  const fetched: { status: number, type?: string }[] = []
  page.context().on('response', (response) => {
    if (/^\/assets\/libtorrent-[\w-]{8}\.wasm$/.test(new URL(response.url()).pathname)) fetched.push({ status: response.status(), type: response.headers()['content-type'] })
  })
  await page.addInitScript(() => {
    const w = window as unknown as { __engine: Promise<string> }
    w.__engine = new Promise((resolve) => {
      const Native = window.Worker
      window.Worker = class extends Native {
        constructor (url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', ({ data }) => { if (data?.type === 'ready' || data?.type === 'storage-unavailable') resolve(data.type) })
        }
      }
    })
  })
  await page.goto('/')
  expect(await page.evaluate(() => (window as unknown as { __engine: Promise<string> }).__engine)).toBe('ready')
  expect(fetched.length, 'nothing fetched the engine wasm').toBeGreaterThan(0)
  // Firefox tells of the 304 that a second fetch of the file gets, which names no type
  for (const response of fetched.filter(({ status }) => status !== 304)) expect(response).toEqual({ status: 200, type: 'application/wasm' })
})

test('the manifest names icons that are there', async ({ request, baseURL }) => {
  const href = /<link rel="manifest" href="([^"]+)"/.exec(await (await request.get('/')).text())?.[1]
  expect(href, 'the page names no manifest').toBeDefined()
  const at = new URL(href!, baseURL)
  const manifest = await (await request.get(at.href)).json() as { icons: Icon[], file_handlers: { icons: Icon[] }[] }
  const icons = [...manifest.icons, ...manifest.file_handlers.flatMap((handler) => handler.icons)]
  expect(icons.length).toBeGreaterThan(0)
  for (const icon of icons) {
    // a path that is not there answers the app's page, with a 200
    const response = await request.get(new URL(icon.src, at).href)
    expect(response.status(), icon.src).toBe(200)
    expect(response.headers()['content-type'], icon.src).toBe(icon.type)
  }
})

type Icon = { src: string, type: string }

// unpkg answers 500 for a 0-byte file, and a device verifies every file of the package through it (0.0.76, 2026-11-19)
test('no file of the build is empty', () => {
  const files = (readdirSync('build', { recursive: true }) as string[]).filter((name) => statSync(join('build', name)).isFile())
  expect(files.length, 'the build holds no files').toBeGreaterThan(20)
  expect(files.filter((name) => statSync(join('build', name)).size === 0)).toEqual([])
})

test('the engine worker bundle does not name public tracker URLs', () => {
  const workers = readdirSync('build/assets').filter((name) => /^worker-.*\.js$/.test(name))
  expect(workers.length).toBeGreaterThan(0)
  for (const name of workers) {
    const worker = readFileSync(join('build/assets', name), 'utf8')
    expect(worker.includes('wss://tracker.'), `${name} names a public tracker`).toBe(false)
  }
})

test('the page carries no network stack, and the engine worker nothing that draws', () => {
  const read = (dir: string, name: RegExp) => readFileSync(join(dir, readdirSync(dir).find((file) => name.test(file))!), 'utf8')
  const page = read('build', /^index-.*\.js$/)
  const worker = read('build/assets', /^worker-.*\.js$/)
  const streams = '_readableState', react = 'react.transitional.element'
  expect([page.includes(streams), worker.includes(react)]).toEqual([false, false])
  // the control: each name is in the half that uses it
  expect([page.includes(react), worker.includes(streams)]).toEqual([true, true])
})
