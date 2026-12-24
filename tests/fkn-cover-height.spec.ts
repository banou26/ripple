// `@fkn/lib` writes how far FKN's folded bar reaches down some time after a page is drawn, so a header that made room for
// it moved, and everything below it.
import { expect, test } from './offline'

const SINTEL = Buffer.from('magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel').toString('base64')
const PAGES = [['/', 'header'], ['/settings', 'header'], ['/privacy', '.shell'], [`/download?magnet=${SINTEL}`, 'header'], [`/watch?magnet=${SINTEL}`, '.player-links']] as const

for (const [width, height, cover] of [[1440, 900, 16], [390, 844, 24]] as const) {
  test(`FKN's folded bar moves nothing at ${width} px`, async ({ page }) => {
    test.setTimeout(180_000)
    await page.setViewportSize({ width, height })
    for (const [path, top] of PAGES) {
      await page.goto(path)
      await expect(page.locator(top).first(), path).toBeVisible({ timeout: 60_000 })
      // in one step, so nothing else that comes in can move anything between the two looks
      const moved = await page.evaluate((px) => {
        const tops = () => [...document.querySelectorAll('body *')].map((element) => element.getBoundingClientRect().top)
        const before = tops()
        document.documentElement.style.setProperty('--fkn-cover-height', `${px}px`)
        return tops().filter((at, i) => at !== before[i]).length
      }, cover)
      expect(moved, `elements of ${path} that moved`).toBe(0)
    }
  })
}
