import type { Page } from '@playwright/test'

import { expect, test } from './offline'
import { playerSite } from './own-player/site'
import { ensureFixture } from './swarm-rig/fixture'
import { loadMediaPlayer } from './embedder'
import { linkParams } from '../src/router/path'
import { decodeMagnetParam } from '../src/router/magnet-codec'

let site: Awaited<ReturnType<typeof playerSite>>
test.use({ serviceWorkers: 'block' })
test.beforeAll(async () => { site = await playerSite() })
test.afterAll(async () => { await site?.close() })

type Host = Window & {
  mounts?: number, opened?: number, disconnected?: number, reads?: string[], metadata?: unknown[],
  prepares?: [string, { widget: string, protocol: string }][],
  handle: ReturnType<Window['mediaPlayer']>, events: string[], replies: string[],
}

const widget = 'main[data-widget] iframe[title=Video]'
const start = async (page: Page, mode: 'widget' | 'refuse' | 'silent' | 'offline' | 'offline-refuse' = 'widget') => {
  await page.addInitScript((mode) => {
    if (mode === 'offline' || mode === 'offline-refuse') Object.defineProperty(navigator, 'onLine', { value: false })
    localStorage.setItem('ripple:demo-seeded', '1')
    Reflect.deleteProperty(window, 'showOpenFilePicker')
  }, mode)
  await page.goto(site.app)
  if (mode !== 'refuse' && mode !== 'offline-refuse') await page.evaluate(url => localStorage.setItem('test:widget', url), site.widget + (mode === 'silent' ? '/silent' : '/'))
}

const add = async (page: Page, seconds: number) => {
  const { file, name } = ensureFixture({ root: test.info().outputPath(), seconds })
  await page.getByRole('button', { name: 'Create a torrent' }).click()
  const dialog = page.getByRole('dialog')
  const choose = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: 'Choose a file', exact: true }).click()
  await (await choose).setFiles(file)
  await dialog.getByLabel('Trackers, one per line').fill('')
  await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
  await expect(dialog.locator('[data-outcome="copied"]')).toBeVisible({ timeout: 30_000 })
  await dialog.getByRole('button', { name: 'Close' }).click()
  const link = page.getByRole('link', { name: 'Watch ' + name })
  await expect(link).toBeVisible()
  const url = new URL((await link.getAttribute('href'))!, site.app)
  return { name, url, magnet: decodeMagnetParam(linkParams(url))! }
}

test('a file plays in one widget and keeps its name and controls in Ripple', async ({ page }) => {
  await start(page)
  const { url, name, magnet } = await add(page, 12)
  await page.goto(url.href)
  const frame = page.frameLocator(widget)
  const video = frame.locator('video')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 30_000 }).toBeGreaterThan(0.25)
  await expect(page.locator('main video')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as Host).prepares)).toEqual([['npm:@banou/media-player', { widget: 'player', protocol: 'fkn-video-player@1' }]])
  await expect(page.locator(widget)).toHaveCount(1)
  await expect(page.locator(widget)).toHaveAttribute('referrerpolicy', 'origin')
  await expect(page.locator('.file-name')).toHaveText(name)
  await frame.locator('.video').hover()
  if (await page.evaluate(() => document.fullscreenEnabled)) {
    await frame.locator('button.full-screen').click()
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.tagName)).toBe('MAIN')
    await expect(page.getByTestId('open-download-page')).toBeVisible()
    await frame.locator('button.full-screen').click()
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false)
  }
  await expect(page.getByTestId('open-download-page')).toHaveAttribute('href', /download/)
  const meta = await page.evaluate(() => JSON.stringify((window as unknown as Host).metadata))
  expect(meta).not.toContain(magnet)
  expect(meta).not.toContain(name)
  expect(meta).toContain('downloadedRanges')
  expect(meta).toContain('thumbnailRead')
  expect(await page.evaluate(() => (window as unknown as Host).reads)).toContain('read')
  await page.goto(site.app + '/download' + url.hash)
  await expect(page.locator('main')).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as Host).mounts ?? 0)).toBe(0)
  await expect(page.locator('video, ' + widget)).toHaveCount(0)
})

