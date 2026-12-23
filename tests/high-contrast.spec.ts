// A high contrast theme (Windows has them) replaces the page's own colours, and what is chosen has to show in it too.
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
  expect(await background(cards)).toBe(plain)
})
