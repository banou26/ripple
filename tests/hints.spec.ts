/*
 * The hints that replaced the native `title` attribute.
 *
 * Two properties, and both are the reason for replacing it. `title` waits about a second before the
 * browser draws it, and the browser positions it wherever it likes, which near a window edge means
 * off the edge with the text cut off. Neither is adjustable from the page.
 *
 * So both are MEASURED here rather than assumed from a prop: how long a hint takes to appear, and
 * whether the chip stays inside the window. The viewport is deliberately narrow, because a hint only
 * runs off an edge when there is an edge close enough to run off.
 *
 * Headless: this is a layout and timing measurement, not a transfer.
 */
import { expect, test } from './offline'

import { addSample, openAtOffer } from './sample-offer'

/** Comfortably under the native delay, and far enough over zero to survive a busy machine. */
const INSTANT_MS = 500

const CHIP = '.react-tooltip'
const MAGNET = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel'
const DOWNLOAD_PAGE = `/download?magnet=${Buffer.from(MAGNET).toString('base64')}`

test.use({ viewport: { width: 720, height: 620 } })

test('a hint appears at once, and never leaves the page', async ({ page }) => {
  test.setTimeout(240_000)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))

  await openAtOffer(page)
  await addSample(page, { pause: true })
  await expect(page.locator('.stats')).toBeVisible({ timeout: 60_000 })

  /*
   * NOTHING carries a native title any more, which is the half a screenshot cannot show. A leftover
   * one would draw the browser's own slow tooltip beside the new one, and only on hover.
   */
  const natives = await page.locator('[title]:not(iframe)').count()
  expect(natives, 'a native title survived, so the browser will draw its own tooltip too').toBe(0)

  const anchors = page.locator('[data-tooltip-id="ripple-hint"]')
  const total = await anchors.count()
  expect(total, 'no hints were found at all, so this test would pass by checking nothing').toBeGreaterThan(4)

  const viewport = page.viewportSize()!
  const skipped: string[] = []
  let measured = 0
  let fastest = Number.POSITIVE_INFINITY

  for (let i = 0; i < total; i++) {
    const anchor = anchors.nth(i)
    const content = await anchor.getAttribute('data-tooltip-content')
    if (!content) continue

    await page.mouse.move(1, 1)
    await expect(page.locator(CHIP)).toHaveCount(0, { timeout: 3_000 }).catch(() => {})

    const started = Date.now()
    const opened = await anchor.scrollIntoViewIfNeeded()
      .then(() => anchor.hover({ timeout: 2_000 }))
      .then(() => page.locator(CHIP).first().waitFor({ state: 'visible', timeout: INSTANT_MS }))
      .then(() => true, () => false)
    if (!opened) {
      // a control that cannot be hovered at all, such as the hidden input behind a file label
      skipped.push(`${i}:${content.slice(0, 24)}`)
      continue
    }
    fastest = Math.min(fastest, Date.now() - started)

    const box = await page.locator(CHIP).first().boundingBox()
    expect(box, `hint ${i} has no box`).toBeTruthy()
    const { x, y, width, height } = box!

    /*
     * INSIDE THE WINDOW on every side. One pixel of slack for subpixel rounding and no more: the
     * whole complaint about the native tooltip is that it hangs off the edge.
     */
    const where = `hint ${i} (${content.slice(0, 30)}) at ${JSON.stringify(box)}`
    expect(x, `${where} runs off the left`).toBeGreaterThanOrEqual(-1)
    expect(y, `${where} runs off the top`).toBeGreaterThanOrEqual(-1)
    expect(x + width, `${where} runs off the right of a ${viewport.width}px window`).toBeLessThanOrEqual(viewport.width + 1)
    expect(y + height, `${where} runs off the bottom of a ${viewport.height}px window`).toBeLessThanOrEqual(viewport.height + 1)
    measured++
  }

  console.log('[hints]', JSON.stringify({ total, measured, fastestMs: fastest, skipped }))
  await page.screenshot({ path: 'test-results/hints.png' })

  /*
   * A floor on how much was actually checked, so a change that stopped hints opening cannot pass by
   * skipping everything. The skips are printed rather than swallowed. Measured 2026-10-11, once the
   * explanatory hints were cut: 7 to 9 anchors on this page across two runs, 5 to 7 of them hoverable.
   */
  expect(measured, `only ${measured} hints were measured; skipped ${JSON.stringify(skipped)}`).toBeGreaterThan(2)
  expect(fastest, 'no hint opened quickly, which is the whole point of replacing title').toBeLessThan(INSTANT_MS)
  expect(errors).toEqual([])
})

