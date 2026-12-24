import type { Locator, Page } from '@playwright/test'

import { expect } from '@playwright/test'

import { afterItsWait } from './page-clock'

export const sampleOffer = (page: Page) => page.getByRole('button', { name: 'Add Sintel' })

/** Opens the library as a first visit does, at its offer, which waits for a cloud restore for the 8 s of DEMO_GRACE. */
export const openAtOffer = async (page: Page) => {
  await page.clock.install()
  await page.goto('/')
  await afterItsWait(page, sampleOffer(page))
}

/**
 * Takes the first-run offer, which is how a fresh profile gets a row: Sintel from the bundled
 * `.torrent`, so its metadata is there at once and its web seed needs no swarm.
 *
 * Only the tab hosting the engine shows the offer ({@link openAtOffer}). `pause` stops the sample straight after, for a
 * spec that needs a row rather than a transfer, so a run does not pull 129 MB per spec.
 */
export const addSample = async (page: Page, { pause = false } = {}): Promise<Locator> => {
  await sampleOffer(page).click({ timeout: 60_000 })
  const row = page.locator('.torrent').first()
  await expect(row.locator('.title strong')).toHaveText('Sintel', { timeout: 30_000 })
  if (pause) {
    await row.getByRole('button', { name: 'Pause' }).click({ timeout: 30_000 })
    await expect(row.locator('.badge')).toHaveText('Paused')
  }
  return row
}
