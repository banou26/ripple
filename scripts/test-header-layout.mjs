// The header, across the widths where it used to fall apart.
//
// Three unshrinkable controls in one row (the input, Add, Open file) took every pixel out of the
// only flexible item: the field measured 52px at a 900px viewport and 34px at 800px, where the form
// overflowed and the document grew a horizontal scrollbar. The fix was not a wider field, it was
// putting the two buttons inside the field as icons so nothing competes with it for the row.
//
// So this asserts the thing that actually broke: the field keeps a width worth reading, and the
// document never scrolls sideways. A screenshot at each width is written for looking at.
//
// Headless: geometry and a picture, no transfer observed. Muted on the house rule.

import { chromium } from 'playwright'
import { spawn } from 'child_process'
import { readFileSync } from 'fs'

import { TEXT_FLOOR } from '../src/plugins/buttons.ts'

const PORT = 4603
const ORIGIN = `http://127.0.0.1:${PORT}`
const OUT = process.env.SHOT_DIR ?? '/tmp/claude-1000/-home-banou-dev-ripple'

// a wide window's: on a phone the field folds only where the row leaves it under 240 px, which
// tests/home-language.spec.ts measures
const WIDTHS = [1440, 1100, 900, 800, 720]

const serve = () => spawn('npx', ['serve', '-s', '-C', '-p', String(PORT), 'build'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
const stop = (p) => { try { process.kill(-p.pid, 'SIGTERM') } catch { try { p.kill() } catch {} } }

const waitUp = async () => {
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(ORIGIN)).ok) return } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('server never came up')
}

const measure = () => {
  const field = document.querySelector('header .field')
  const input = field?.querySelector("input:not([type='file'])")
  const icons = [...(field?.querySelectorAll('.icon') ?? [])]
  const doc = document.documentElement
  return {
    fieldWidth: field ? Math.round(field.getBoundingClientRect().width) : 0,
    inputWidth: input ? Math.round(input.getBoundingClientRect().width) : 0,
    icons: icons.length,
    // every icon has to be reachable, so none may be clipped out of the pill
    iconsInsideField: field
      ? icons.every((i) => {
          const a = i.getBoundingClientRect(); const b = field.getBoundingClientRect()
          return a.left >= b.left - 1 && a.right <= b.right + 1
        })
      : false,
    docOverflowX: doc.scrollWidth - doc.clientWidth,
    // the two that were removed; their absence is the ask
    hasAddButton: [...document.querySelectorAll('header button')].some((b) => b.textContent?.trim() === 'Add'),
    hasOpenFileButton: [...document.querySelectorAll('header *')].some((e) => e.textContent?.trim() === 'Open file'),
    shareLabel: [...document.querySelectorAll('header button')].map((b) => b.textContent?.trim()).find((t) => t?.includes('Share')) ?? null,
  }
}

