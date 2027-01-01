import { expect, test } from './offline'

const MAGNET = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel'

test('first-run system check strip is non-blocking, opens the dialog, and stays dismissed', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))

  await page.goto('/')
  const strip = page.locator('.setup-check')
  await expect(strip).toBeVisible({ timeout: 15_000 })
  await expect(strip.getByRole('button', { name: 'Run check' })).toBeVisible()
  await expect(strip.getByRole('button', { name: 'Dismiss' })).toBeVisible()

  await strip.getByRole('button', { name: 'Dismiss' }).click()
  await expect(strip).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('ripple:setup-check-seen'))).toBe('1')

  await page.reload()
  await expect(page.locator('.sample')).toBeVisible({ timeout: 15_000 })
  await expect(strip).toHaveCount(0)

  expect(errors).toEqual([])
})

test('direct magnet and /watch launches suppress the first-run system check strip', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))

  await page.goto(`/?add=${encodeURIComponent(MAGNET)}`)
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.setup-check')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)

  await page.goto(`/?magnet=${encodeURIComponent(MAGNET)}`)
  await expect(page.locator('.torrent').first()).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.setup-check')).toHaveCount(0)

  await page.goto(`/watch#magnet=${encodeURIComponent(MAGNET)}`)
  await expect(page.locator('.setup-check')).toHaveCount(0)

  expect(errors).toEqual([])
})

test('on-demand System check opens from Settings and renders all three diagnostic rows', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))

  await page.goto('/settings')
  const row = page.locator('main .folder', { hasText: 'System check' })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Run check' }).click()

  const dialog = page.getByRole('dialog', { name: 'System check' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Storage')).toBeVisible()
  await expect(dialog.getByText('Inbound port')).toBeVisible()
  await expect(dialog.getByText('Connection speed')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Run again' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)

  expect(errors).toEqual([])
})