for (const mode of ['refuse', 'silent', 'offline-refuse'] as const) {
  test('falls back to one local player when the mount is ' + mode, async ({ page }) => {
    await start(page, mode)
    const { url } = await add(page, 6)
    const started = Date.now()
    await page.goto(url.href)
    await expect.poll(() => page.locator('main video').evaluate((v: HTMLVideoElement) => v.currentTime, undefined, { timeout: 25_000 }), { timeout: 35_000 }).toBeGreaterThan(0.25)
    if (mode === 'silent') expect(Date.now() - started).toBeGreaterThanOrEqual(11_900)
    expect(await page.evaluate(() => (window as unknown as Host).mounts ?? 0)).toBe(1)
    await expect(page.locator(widget)).toHaveCount(0)
    await expect(page.locator('main video')).toHaveCount(1)
    await page.keyboard.press('k')
    await expect(page.locator('main video')).toHaveJSProperty('paused', true, { timeout: 2_000 })
  })
}

test('mounts the cached hosted player while offline without calling prepareWidget', async ({ page }) => {
  await start(page, 'offline')
  const { url } = await add(page, 8)
  await page.goto(url.href)
  await expect.poll(() => page.frameLocator(widget).locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 30_000 }).toBeGreaterThan(0.25)
  expect(await page.evaluate(() => (window as unknown as Host).mounts ?? 0)).toBe(1)
  expect(await page.evaluate(() => (window as unknown as Host).prepares ?? [])).toEqual([])
  await expect(page.locator('main video')).toHaveCount(0)
})