/*
 * And on the OTHER routes, because the tooltip is mounted once at the router root rather than by
 * each page. A route that had to remember to mount its own would show no hints at all when it
 * forgot, which looks exactly like hints not being wired up.
 */
test('hints work on the download page too, which mounts none of its own', async ({ page }) => {
  test.setTimeout(120_000)
  await page.goto(DOWNLOAD_PAGE)

  const anchor = page.locator('[data-tooltip-id="ripple-hint"]').first()
  await expect(anchor).toBeVisible({ timeout: 60_000 })
  expect(await page.locator('[title]:not(iframe)').count()).toBe(0)

  await anchor.hover()
  const chip = page.locator(CHIP).first()
  await expect(chip).toBeVisible({ timeout: INSTANT_MS })

  const box = (await chip.boundingBox())!
  const viewport = page.viewportSize()!
  expect(box.x).toBeGreaterThanOrEqual(-1)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box.y).toBeGreaterThanOrEqual(-1)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)
})

/* A dialog hands the focus back to the button that opened it, and that is nobody asking what the button is. */
test('no hint is left beside a button once its dialog has closed', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari gives a button no focus when it is clicked, so none comes back to it')
  await page.goto('/')
  const button = page.getByRole('button', { name: 'Create a torrent' })
  const chip = page.locator(CHIP)
  await button.click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(button).toBeFocused()
  await page.mouse.move(1, 600)
  await page.waitForTimeout(INSTANT_MS)
  await expect(chip).toHaveCount(0)
  // the control: the same button, come to with the keyboard
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(button).toBeFocused()
  await expect(chip).toBeVisible()
})

/*
 * A hover that lands as the chip ends its fade out. Measured 2026-11-21 under load: the fade's end, or the timer
 * react-tooltip keeps beside it, removed the chip while the hover's show waited on its own 10 ms timer, and no chip
 * came at all. The fade is drawn out and the clock held, as a busy page holds those timers, so every run lands there.
 */
for (const [removal, ending] of [['fade', 'its fade out ends'], ['timer', 'its fade out\'s timer goes off']] as const) {
  test(`a hint hovered again as ${ending} comes back`, async ({ page }) => {
    test.setTimeout(120_000)
    await page.clock.install()
    await page.goto(DOWNLOAD_PAGE)
    const anchor = page.locator('[data-tooltip-id="ripple-hint"]').first()
    await expect(anchor).toBeVisible({ timeout: 60_000 })
    const chip = page.locator(CHIP)
    await anchor.hover()
    await expect(chip).toHaveClass(/react-tooltip__show/)

    // by a rule: with react-tooltip's variable set anew, Firefox 159 drops the transition whole
    await page.addStyleTag({ content: '.react-tooltip__closing { transition-duration: 5s !important }' })
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
    await page.mouse.move(0, 0)
    await page.clock.runFor(10)
    await expect(chip).toHaveClass(/react-tooltip__closing/)
    // the timer goes off 175 ms into the fade, before a show asked for at 170 ms
    if (removal === 'timer') await page.clock.runFor(170)
    const faded = removal === 'fade' && chip.evaluate(element =>
      new Promise(resolve => element.addEventListener('transitionend', resolve, { once: true })))
    await anchor.hover()
    await expect(chip, 'the control: the hover lands inside the fade').toHaveClass(/react-tooltip__closing/)
    if (faded) await faded
    else await page.clock.runFor(10)
    await page.clock.resume()
    await expect(chip).toHaveClass(/react-tooltip__show/)
  })
}
