// What a person asked of their system: a high contrast theme (Windows has them), which replaces the page's own colours, and less motion.
import type { Locator } from '@playwright/test'

import { expect, test } from './offline'

test('a high contrast theme shows which view is chosen, and which torrent is ticked', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit has no forced colours')
  await page.addInitScript(() => localStorage.setItem('ripple:demo-seeded', '1'))
  await page.emulateMedia({ forcedColors: 'active' })
  await page.goto('/')
  await page.locator('label.file-button input[type="file"]').setInputFiles('src/assets/sintel.torrent')
  const background = (el: Locator) => el.evaluate((node) => getComputedStyle(node).backgroundColor)
  const [cards, table] = [page.getByRole('button', { name: 'Cards' }), page.getByRole('button', { name: 'Table' })]
  const tick = page.locator('.torrent input[type="checkbox"]')
  const [chosen, plain] = [await background(cards), await background(table)]
  expect(chosen).not.toBe(plain)
  expect(await background(tick)).not.toBe(chosen)
  await tick.click()
  expect(await background(tick)).toBe(chosen)
  await table.click()
  await expect.poll(() => background(table)).toBe(chosen)
  await expect.poll(() => background(cards)).toBe(plain)
})

test('nothing breathes or slides for a person who asked for less motion', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ripple:demo-seeded', '1'))
  await page.goto('/')
  await page.locator('label.file-button input[type="file"]').setInputFiles('src/assets/sintel.torrent')
  const row = page.locator('.torrent')
  await expect(row.locator('.badge')).toHaveText('Downloading', { timeout: 30_000 })
  const moves = async () => {
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy magnet' }).click()
    await expect(page.locator('.toast')).toBeVisible()
    return page.evaluate(() => [
      getComputedStyle(document.querySelector('.torrent .badge')!, '::before').animationName,
      getComputedStyle(document.querySelector('.toast')!).animationName,
    ].map((name) => name !== 'none'))
  }
  expect(await moves()).toEqual([true, true])
  await expect(page.locator('.toast')).toHaveCount(0)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await moves()).toEqual([false, false])
})
