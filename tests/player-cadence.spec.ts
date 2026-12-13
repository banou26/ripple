/*
 * Opt-in Cadence video layer (`@banou/cadence` + `@banou/media-player/cadence-video.wasm`) through
 * ripple's built bundle: off by default, toggleable on /watch and inside a cross-origin frame
 * under the FKN tenant CSP (Stub plugin topology), and Unavailable when WebGPU is absent.
 */
import type { Frame, FrameLocator, Page } from '@playwright/test'

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from './offline'

const TENANT_CSP = "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none'; base-uri 'self'"
const SAMPLE_NAME = 'Cadence.Sample.mkv'
const SAMPLE_MAGNET = `/watch?magnet=${Buffer.from('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Sample').toString('base64')}`

const makeSampleEpisode = (dir: string) => {
  const run = spawnSync('ffmpeg', [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '24', '-c:a', 'aac',
    SAMPLE_NAME,
  ], { cwd: dir, encoding: 'utf8' })
  if (run.error || run.status !== 0) throw new Error(`ffmpeg failed, and this spec needs it on PATH: ${run.error?.message ?? run.stderr}`)
  return join(dir, SAMPLE_NAME)
}

const instrument = () => {
  const w = window as unknown as { __violations: string[] }
  try { localStorage.setItem('ripple:demo-seeded', '1') } catch { /* private mode */ }
  delete (window as unknown as Record<string, unknown>).showDirectoryPicker
  delete (window as unknown as Record<string, unknown>).showOpenFilePicker
  w.__violations = []
  document.addEventListener('securitypolicyviolation', (event) => {
    w.__violations.push(`${event.effectiveDirective} ${event.blockedURI}`)
  })
}

const watch = async (page: Page, scope: Page | FrameLocator, frame: Frame, file: string, name: string) => {
  await scope.getByRole('button', { name: 'Create a torrent' }).click()
  const dialog = scope.getByRole('dialog')
  const chooser = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Choose a file', exact: true }).click()
  await (await chooser).setFiles(file)
  await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
  await expect(dialog.locator('[data-outcome="copied"]')).toBeVisible({ timeout: 120_000 })
  await dialog.getByRole('button', { name: 'Close' }).click()
  const link = scope.getByRole('link', { name: `Watch ${name}` })
  await expect(link).toBeVisible({ timeout: 120_000 })
  await frame.goto(new URL((await link.getAttribute('href'))!, frame.url()).href)
}

const openSettings = async (scope: Page | FrameLocator) => {
  await scope.locator('.video').hover()
  await scope.getByLabel('Settings', { exact: true }).click()
}

test('the build emits same-origin Cadence worker and decoder assets without colliding with the engine worker', () => {
  expect(existsSync('build/cadence')).toBe(true)
  const cadenceWorkers = readdirSync('build/cadence').filter((name) => /^worker-[\w-]+\.js$/.test(name))
  expect(cadenceWorkers).toHaveLength(1)
  expect(statSync(join('build/cadence', cadenceWorkers[0]!)).size).toBeGreaterThan(200_000)

  const engineWorkers = readdirSync('build/assets').filter((name) => /^worker-[\w-]+\.js$/.test(name))
  expect(engineWorkers).toHaveLength(1)

  const decoders = readdirSync('build/assets').filter((name) => /^cadence-video-[\w-]+\.wasm$/.test(name))
  expect(decoders).toHaveLength(1)
  expect(statSync(join('build/assets', decoders[0]!)).size).toBeGreaterThan(1_000_000)

  const entries = readdirSync('build').filter((name) => /^index-[\w-]+\.js$/.test(name))
  expect(entries).toHaveLength(1)
  const bundle = readFileSync(join('build', entries[0]!), 'utf8')
  expect(bundle).toContain(`/cadence/${cadenceWorkers[0]}`)
  expect(bundle).toContain(`/assets/${decoders[0]}`)
})

const TOPOLOGIES = [
  { where: 'on its own site', framed: false },
  { where: 'framed by another site, under the tenant CSP', framed: true },
] as const

