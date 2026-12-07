/*
 * Clearance for the folded Auto-hide FKN bar handle (--fkn-cover-height, set by @fkn/lib >= 0.9.95).
 * When --fkn-cover-height is set on <html>, top controls keep top padding >= max(own padding, var(--fkn-cover-height, 0px))
 * while reserving nothing when the variable is absent (Docked, Floating, framed, or older @fkn/lib).
 */
import type { Page } from '@playwright/test'

import { expect, test } from './offline'

const SINTEL = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel'
const DOWNLOAD_URL = `/download?magnet=${Buffer.from(SINTEL).toString('base64')}`

const visibleHeaderControls = async (page: Page) => page.locator('header').evaluate((header) =>
  [...header.querySelectorAll('a, button, input:not([type="file"])')]
    .map((el) => {
      const box = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return {
        label: (el.getAttribute('aria-label') || el.textContent || el.className || el.tagName).trim().slice(0, 40),
        top: Math.round(box.top * 10) / 10,
        width: Math.round(box.width * 10) / 10,
        height: Math.round(box.height * 10) / 10,
        visible: style.visibility !== 'hidden' && style.opacity !== '0' && box.width > 0 && box.height > 0,
      }
    })
    .filter((item) => item.visible),
)

const headerMetrics = async (page: Page) => page.locator('header').evaluate((header) => {
  const box = header.getBoundingClientRect()
  const style = getComputedStyle(header)
  return {
    paddingTop: style.paddingTop,
    height: Math.round(box.height * 10) / 10,
    sideways: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  }
})

const setCover = (page: Page, px: number | null) => page.evaluate((value) => {
  if (value === null) document.documentElement.style.removeProperty('--fkn-cover-height')
  else document.documentElement.style.setProperty('--fkn-cover-height', `${value}px`)
}, px)

test.describe('FKN folded bar handle cover clearance', () => {
  for (const { viewport, cover, homeDefaultPad, settingsDefaultPad } of [
    { viewport: { width: 1440, height: 900 }, cover: 16, homeDefaultPad: '12px', settingsDefaultPad: '12px' },
    { viewport: { width: 390, height: 844 }, cover: 24, homeDefaultPad: '8px', settingsDefaultPad: '8px' },
  ]) {
    test(`clears --fkn-cover-height ${cover}px at ${viewport.width}x${viewport.height} across top-level headers and preserves defaults when absent`, async ({ page }) => {
      test.setTimeout(120_000)
      await page.setViewportSize(viewport)

      for (const route of [
        { path: '/', defaultPad: homeDefaultPad },
        { path: '/settings', defaultPad: settingsDefaultPad },
        { path: DOWNLOAD_URL, defaultPad: '10px' },
      ]) {
        await page.goto(route.path)
        await expect(page.locator('header')).toBeVisible({ timeout: 60_000 })

        await setCover(page, null)
        const base = await headerMetrics(page)
        expect(base.paddingTop, `${route.path} at ${viewport.width}: default padding-top`).toBe(route.defaultPad)
        expect(base.sideways, `${route.path} at ${viewport.width}: no horizontal overflow`).toBe(0)

        await setCover(page, cover)
        const padded = await headerMetrics(page)
        expect(parseFloat(padded.paddingTop), `${route.path} at ${viewport.width}: padded at least to cover`).toBeGreaterThanOrEqual(cover)
        expect(padded.sideways, `${route.path} at ${viewport.width}: no horizontal overflow under cover`).toBe(0)

        const controls = await visibleHeaderControls(page)
        expect(controls.length, `${route.path} at ${viewport.width}: header controls present`).toBeGreaterThan(0)
        for (const control of controls) {
          expect(control.top, `${route.path} at ${viewport.width}: ${control.label} sits below ${cover}px cover`).toBeGreaterThanOrEqual(cover)
        }
      }
    })
  }

  test('phone unfolded search field stays below the 24px cover without resizing the header', async ({ page }) => {
    test.setTimeout(120_000)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await expect(page.locator('header')).toBeVisible({ timeout: 60_000 })

    await setCover(page, 24)
    const folded = await headerMetrics(page)

    const input = page.locator('header form input:not([type=file])')
    await input.focus()
    await input.fill('sintel')

    await expect(page.locator('header')).toHaveAttribute('data-searching', 'true')
    const unfolded = await headerMetrics(page)
    expect(unfolded.height, 'unfolding phone search keeps header height unchanged').toBe(folded.height)
    expect(unfolded.sideways).toBe(0)

    const fieldTop = await page.locator('header .field').evaluate((el) => Math.round(el.getBoundingClientRect().top * 10) / 10)
    expect(fieldTop, 'unfolded phone search field sits below 24px cover').toBeGreaterThanOrEqual(24)
  })
})
