import type { Page } from '@playwright/test'
import type { Rollup } from 'vite'

import { build } from 'vite'

// one file, as the served build carries no node_modules, and in memory, as workers would write it over each other
const bundle = async () => {
  const [built] = await build({
    configFile: false,
    logLevel: 'warn',
    build: { write: false, minify: false, lib: { entry: 'tests/remote-harness.ts', formats: ['es'] } },
  }) as Rollup.RollupOutput[]
  return built!.output[0].code
}
let bundled: ReturnType<typeof bundle> | undefined

/** Puts `window.mediaPlayer` on the page, for one that frames ripple's player and drives it. */
export const loadMediaPlayer = async (page: Page) => {
  const body = await (bundled ??= bundle())
  // from the page's own origin, as its CSP takes no other script
  await page.route('**/remote-harness.js', route => route.fulfill({ body, contentType: 'text/javascript' }))
  await page.addScriptTag({ url: '/remote-harness.js', type: 'module' })
  await page.waitForFunction(() => typeof window.mediaPlayer === 'function', null, { timeout: 10_000 })
}
