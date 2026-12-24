import type { Locator, Page } from '@playwright/test'

import { expect } from '@playwright/test'

/**
 * `seen`, which the page shows only after a wait of its own, with that wait passed at once: the page's clock is moved a second
 * at a time. `page.clock` has to be installed before the wait begins. The engine's worker keeps its own clock.
 */
export const afterItsWait = (page: Page, seen: Locator) => expect(async () => {
  await page.clock.runFor(1_000)
  await expect(seen).toBeVisible({ timeout: 100 })
}).toPass({ intervals: [20], timeout: 60_000 })
