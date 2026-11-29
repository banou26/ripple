import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { defineConfig } from 'vite-plus'

/**
 * What the app addresses by fixed path, and roughly how big each should be.
 *
 * A jassub upgrade that renames or splits any of these would still build cleanly and would still
 * write SOMETHING here, and the app would then ask for a file that is not there. The floor sizes
 * catch the other half of it, an emitted stub where a real artefact belongs.
 */
const EXPECTED: [string, number][] = [
  ['worker.js', 20_000],
  ['jassub-worker-modern.js', 50_000],
  ['jassub-worker-modern.wasm', 1_000_000],
  ['jassub-worker.js', 50_000],
  ['jassub-worker.wasm', 1_000_000],
  ['default.woff2', 50_000],
  ['noto-sans-jp.otf', 2_000_000],
]

/**
 * A second build pass, for jassub's assets only.
 *
 * See `src/jassub-assets.ts` for why they cannot go through the app's own build. What matters here is
 * that the output names are stable, so the app can address them by a fixed path instead of a hash it
 * would have to be told about.
 */
export default defineConfig({
  plugins: [{
    name: 'jassub-assets-are-really-there',
    closeBundle () {
      const dir = 'build/jassub'
      for (const [name, floor] of EXPECTED) {
        const path = join(dir, name)
        if (!existsSync(path)) throw new Error(`jassub asset pass emitted no ${path}; the app addresses it by that exact name`)
        const { size } = statSync(path)
        if (size < floor) throw new Error(`${path} is ${size} bytes, under the ${floor} floor; that is a stub rather than the real artefact`)
      }
      // Chromium DirectComposition / MPO overlays fed by `desynchronized: true`
      // on OffscreenCanvas can blank the video plane beneath ASS subtitles.
      const worker = readFileSync(join(dir, 'worker.js'), 'utf8')
      if (/desynchronized\s*:\s*(?:!0|true)\b/.test(worker)) {
        throw new Error('build/jassub/worker.js still enables desynchronized canvas contexts')
      }
      const disabledCount = (worker.match(/desynchronized\s*:\s*(?:!1|false)\b/g) ?? []).length
      if (disabledCount < 3) {
        throw new Error(`expected at least 3 disabled desynchronized canvas contexts in build/jassub/worker.js, found ${disabledCount}`)
      }
    },
  }],
  // The worker gets its own output names too: vite names worker chunks from `worker.rollupOptions`
  // and not from `build.rollupOptions`, so leaving this out emits `assets/worker-<hash>.js` however
  // the main output is configured.
  worker: {
    format: 'es',
    plugins: () => [{
      name: 'jassub-no-desynchronized',
      transform (code, id) {
        if (!/[\\/]jassub[\\/]/.test(id)) return null
        const next = code.replace(/desynchronized\s*:\s*true\b/g, 'desynchronized: false')
        return next === code ? null : { code: next, map: null }
      },
    }],
    rollupOptions: {
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
  build: {
    outDir: 'build/jassub',
    target: 'esnext',
    emptyOutDir: true,
    // public/ is the app build's, already at the root of build/
    copyPublicDir: false,
    rollupOptions: {
      input: { 'jassub-assets': 'src/jassub-assets.ts' },
      preserveEntrySignatures: 'allow-extension',
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
})