// Confirm no FKN mark sits beside Ripple's brand in the header, the logo/wordmark is visible, clear of what follows,
// and the document never scrolls sideways.
const measureBrand = (selector) => {
  const brand = document.querySelector(selector)
  const rect = brand?.getBoundingClientRect()
  const next = brand?.nextElementSibling?.getBoundingClientRect()
  return {
    marks: document.querySelectorAll('header .powered').length,
    visible: !!rect && rect.width > 0 && rect.height > 0,
    overlaps: !!rect && !!next && rect.right > next.left && next.right > rect.left && rect.bottom > next.top && next.bottom > rect.top,
    docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
}

const NO_PEERS = 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000'

// three plugins' header buttons, kept in every language as the tab running the engine keeps them, so none connects
const keepPlugins = (languages) => new Promise((resolve, reject) => {
  const icon = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>')}`
  const opened = indexedDB.open('keyval-store')
  opened.onupgradeneeded = () => opened.result.createObjectStore('keyval')
  opened.onerror = () => reject(opened.error)
  opened.onsuccess = () => {
    const kept = Object.fromEntries([0, 1, 2].map((i) => [`npm:layout-plugin-${i}`, {
      name: `Layout plugin ${i}`,
      installedAt: i,
      locales: Object.fromEntries(languages.map((language) => [language, [
        { id: 'go', place: 'header', label: `Group by tracker ${i}`, icon },
        { id: 'find', place: 'add-field', label: `Find ${i}`, icon },
      ]])),
    }]))
    const writing = opened.result.transaction('keyval', 'readwrite')
    writing.objectStore('keyval').put(kept, 'ripple:plugin-buttons')
    writing.oncomplete = () => { opened.result.close(); resolve() }
    writing.onerror = () => reject(writing.error)
  }
})

const server = serve()
let code = 0
try {
  await waitUp()
  // the system Chrome when one is named, as playwright.config.ts does
  // reaching nothing off this machine, as tests/offline.ts keeps the specs: fkn.app's frames stay empty
  const browser = await chromium.launch({ headless: true, executablePath: process.env.RIPPLE_CHROME || undefined, args: ['--mute-audio', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] })
  const page = await browser.newPage({ viewport: { width: WIDTHS[0], height: 800 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(ORIGIN, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('header .field', { timeout: 30_000 })

  // every language offered, Hebrew last for the control below: one that mirrors the header would run off its other side
  const offered = JSON.parse(readFileSync(new URL('../src/i18n/offered.json', import.meta.url), 'utf8'))
  for (const language of [...offered.filter((tag) => tag !== 'he'), 'he']) {
    await page.evaluate((language) => localStorage.setItem('ripple:language', language), language)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`html[lang="${language}"] header .field`, { timeout: 30_000 })
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 })
      await page.waitForTimeout(150)
      const m = await page.evaluate(measure)
      if (width === 1440 || width === 800 || width === 420) {
        await page.screenshot({ path: `${OUT}/header-${language}-${width}.png`, clip: { x: 0, y: 0, width, height: 120 } })
      }
      const bad = []
      if (m.docOverflowX !== 0) bad.push(`document scrolls sideways by ${m.docOverflowX}px`)
      if (m.inputWidth < TEXT_FLOOR) bad.push(`the text is only ${m.inputWidth}px, under the ${TEXT_FLOOR}px floor`)
      if (m.icons !== 2 && m.icons !== 3) bad.push(`expected 2 or 3 icons, saw ${m.icons}`)
      if (!m.iconsInsideField) bad.push('an icon is clipped out of the pill')
      if (m.hasAddButton) bad.push('the Add button is still there')
      if (m.hasOpenFileButton) bad.push('the Open file button is still there')
      console.log(`${language.padEnd(7)} ${String(width).padStart(4)}px  field=${String(m.fieldWidth).padStart(4)} text=${String(m.inputWidth).padStart(4)} icons=${m.icons} overflowX=${m.docOverflowX} share=${JSON.stringify(m.shareLabel)}  ${bad.length ? 'FAIL: ' + bad.join('; ') : 'PASS'}`)
      if (bad.length) code = 1
    }
  }
  // with plugins' buttons before Create, in every language: the text keeps its floor, on a row of its own when need be
  await page.evaluate(keepPlugins, offered)
  for (const language of [...offered.filter((tag) => tag !== 'he'), 'he']) {
    await page.evaluate((language) => localStorage.setItem('ripple:language', language), language)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`html[lang="${language}"] header .plugins .plugin-more`, { timeout: 30_000 })
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 })
      await page.waitForTimeout(150)
      const m = await page.evaluate(measure)
      const plugins = await page.evaluate(() => [...document.querySelectorAll('header .plugins button')].map((b) => b.getBoundingClientRect())
        .every((box) => box.width > 0 && box.left >= 0 && box.right <= document.documentElement.clientWidth))
      if (width === 1440 || width === 800) await page.screenshot({ path: `${OUT}/header-plugins-${language}-${width}.png`, clip: { x: 0, y: 0, width, height: 160 } })
      const bad = []
      if (m.docOverflowX !== 0) bad.push(`document scrolls sideways by ${m.docOverflowX}px`)
      if (m.inputWidth < TEXT_FLOOR) bad.push(`the text is only ${m.inputWidth}px, under the ${TEXT_FLOOR}px floor`)
      if (!m.iconsInsideField) bad.push('an icon is clipped out of the pill')
      if (!plugins) bad.push('a plugin button is not whole in the window')
      console.log(`plugins ${language.padEnd(7)} ${String(width).padStart(4)}px  text=${String(m.inputWidth).padStart(4)} overflowX=${m.docOverflowX}  ${bad.length ? 'FAIL: ' + bad.join('; ') : 'PASS'}`)
      if (bad.length) code = 1
    }
  }

  // clear plugins before the bare-field typed/cleared icon count check below
  await page.evaluate(() => new Promise((resolve, reject) => {
    const opened = indexedDB.open('keyval-store')
    opened.onerror = () => reject(opened.error)
    opened.onsuccess = () => {
      const tx = opened.result.transaction('keyval', 'readwrite')
      tx.objectStore('keyval').delete('ripple:plugin-buttons')
      tx.oncomplete = () => { opened.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('header .field', { timeout: 30_000 })

    // the control: right to left too, a row wider than the window scrolls the page sideways, past its left edge
  await page.evaluate(() => { document.querySelector('header form').style.minWidth = '100vw' })
  const past = await page.evaluate(measure)
  await page.evaluate(() => { document.querySelector('header form').style.minWidth = '' })
  console.log(`control  he, a row past the window  overflowX=${past.docOverflowX}  ${past.docOverflowX > 0 ? 'PASS' : 'FAIL: the sideways scroll check cannot see it'}`)
  if (past.docOverflowX <= 0) code = 1
  await page.evaluate(() => localStorage.removeItem('ripple:language'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('html[lang="en"] header .field', { timeout: 30_000 })

  // Typing changes the control: a clear button appears and the submit stops being dead. Both were
  // words before and are now shapes, so whether they show up at the right moment is the whole of
  // whether this reads as a control at all.
  await page.setViewportSize({ width: 1440, height: 800 })
  // the FKN bar shows a 3s intro on arrival and then folds; waiting it out is only so the picture
  // below is of ripple's header rather than of the platform chrome sitting over it
  await page.waitForTimeout(4_000)
  await page.fill("header .field input:not([type='file'])", 'magnet:?xt=urn:btih:0000')
  await page.waitForTimeout(150)
  const typed = await page.evaluate(() => {
    const field = document.querySelector('header .field')
    const icons = [...(field?.querySelectorAll('.icon') ?? [])]
    const submit = field?.querySelector('button[type="submit"]')
    return {
      icons: icons.length,
      labels: icons.map((i) => i.getAttribute('aria-label')),
      submitEnabled: submit ? !submit.disabled : false,
    }
  })
  await page.screenshot({ path: `${OUT}/header-typed.png`, clip: { x: 0, y: 0, width: 1440, height: 120 } })

  const bad = []
  if (typed.icons !== 3) bad.push(`expected 3 icons once typing, saw ${typed.icons}`)
  if (!typed.labels.includes('Clear')) bad.push(`no Clear button: ${JSON.stringify(typed.labels)}`)
  if (!typed.submitEnabled) bad.push('the submit is still disabled with a magnet in the field')
  console.log(`typed        icons=${typed.icons} ${JSON.stringify(typed.labels)} submitEnabled=${typed.submitEnabled}  ${bad.length ? 'FAIL: ' + bad.join('; ') : 'PASS'}`)
  if (bad.length) code = 1

  // and clearing puts it back, including the focus, so the next paste goes where they are looking
  await page.click('header .field button[aria-label="Clear"]')
  await page.waitForTimeout(150)
  const cleared = await page.evaluate(() => {
    const input = document.querySelector("header .field input:not([type='file'])")
    return {
      value: input?.value ?? null,
      icons: document.querySelectorAll('header .field .icon').length,
      focused: document.activeElement === input,
    }
  })
  const badClear = []
  if (cleared.value !== '') badClear.push(`field still holds ${JSON.stringify(cleared.value)}`)
  if (cleared.icons !== 2) badClear.push(`clear button did not go away, ${cleared.icons} icons`)
  if (!cleared.focused) badClear.push('focus was not returned to the field')
  console.log(`cleared      value=${JSON.stringify(cleared.value)} icons=${cleared.icons} focused=${cleared.focused}  ${badClear.length ? 'FAIL: ' + badClear.join('; ') : 'PASS'}`)
  if (badClear.length) code = 1

  for (const [name, path, selector, widths] of [['home', '/', 'header .logo', [1440, 1024, 390]], ['download', `/download?magnet=${Buffer.from(NO_PEERS).toString('base64')}`, 'header .wordmark', [1440, 1024, 390]]]) {
    const label = String(name)
    const target = String(selector)
    for (const width of widths) {
      await page.setViewportSize({ width: Number(width), height: 800 })
      await page.goto(ORIGIN + String(path), { waitUntil: 'domcontentloaded' })
      await page.waitForSelector(target, { timeout: 30_000 })
      const m = await page.evaluate(measureBrand, target)
      const bad = []
      if (m.marks !== 0) bad.push(`found ${m.marks} FKN mark(s) beside the logo`)
      if (!m.visible) bad.push(`brand selector ${target} is not visible`)
      if (m.overlaps) bad.push('the brand runs into what follows it')
      if (m.docOverflowX !== 0) bad.push(`document scrolls sideways by ${m.docOverflowX}px`)
      if (width === 1440 || width === 390) await page.screenshot({ path: `${OUT}/brand-${label}-${width}.png`, clip: { x: 0, y: 0, width: Math.min(Number(width), 520), height: 200 } })
      console.log(`brand ${label.padEnd(8)} ${String(width).padStart(4)}px  ${JSON.stringify(m)}  ${bad.length ? 'FAIL: ' + bad.join('; ') : 'PASS'}`)
      if (bad.length) code = 1
    }
  }

  // framed by another origin (localhost against 127.0.0.1, the same server), the download page leaves the mark to the
  // page around it; the unframed runs above are the control that this selector finds one
  await page.setViewportSize({ width: 1440, height: 800 })
  await page.goto(ORIGIN, { waitUntil: 'domcontentloaded' })
  await page.evaluate((src) => {
    const frame = document.createElement('iframe')
    frame.src = src
    frame.style.cssText = 'position: fixed; inset: 0; width: 100%; height: 100%; border: 0; z-index: 9999'
    document.body.append(frame)
  }, `http://localhost:${PORT}/download?magnet=${Buffer.from(NO_PEERS).toString('base64')}`)
  // the page's own FKN frames are iframes too
  const framed = page.frameLocator('iframe[src*="localhost"]')
  // the wordmark opens a new tab only when the page knows it is framed
  const knowsFramed = await framed.locator('header .wordmark[target="_blank"]').waitFor({ timeout: 30_000 }).then(() => true, () => false)
  const marks = await framed.locator('header .powered').count()
  const badFramed = []
  if (!knowsFramed) badFramed.push('the framed page never drew a header that knows it is framed')
  if (marks) badFramed.push(`the framed page shows ${marks} FKN mark(s)`)
  console.log(`mark framed  download  marks=${marks}  ${badFramed.length ? 'FAIL: ' + badFramed.join('; ') : 'PASS'}`)
  if (badFramed.length) code = 1

  if (errors.length) { console.log(`page errors: ${errors.slice(0, 3).join(' | ')}`); code = 1 }
  await browser.close()
} finally {
  stop(server)
}
process.exit(code)
