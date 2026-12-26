/*
 * A person whose storage is full comes back to Ripple to make room: their list is there, and what they remove stays removed.
 * Chromium refuses every new file then, also the one by which Ripple finds out whether it may store any.
 */
import type { Page } from '@playwright/test'

import { expect, test } from './offline'

const row = (page: Page, name: string) => page.locator('main .torrent').filter({ has: page.locator('.title strong', { hasText: name }) })

test('opens with its list where the storage is full, and what is removed stays removed', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'no other browser lets a test set the quota')
  await context.addInitScript(() => {
    localStorage.setItem('ripple:demo-seeded', '1')
    localStorage.setItem('ripple:add-dialog', '0')
  })
  await page.goto('/')
  for (const [i, name] of ['Goes', 'Stays'].entries()) {
    const field = page.getByPlaceholder('Add a magnet link')
    await field.fill(`magnet:?xt=urn:btih:${String(i + 1).repeat(40)}&dn=${name}`)
    await field.press('Enter')
    await expect(row(page, name)).toBeVisible()
  }

  const session = await context.newCDPSession(page)
  await session.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin, quotaSize: 1 })
  await page.reload()
  const wrote = await page.evaluate(async () => (await caches.open('full')).put('/x', new Response('x')).then(() => 'kept', (error: DOMException) => error.name))
  expect(wrote, 'the control: the storage is full').toBe('QuotaExceededError')
  await expect(row(page, 'Goes')).toBeVisible()
  // a row has its menu once the engine has the torrent
  await expect(row(page, 'Goes')).not.toHaveClass(/starting/)
  await row(page, 'Goes').locator('.title').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Remove/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Remove/ }).click()
  await expect(row(page, 'Goes')).toHaveCount(0)

  await page.reload()
  await expect(row(page, 'Stays')).toBeVisible()
  await expect(row(page, 'Goes')).toHaveCount(0)
})
