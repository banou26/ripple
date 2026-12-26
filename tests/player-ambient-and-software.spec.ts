/*
 * Shared ambient mode (`@banou/media-player/ambient` inside `MediaPlayer`) and software video fallback
 * (`libav-wasm` + WebGL2 YUV `<canvas>`) through ripple's own build and offline torrent playback.
 */
import type { Frame, FrameLocator, Page } from '@playwright/test'

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { expect, test } from './offline'

const TENANT_CSP = "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none'; base-uri 'self'"

const AMBIENT_NAME = 'Ambient.Episode.mkv'
const MPEG4_NAME = 'Software.Mpeg4.mkv'

const runFfmpeg = (cwd: string, args: string[]) => {
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', ...args], { cwd, encoding: 'utf8' })
  if (run.error || run.status !== 0) throw new Error(`ffmpeg failed, and this spec needs it on PATH: ${run.error?.message ?? run.stderr}`)
}

const makeAmbientEpisode = (dir: string) => {
  runFfmpeg(dir, [
    '-f', 'lavfi', '-i', 'color=c=0xe84a27:size=320x240:rate=24:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '24', '-c:a', 'aac',
    AMBIENT_NAME,
  ])
  return join(dir, AMBIENT_NAME)
}

const makeMpeg4Episode = (dir: string) => {
  runFfmpeg(dir, [
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-c:v', 'mpeg4', '-q:v', '5', '-g', '24', '-c:a', 'aac',
    MPEG4_NAME,
  ])
  return join(dir, MPEG4_NAME)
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

const sampleCanvas = (frame: Frame, selector: string) => frame.evaluate((sel) => {
  const el = document.querySelector<HTMLCanvasElement>(sel)
  if (!el || el.hidden || el.width <= 0 || el.height <= 0) return null
  const w = Math.min(el.width, 64)
  const h = Math.min(el.height, 48)
  const copy = document.createElement('canvas')
  copy.width = w
  copy.height = h
  const ctx = copy.getContext('2d')!
  ctx.drawImage(el, 0, 0, w, h)
  const { data } = ctx.getImageData(0, 0, w, h)
  let maxR = 0
  let maxA = 0
  let nonBlack = 0
  let minLuma = 255
  let maxLuma = 0
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!
    const g = data[i + 1]!
    const b = data[i + 2]!
    const a = data[i + 3]!
    if (r > maxR) maxR = r
    if (a > maxA) maxA = a
    if (a > 0 && (r > 10 || g > 10 || b > 10)) nonBlack++
    if (a > 0) {
      const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
      if (luma < minLuma) minLuma = luma
      if (luma > maxLuma) maxLuma = luma
    }
  }
  return {
    width: el.width,
    height: el.height,
    maxR,
    maxA,
    nonBlack,
    lumaSpan: maxLuma - minLuma,
  }
}, selector)

const share = async (page: Page, scope: Page | FrameLocator, file: string, name: string) => {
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
  return link
}

const watch = async (page: Page, scope: Page | FrameLocator, frame: Frame, file: string, name: string) => {
  const link = await share(page, scope, file, name)
  await frame.goto(new URL((await link.getAttribute('href'))!, frame.url()).href)
}

test('the tab releases the first player after going back and opening the film again', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium keeps the audio worklet after its context closes')
  await page.addInitScript(instrument)
  await page.goto('/')
  const link = await share(page, page, makeAmbientEpisode(test.info().outputPath()), AMBIENT_NAME)
  const play = async () => {
    await link.click()
    await page.waitForFunction(() => {
      const video = document.querySelector('main video')
      return video instanceof HTMLVideoElement && !video.paused && video.currentTime > 1.5
    })
  }

  // Follow the link in place. A navigation to a new document would discard the evidence.
  await play()
  await page.evaluate(() => { Object.assign(window, { firstPlayer: new WeakRef(document.querySelector('main video')!) }) })
  await page.goBack()
  await play()
  await expect.poll(async () => {
    await page.requestGC()
    return page.evaluate(() => (window as unknown as { firstPlayer: WeakRef<Element> }).firstPlayer.deref() === undefined)
  }, { timeout: 10000 }).toBe(true)
})

const openSettings = async (scope: Page | FrameLocator) => {
  await scope.locator('.video').hover()
  await scope.getByLabel('Settings', { exact: true }).click()
}

const TOPOLOGIES = [
  { where: 'on its own site', framed: false },
  { where: 'framed by another site, under the tenant CSP', framed: true },
] as const