for (const { where, framed } of TOPOLOGIES) {
  test(`Cadence switch starts off, loads same-origin worker when enabled, and stays clean ${where}`, async ({ browser, baseURL }) => {
    test.setTimeout(240_000)
    const file = makeSampleEpisode(test.info().outputPath())
    const ripple = new URL(baseURL!).origin

    const context = await browser.newContext({ serviceWorkers: 'block' })
    try {
      const page = await context.newPage()
      const pageErrors: string[] = []
      const cadenceWorkerResponses: { status: number, type: string, pathname: string }[] = []
      const cadenceAssetRequests: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      context.on('request', (req) => {
        const { origin, pathname } = new URL(req.url())
        if (origin === ripple && (/^\/cadence\/worker-/.test(pathname) || /^\/assets\/cadence-video-/.test(pathname))) {
          cadenceAssetRequests.push(pathname)
        }
      })
      context.on('response', (res) => {
        const { origin, pathname } = new URL(res.url())
        if (origin === ripple && /^\/cadence\/worker-/.test(pathname)) {
          cadenceWorkerResponses.push({ status: res.status(), type: res.headers()['content-type'] ?? '', pathname })
        }
      })
      await page.addInitScript(instrument)

      if (framed) {
        const tenant = (url: URL) => url.origin === ripple && url.pathname === '/watch'
        await context.route(tenant, async (route) => {
          const response = await route.fetch()
          await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': TENANT_CSP } })
        })
      }

      let frame = page.mainFrame()
      const scope: Page | FrameLocator = framed ? page.frameLocator('iframe') : page
      if (framed) {
        const host = new URL('/README.md', ripple)
        host.hostname = 'localhost'
        await page.goto(host.href)
        await page.evaluate((src) => {
          const iframe = document.createElement('iframe')
          iframe.src = src
          iframe.allow = 'autoplay; fullscreen'
          iframe.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0'
          document.body.append(iframe)
        }, `${ripple}/`)
        await expect.poll(() => page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(ripple))).toBeTruthy()
        frame = page.frames().find((f) => f !== page.mainFrame() && f.url().startsWith(ripple))!
      } else {
        await page.goto('/')
      }

      await watch(page, scope, frame, file, SAMPLE_NAME)

      await expect.poll(async () => frame.evaluate(() => {
        const v = document.querySelector('video')
        return v ? v.readyState >= 2 && v.currentTime > 0.2 : false
      }), { timeout: 60_000 }).toBe(true)

      await openSettings(scope)
      const cadenceSwitch = scope.getByRole('switch', { name: 'Cadence' })
      await expect(cadenceSwitch).toHaveAttribute('aria-checked', 'false')
      await expect(scope.locator('canvas[data-video-layer]')).toHaveCount(0)
      expect(cadenceAssetRequests, 'off by default fetches no Cadence worker or decoder').toEqual([])

      const disabled = await cadenceSwitch.getAttribute('aria-disabled')
      if (disabled === 'false') {
        await cadenceSwitch.click()
        await expect(cadenceSwitch).toHaveAttribute('aria-checked', 'true')
        await expect(scope.locator('canvas[data-video-layer]')).toHaveCount(1)
        expect(await frame.evaluate(() => localStorage.getItem('media-player.cadence'))).toBe('on')

        await expect.poll(() => cadenceWorkerResponses.length, { timeout: 15_000 }).toBeGreaterThan(0)
        expect(cadenceWorkerResponses[0]?.status).toBe(200)
        expect(cadenceWorkerResponses[0]?.type).toContain('javascript')

        await cadenceSwitch.click()
        await expect(cadenceSwitch).toHaveAttribute('aria-checked', 'false')
        await expect(scope.locator('canvas[data-video-layer]')).toHaveCount(0)
        expect(await frame.evaluate(() => localStorage.getItem('media-player.cadence'))).toBe('off')
      } else {
        await expect(cadenceSwitch).toContainText('Unavailable')
        expect(cadenceAssetRequests).toEqual([])
      }

      const violations: string[] = await frame.evaluate(() => (window as unknown as { __violations: string[] }).__violations)
      expect(violations, 'no CSP violations expected from Cadence layer').toEqual([])
      expect(pageErrors).toEqual([])
    } finally {
      await context.close()
    }
  })
}

test('shows Cadence as Unavailable and stays off when WebGPU is absent', async ({ page, baseURL }) => {
  const ripple = new URL(baseURL!).origin
  const fetched: string[] = []
  page.on('request', (req) => {
    const { origin, pathname } = new URL(req.url())
    if (origin === ripple && /^\/cadence\/worker-/.test(pathname)) fetched.push(pathname)
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true })
  })
  await page.goto(SAMPLE_MAGNET)
  await openSettings(page)
  const cadenceSwitch = page.getByRole('switch', { name: 'Cadence' })
  await expect(cadenceSwitch).toHaveAttribute('aria-disabled', 'true')
  await expect(cadenceSwitch).toHaveAttribute('aria-checked', 'false')
  await expect(cadenceSwitch).toContainText('Unavailable')

  await cadenceSwitch.click({ force: true })
  await expect(cadenceSwitch).toHaveAttribute('aria-checked', 'false')
  expect(await page.evaluate(() => localStorage.getItem('media-player.cadence'))).toBeNull()
  expect(fetched).toEqual([])
})
