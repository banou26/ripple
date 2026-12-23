// A magnet link pressed on any web page opens Ripple at /?magnet=, and any page can open that address by itself too. So
// Ripple asks before it adds one, until the person tells it not to. Nobody here has the torrents, so no file list comes.
import type { Page } from '@playwright/test'

import { expect, test } from './offline'

const magnetOf = (digit: string, name: string) => `magnet:?xt=urn:btih:${digit.repeat(40)}&dn=${name}`
const press = (page: Page, magnet: string, referer?: string) => page.goto(`/?magnet=${encodeURIComponent(magnet)}`, { referer })

test.beforeEach(({ page }) => page.addInitScript(() => localStorage.setItem('ripple:demo-seeded', '1')))

test('a magnet link asks first, and is added on Add though nobody has sent its files', async ({ page }) => {
  await press(page, magnetOf('a', 'Refused'), 'https://example.org/list')
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('h2')).toHaveText('Refused')
  await expect(dialog.getByText('Sent here by https://example.org')).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)

  await press(page, magnetOf('b', 'Taken'))
  await expect(dialog.locator('h2')).toHaveText('Taken')
  await expect(dialog.getByText('Opened from a link')).toBeVisible()
  await expect(dialog.getByText('Loading the file list...')).toBeVisible()
  await dialog.getByRole('checkbox', { name: 'Start downloading' }).uncheck()
  await dialog.getByRole('button', { name: 'Add torrent' }).click()
  const row = page.locator('.torrent')
  await expect(row.locator('.title strong')).toHaveText(['Taken'], { timeout: 30_000 })
  await expect(row.locator('.badge')).toHaveText('Paused')

  // as it was asked to on the next visit too, and the link is spent
  await page.reload()
  await expect(row.locator('.title strong')).toHaveText(['Taken'], { timeout: 30_000 })
  await expect(row.locator('.badge')).toHaveText('Paused')
  await expect(dialog).toHaveCount(0)
})

test('"Don\'t ask again" adds the magnet links after it at once, until the settings ask again', async ({ page }) => {
  await press(page, magnetOf('a', 'First'))
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('h2')).toHaveText('First')
  await dialog.getByRole('checkbox', { name: 'Don\'t ask again' }).check()
  await dialog.getByRole('button', { name: 'Add torrent' }).click()
  await expect(page.locator('.torrent .title strong')).toHaveText(['First'], { timeout: 30_000 })

  await press(page, magnetOf('b', 'Second'))
  await expect(page.locator('.torrent')).toHaveCount(2, { timeout: 30_000 })
  await expect(dialog).toHaveCount(0)

  await page.getByRole('link', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Start straight away' }).click()
  await expect(page.getByRole('button', { name: 'Ask what to download' })).toBeVisible()
  await press(page, magnetOf('c', 'Third'))
  await expect(dialog.locator('h2')).toHaveText('Third')
  await expect(dialog.getByRole('checkbox', { name: 'Don\'t ask again' })).not.toBeChecked()
})