for (const { where, framed } of TOPOLOGIES) {
  test(`shared ambient mode paints matte bars, honours reduced motion, and toggles cleanly ${where}`, async ({ browser, baseURL }) => {
    test.setTimeout(240_000)
    const file = makeAmbientEpisode(test.info().outputPath())
    const ripple = new URL(baseURL!).origin

    const context = await browser.newContext({ serviceWorkers: 'block' })
    try {
      const page = await context.newPage()
      const pageErrors: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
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

      await watch(page, scope, frame, file, AMBIENT_NAME)

      await expect.poll(async () => frame.evaluate(() => {
        const v = document.querySelector('video')
        return v ? v.readyState >= 2 && v.currentTime > 0.2 : false
      }), { timeout: 60_000 }).toBe(true)

      await openSettings(scope)
      const ambientSwitch = scope.getByRole('switch', { name: 'Ambient mode' })
      await expect(ambientSwitch).toHaveAttribute('aria-checked', 'false')
      await expect(scope.locator('[data-ambient-bars]')).toHaveCount(0)

      await ambientSwitch.click()
      await expect(ambientSwitch).toHaveAttribute('aria-checked', 'true')
      await expect(scope.locator('[data-ambient-bars]')).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
      await expect.poll(async () => {
        const stats = await sampleCanvas(frame, '[data-ambient-bars] canvas')
        return Boolean(stats && stats.maxR > 100 && stats.maxA > 0)
      }, { timeout: 15_000 }).toBe(true)

      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(scope.locator('[data-ambient-bars]')).toHaveAttribute('data-active', 'false')

      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await expect(scope.locator('[data-ambient-bars]')).toHaveAttribute('data-active', 'true')

      await ambientSwitch.click()
      await expect(ambientSwitch).toHaveAttribute('aria-checked', 'false')
      await expect(scope.locator('[data-ambient-bars]')).toHaveAttribute('data-active', 'false')
      await expect.poll(async () => frame.evaluate(() => {
        const bars = document.querySelector<HTMLElement>('[data-ambient-bars]')
        return bars ? getComputedStyle(bars).opacity : ''
      })).toBe('0')

      const violations: string[] = await frame.evaluate(() => (window as unknown as { __violations: string[] }).__violations)
      expect(violations, 'no CSP violations expected from shared ambient renderer').toEqual([])
      expect(pageErrors).toEqual([])
    } finally {
      await context.close()
    }
  })
}

test('software video fallback decodes MPEG-4 Part 2 through libav-wasm 0.8.20 and drives ambient bars', async ({ browser, baseURL }) => {
  test.setTimeout(240_000)
  const file = makeMpeg4Episode(test.info().outputPath())
  const ripple = new URL(baseURL!).origin

  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.addInitScript(instrument)

    const libavResponses: string[] = []
    context.on('response', (response) => {
      const url = new URL(response.url())
      if (url.origin === ripple && (url.pathname === '/libav-worker.js' || /^\/libav(?:-jspi)?\.wasm$/.test(url.pathname))) {
        libavResponses.push(`${response.status()} ${url.pathname}`)
      }
    })

    await page.goto('/')
    await watch(page, page, page.mainFrame(), file, MPEG4_NAME)
    const frame = page.mainFrame()

    await expect.poll(async () => {
      const stats = await sampleCanvas(frame, 'canvas[data-software-video]')
      return Boolean(stats && stats.width === 320 && stats.height === 240 && stats.nonBlack > 50 && stats.lumaSpan > 20)
    }, { timeout: 60_000 }).toBe(true)

    expect(libavResponses).toContain('200 /libav-worker.js')
    expect(libavResponses.some((entry) => /^200 \/libav(?:-jspi)?\.wasm$/.test(entry))).toBe(true)

    await expect.poll(async () => frame.evaluate(() => {
      const v = document.querySelector('video')
      return v ? v.currentTime : 0
    }), { timeout: 20_000 }).toBeGreaterThan(0.5)

    await frame.evaluate(() => {
      const v = document.querySelector('video')
      if (v) v.currentTime = 4
    })
    await expect.poll(async () => frame.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>('canvas[data-software-video]')
      return Number(c?.dataset.ptsMs ?? '0')
    }), { timeout: 20_000 }).toBeGreaterThanOrEqual(3500)

    const afterSeek = await sampleCanvas(frame, 'canvas[data-software-video]')
    expect(afterSeek?.nonBlack).toBeGreaterThan(50)

    await openSettings(page)
    const ambientSwitch = page.getByRole('switch', { name: 'Ambient mode' })
    await ambientSwitch.click()
    await expect(ambientSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('[data-ambient-bars]')).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
    await expect.poll(async () => {
      const stats = await sampleCanvas(frame, '[data-ambient-bars] canvas')
      return Boolean(stats && stats.maxA > 0 && stats.nonBlack > 10)
    }, { timeout: 15_000 }).toBe(true)

    expect(pageErrors).toEqual([])
  } finally {
    await context.close()
  }
})