test('the parent keeps its channel, fullscreen, subtitle replies and episode controls when Ripple changes file', async ({ page }) => {
  test.setTimeout(180_000)
  await start(page)
  const first = await add(page, 20)
  const second = await add(page, 14)
  await page.goto(site.app + '/legal')
  await loadMediaPlayer(page)
  await page.evaluate(async (src) => {
    const w = window as unknown as Host
    w.events = []
    w.replies = []
    const outer = document.createElement('iframe')
    outer.id = 'ripple'
    outer.allow = 'autoplay; fullscreen'
    outer.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0'
    outer.src = src
    document.body.appendChild(outer)
    const player = w.handle = window.mediaPlayer(outer, { origin: location.origin, fullscreen: true })
    for (const e of ['play', 'pause', 'seeked', 'nextrequest', 'previousrequest', 'sourceswitchrequest', 'emptied', 'controlsvisiblechange']) {
      player.addEventListener(e, () => w.events.push(e))
    }
    window.addEventListener('message', ({ data, source }) => {
      if (source === outer.contentWindow && data?.ripple) w.replies.push(data.ripple)
    })
    player.addEventListener('fullscreenrequest', () => {
      w.events.push('fullscreenrequest')
      void (document.fullscreenElement ? document.exitFullscreen() : outer.requestFullscreen())
    })
    document.addEventListener('fullscreenchange', () => { player.fullscreen = document.fullscreenElement === outer })
    player.addEventListener('subtitleloadrequest', (event) => {
      w.events.push('subtitleloadrequest')
      const { trackId } = (event as CustomEvent<{ trackId: string }>).detail
      player.provideExternalSubtitle(trackId, '1\n00:00:00,000 --> 00:00:20,000\nSalut\n\n')
    })
    await player.ready
    player.previousEpisode = 'Back one'
    player.nextEpisode = 'Ahead one'
    player.sourceSwitch = 'Other version'
    player.autoplayNext = true
    player.setExternalSubtitles([{ id: 'fr', format: 'srt', language: 'fr', label: 'My subtitles' }])
  }, first.url.href)
  const outer = page.frameLocator('#ripple')
  const frame = outer.frameLocator(widget)
  const video = frame.locator('video')
  const state = () => page.evaluate(() => {
    const { handle, events, replies } = window as unknown as Host
    return {
      time: handle.currentTime, paused: handle.paused, duration: Math.round(handle.duration), events, replies,
      fullscreen: !!document.fullscreenElement, autoplayNext: handle.autoplayNext,
    }
  })
  const send = (ripple: 'prepare' | 'open', magnet: string) => page.evaluate((data) => {
    document.querySelector<HTMLIFrameElement>('#ripple')!.contentWindow!.postMessage(data, location.origin)
  }, { ripple, magnet, fileIndex: 0, anime: true })
  await expect.poll(async () => (await state()).time, { timeout: 35_000 }).toBeGreaterThan(0.25)
  await expect(outer.locator(widget)).toHaveCount(1)
  await expect(outer.locator('main video')).toHaveCount(0)
  expect((await state()).duration).toBe(20)
  await outer.locator(widget).focus()
  await page.keyboard.press('k')
  await expect.poll(async () => (await state()).paused).toBe(true)
  await page.keyboard.press('k')
  await expect.poll(async () => (await state()).paused).toBe(false)
  await page.evaluate(() => { (window as unknown as Host).handle.pause() })
  await expect.poll(async () => (await state()).paused).toBe(true)
  await page.evaluate(() => { (window as unknown as Host).handle.currentTime = 8 })
  await expect.poll(async () => (await state()).events).toContain('seeked')
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => [v.paused, Math.round(v.currentTime)])).toEqual([true, 8])
  await expect.poll(async () => (await state()).autoplayNext).toBe(true)
  await frame.locator('.video').hover()
  await frame.locator('button.previous').click()
  await frame.locator('button.next').click()
  await frame.locator('button.source-switch').click()
  await frame.locator('button.subtitles').click()
  await frame.getByText('My subtitles', { exact: true }).click()
  await expect.poll(async () => (await state()).events).toContain('subtitleloadrequest')
  await expect(frame.locator('.subtitles canvas')).toBeVisible()
  expect((await state()).replies).not.toContain('picked')
  // The parent owns each episode's tracks. Clear this one before asking for a different file.
  await page.evaluate(() => { (window as unknown as Host).handle.setExternalSubtitles([]) })
  await video.evaluate(v => { v.dataset.first = 'yes'; document.body.dataset.first = 'yes' })
  const fullscreen = frame.locator('button.full-screen')
  const supported = await page.evaluate(() => document.fullscreenEnabled)
  if (supported) {
    await fullscreen.click()
    await expect.poll(async () => (await state()).fullscreen).toBe(true)
    await expect(fullscreen).toHaveAttribute('aria-pressed', 'true')
  }
  await send('prepare', second.magnet)
  expect((await state()).duration).toBe(20)
  await send('open', second.magnet)
  await expect.poll(async () => (await state()).replies).toEqual(['opened'])
  const focusRipple = () => page.locator('#ripple').evaluate((frame) => {
    frame.blur()
    frame.focus()
  })
  await focusRipple()
  await expect.poll(async () => (await state()).duration, { timeout: 30_000 }).toBe(14)
  await expect.poll(async () => (await state()).time, { timeout: 20_000 }).toBeGreaterThan(0.25)
  const pauseWithK = async () => {
    await expect.poll(() => video.evaluate(() => document.hasFocus())).toBe(true)
    await page.keyboard.press('k')
    await expect.poll(async () => (await state()).paused, { timeout: 3_000 }).toBe(true)
    await expect(video).toHaveJSProperty('paused', true)
  }
  await pauseWithK()
  await expect(outer.locator(widget)).toHaveCount(1)
  await expect(outer.locator('main video')).toHaveCount(0)
  await expect(frame.locator('body')).toHaveAttribute('data-first', 'yes')
  await expect(video).not.toHaveAttribute('data-first', 'yes')
  await frame.locator('.video').hover()
  await expect(frame.locator('button.next')).toHaveAttribute('aria-label', 'Ahead one')
  await expect(outer.locator('.file-name')).toHaveText(second.name)
  await expect(outer.locator('[data-testid=open-in-ripple]')).toBeVisible()
  const after = await state()
  expect(after.events).toContain('emptied')
  for (const event of ['previousrequest', 'nextrequest', 'sourceswitchrequest', 'subtitleloadrequest']) {
    expect(after.events.filter(name => name === event), event).toHaveLength(1)
  }
  if (supported) {
    expect(after.fullscreen).toBe(true)
    expect(after.events.filter(e => e === 'fullscreenrequest')).toHaveLength(1)
    await fullscreen.click()
    await expect.poll(async () => (await state()).fullscreen).toBe(false)
  }
  // An episode chosen from the host can get its focus much later than the opened reply.
  await page.evaluate((magnet) => {
    const button = document.createElement('button')
    button.textContent = 'Host Previous'
    button.style.cssText = 'position:fixed;top:0;left:0;z-index:1000'
    button.onclick = () => {
      button.focus()
      document.querySelector<HTMLIFrameElement>('#ripple')!.contentWindow!.postMessage({ ripple: 'open', magnet, fileIndex: 0 }, location.origin)
    }
    document.body.appendChild(button)
  }, first.magnet)
  const previous = page.getByRole('button', { name: 'Host Previous' })
  await previous.click()
  await expect.poll(async () => (await state()).duration, { timeout: 30_000 }).toBe(20)
  await expect.poll(async () => (await state()).time).toBeGreaterThan(0.25)
  await expect(previous).toBeFocused()
  await focusRipple()
  await pauseWithK()
  await expect(frame.locator('body')).toHaveAttribute('data-first', 'yes')

  // The viewer can already be typing in an overlay when the next episode starts.
  const body = outer.locator('body')
  await body.evaluate(body => {
    const field = document.createElement('input')
    field.id = 'filter'
    body.appendChild(field)
    field.focus()
  })
  await send('open', second.magnet)
  await expect.poll(async () => (await state()).duration, { timeout: 30_000 }).toBe(14)
  await expect.poll(async () => (await state()).time).toBeGreaterThan(0.25)
  await page.keyboard.press('k')
  await expect(outer.locator('#filter')).toHaveValue('k')
  expect((await state()).paused).toBe(false)
  await outer.locator('#filter').evaluate(field => field.remove())

  // A panel can lose its focused item while it replaces its contents.
  for (const role of ['menu', 'dialog']) {
    await previous.focus()
    await body.evaluate((body, role) => {
      const panel = document.createElement('div')
      panel.id = 'panel'
      panel.setAttribute('role', role)
      body.appendChild(panel)
    }, role)
    await focusRipple()
    await body.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    expect(await body.evaluate(() => document.hasFocus())).toBe(true)
    expect(await video.evaluate(() => document.hasFocus())).toBe(false)
    await outer.locator('#panel').evaluate(panel => panel.remove())
  }
  await page.evaluate(() => {
    const { handle } = window as unknown as Host
    handle.destroy()
    document.querySelector('#ripple')!.remove()
  })
  await expect(page.locator('#ripple')).toHaveCount(0)
  await expect.poll(() => page.frames().filter(f => f.url().startsWith(site.widget)).length).toBe(0)
})

test('one player reload resumes a paused film, a second failure leaves just the local player', async ({ page }) => {
  await start(page)
  const { url } = await add(page, 15)
  await page.goto(url.href)
  const video = page.frameLocator(widget).locator('video')
  const position = () => video.evaluate((v: HTMLVideoElement) => v.currentTime)
  await expect.poll(position, { timeout: 30_000 }).toBeGreaterThan(0.25)
  await video.evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = 5 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused && !v.seeking && Math.abs(v.currentTime - 5) < 0.1)).toBe(true)
  await video.evaluate(() => location.reload())
  await expect.poll(() => page.evaluate(() => (window as unknown as Host).opened), { timeout: 30_000 }).toBe(2)
  await expect.poll(position, { timeout: 30_000 }).toBeCloseTo(5, 0)
  await expect(video).toHaveJSProperty('paused', true)
  await expect(page.locator('main video')).toHaveCount(0)
  await expect(page.locator(widget)).toHaveCount(1)
  await video.evaluate(() => location.reload())
  await expect(page.locator('main video')).toHaveCount(1, { timeout: 30_000 })
  await expect(page.locator(widget)).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as Host).disconnected)).toBe(2)
})

test('choosing Ripple for FlyHigh persists and switching back restores the widget', async ({ page }) => {
  await start(page)
  const { url } = await add(page, 8)
  const choice = page.getByRole('combobox', { name: 'Player', exact: true })
  await page.goto(site.app + '/settings')
  await expect(choice).toHaveValue('media-player')
  await choice.selectOption('ripple')
  await page.reload()
  await expect(choice).toHaveValue('ripple')
  url.hash += '&anime=0'
  await page.goto(url.href)
  await expect(page.locator('main video')).toHaveCount(1)
  await expect(page.locator(widget)).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as Host).mounts ?? 0)).toBe(0)
  await page.locator('.video').hover()
  await page.getByLabel('Settings', { exact: true }).click()
  await page.getByRole('button', { name: 'Cadence Settings' }).click()
  await expect(page.locator('.layer-settings section.cadence')).toContainText('FlyHigh')
  await page.goto(site.app + '/settings')
  expect(await page.evaluate(() => (window as unknown as Host).prepares ?? [])).toEqual([])
  await choice.selectOption('media-player')
  await expect.poll(() => page.evaluate(() => (window as unknown as Host).prepares)).toEqual([['npm:@banou/media-player', { widget: 'player', protocol: 'fkn-video-player@1' }]])
  await page.goto(url.href)
  await expect(page.frameLocator(widget).locator('video')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('main video')).toHaveCount(0)
})
