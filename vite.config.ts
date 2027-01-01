import { readFile } from 'fs/promises'
import { defineConfig, lazyPlugins } from 'vite-plus'
import react from '@vitejs/plugin-react'
import { playwright } from 'vite-plus/test/browser-playwright'
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import jassubOwnAssets from './vite-plugin-jassub-own-assets.mjs'
import { bundleSw } from './scripts/build-sw.mjs'
import { MESSAGE_RULES } from './scripts/i18n-check.mjs'

// Node reads its default locale (Intl's, navigator.languages) from the environment once, as a worker starts, so the
// test runner sets it here, before any worker: a runner's own locale never changes what a unit test reads
if (process.env.VITEST) process.env.LC_ALL = 'en_US.UTF-8'

/** system Chrome, because playwright's own browser download does not work on NixOS */
const findChrome = () => {
  if (process.env.RIPPLE_CHROME) return process.env.RIPPLE_CHROME
  for (const binary of ['google-chrome-stable', 'google-chrome', 'chromium']) {
    try {
      const path = execFileSync('sh', ['-c', `command -v ${binary}`], { encoding: 'utf8' }).trim()
      if (path) return path
    } catch {}
  }
  return undefined
}

/**
 * The Firefox in PLAYWRIGHT_BROWSERS_PATH whatever its build number: on NixOS that set comes from the store and need
 * not carry the build the installed playwright asks for (the skew playwright.config.ts describes). Undefined without
 * one, which leaves Playwright its own download
 */
const findFirefox = () => {
  if (process.env.RIPPLE_FIREFOX) return process.env.RIPPLE_FIREFOX
  const set = process.env.PLAYWRIGHT_BROWSERS_PATH
  const build = set && existsSync(set) ? readdirSync(set).find((name) => name.startsWith('firefox-')) : undefined
  const path = `${set}/${build}/firefox/firefox`
  return build && existsSync(path) ? path : undefined
}

const hasPlaywrightWebkit = () => {
  if (process.platform !== 'darwin') return false
  const set = process.env.PLAYWRIGHT_BROWSERS_PATH
  const build = set && existsSync(set) ? readdirSync(set).find((name) => name.startsWith('webkit-')) : undefined
  return Boolean(build && existsSync(`${set}/${build}/pw_run.sh`))
}

/**
 * A Playwright run-server for WebKit (scripts/webkit-server.sh), because the store's WebKit is built for another
 * Playwright and opens no page here. macOS lets Playwright resolve its own matching build under PLAYWRIGHT_BROWSERS_PATH.
 * CI launches Playwright's own. Anywhere else the browser suite runs no WebKit, and says so.
 */
const webkitServer = process.env.RIPPLE_WEBKIT_WS
const webkitBin = process.env.RIPPLE_WEBKIT
const withWebkit = Boolean(webkitServer || webkitBin || hasPlaywrightWebkit() || process.env.CI)
// not on `npm test`, which runs the unit project only
if (process.env.VITEST && !withWebkit && !process.argv.includes('unit')) console.warn('ripple: no RIPPLE_WEBKIT_WS, so the browser suite runs no WebKit (scripts/webkit-server.sh starts one)')

const ACROSS_ENGINES = [
  'tests/router/bulk-selection.browser.test.tsx',
  'tests/torrent/drive-backup.browser.test.ts',
  'tests/torrent/stream-download.browser.test.ts',
  'tests/torrent/thumbnail-images.browser.test.ts',
  'tests/torrent/synced-store.browser.test.ts',
]

const pkg = JSON.parse(readFileSync('./package.json', 'utf8'))

/**
 * The swarm rig's `@fkn/lib`: a local build whose broker is the rig's own, set only by `npm run test:e2e:rig`.
 *
 * The published lib bakes `https://fkn.app` into every consumer at ITS build time, so no env var of
 * ripple's can point it anywhere else, and a rig built against it tests production.
 * `scripts/rig-prepare.mjs` builds this one; see tests/swarm-rig.spec.ts.
 */
const rigLib = process.env.RIPPLE_RIG_FKN_CLIENT
  ? resolvePath(process.env.RIPPLE_RIG_FKN_CLIENT, 'lib/lib')
  : undefined
if (rigLib && !existsSync(`${rigLib}/index.js`)) {
  throw new Error(`RIPPLE_RIG_FKN_CLIENT is set but ${rigLib}/index.js does not exist: run scripts/rig-prepare.mjs first`)
}
if (rigLib) console.warn(`ripple: building against the swarm rig's @fkn/lib at ${rigLib}, NOT the published one`)
// the rig's build names the rig's own tracker in place of the public ones (src/torrent/vpn-config.ts)
if (rigLib) {
  const { tracker } = JSON.parse(readFileSync('./tests/swarm-rig/topology.json', 'utf8'))
  process.env.VITE_RIPPLE_RIG_TRACKER = `ws://${tracker.name}:${tracker.port}`
}

const commitHash =
  process.env.CF_PAGES_COMMIT_SHA ||
  (() => {
    try {
      return execSync('git rev-parse HEAD').toString().trim()
    } catch {
      // 'main' resolves on GitHub's /commit/ path to the latest commit there, which is what the footer link in home.tsx builds
      return 'main'
    }
  })()

/**
 * Bundle and serve `/sw.js` while developing.
 *
 * The service worker is bundled into `build/sw.js` by `scripts/build-sw.mjs`, which only runs for
 * a real build, so under `vp dev` the request falls through to the SPA fallback and comes back as
 * index.html. The browser then logs "The script has an unsupported MIME type ('text/html')" on every
 * dev session, and the streamed download, which is entirely a service worker, cannot work at all.
 *
 * Re-bundled whenever `src/sw.js` changes on disk, so editing the worker and reloading is enough.
 */
const swSourcePath = fileURLToPath(new URL('./src/sw.js', import.meta.url))
let cachedDevSw: { mtimeMs: number, body: string } | null = null
const serveServiceWorkerInDev = () => ({
  name: 'ripple-serve-sw-in-dev',
  apply: 'serve' as const,
  configureServer (server: { middlewares: { use: (fn: (req: { url?: string }, res: ServerResponseLike, next: () => void) => void) => void } }) {
    server.middlewares.use((req, res, next) => {
      if ((req.url ?? '').split('?')[0] !== '/sw.js') return next()
      let mtimeMs: number
      try { mtimeMs = statSync(swSourcePath).mtimeMs } catch { next(); return }
      const bodyPromise = cachedDevSw?.mtimeMs === mtimeMs
        ? Promise.resolve(cachedDevSw.body)
        : bundleSw().then((body: string) => { cachedDevSw = { mtimeMs, body }; return body })
      bodyPromise
        .then((body: string) => {
          res.setHeader('content-type', 'text/javascript')
          // the worker must never be the stale thing deciding what the page gets
          res.setHeader('cache-control', 'no-store')
          res.end(body)
        })
        .catch(() => next())
    })
  },
})

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))

/** What `@fkn/lib` imports from Node, as packages a browser can run, and nothing for the `module` libtorrent's glue asks for under Node alone. */
const nodeShims = () => ({
  name: 'ripple-node-shims',
  // not in the unit project, which runs in Node and has the real ones
  apply: (config: { test?: { name?: string } }) => config.test?.name !== 'unit',
  config: () => ({
    resolve: {
      alias: {
        buffer: at('./node_modules/buffer'),
        events: at('./node_modules/events'),
        stream: at('./node_modules/stream-browserify'),
        module: at('./scripts/empty.js'),
      },
    },
  }),
})

// unpkg answers 500 for a 0-byte file (0.0.76's empty chunk, 2026-11-19), and a device verifies every file through it
const noEmptyChunks = () => ({
  name: 'ripple-no-empty-chunks',
  apply: 'build' as const,
  // renderChunk is never called for a chunk with no code, so the last look before writing is the one that sees it
  generateBundle (_: unknown, bundle: Record<string, { type: string, code?: string }>) {
    for (const file of Object.values(bundle)) if (file.type === 'chunk' && !file.code?.trim()) file.code = '/* empty */\n'
  },
})

/**
 * jassub's built assets, handed to the dev server as bytes.
 *
 * They live under `build/jassub`, which is inside the project root, so vite's dev server treats a
 * request for one as a source module: `/build/jassub/worker.js` came back as the SPA fallback HTML,
 * and the emscripten glue next to it came back TRANSFORMED, neither of which a module worker can run.
 * They are already built and must be served exactly as they are.
 *
 * This is the same shape as the service worker above, and for the same reason: a file that ships as
 * itself cannot go through the transform pipeline. libav needs no equivalent because a single classic
 * script survives being transformed.
 */
const serveJassubAssetsInDev = () => ({
  name: 'ripple-serve-jassub-in-dev',
  apply: 'serve' as const,
  configureServer (server: { middlewares: { use: (fn: (req: { url?: string }, res: BinaryResponseLike, next: () => void) => void) => void } }) {
    server.middlewares.use((req, res, next) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      const name = path.startsWith('/build/jassub/') ? path.slice('/build/jassub/'.length) : null
      // one path segment only, so a request cannot climb out of the directory
      if (!name || !/^[\w.-]+$/.test(name)) return next()
      const type = name.endsWith('.wasm') ? 'application/wasm'
        : name.endsWith('.woff2') ? 'font/woff2'
        : name.endsWith('.js') ? 'text/javascript'
        : 'application/octet-stream'
      readFile(new URL(`./build/jassub/${name}`, import.meta.url))
        .then(body => {
          res.setHeader('content-type', type)
          res.end(body)
        })
        .catch(() => next())
    })
  },
})

type BinaryResponseLike = { setHeader: (name: string, value: string) => void, end: (body: Buffer) => void }

type ServerResponseLike = { setHeader: (name: string, value: string) => void, end: (body: string) => void }

export default defineConfig((env) => ({
  fmt: { semi: false, singleQuote: true },
  lint: {
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }, { name: 'formatjs', specifier: 'eslint-plugin-formatjs' }],
    /*
     * `react` is OFF in oxlint by default, and a rule from a disabled plugin is IGNORED IN SILENCE:
     * no "unknown rule", no warning, just nothing. Naming the two hooks rules without this line
     * looked exactly like a clean run, and a deliberate double violation planted in a probe file
     * produced no output at all (2026-09-04).
     *
     * It matters because the deleted `.eslintrc.cjs` extended `plugin:react-hooks/recommended`, so
     * this is coverage the repo declared in 2023 and then lost when that file went, two years before
     * anyone noticed the linter had stopped running.
     */
    plugins: ['react', 'typescript', 'oxc'],
    rules: {
      /*
       * OFF, and not because it is wrong: applying it rewrites the `vitest` import in 97 test files
       * to `vite-plus/test`, which is verified working but is a test-infrastructure migration rather
       * than a lint fix. It was 'error' here and had never once run, so nothing was enforcing it.
       */
      'vite-plus/prefer-vite-plus-imports': 'off',
      'no-var': 'error',
      'prefer-const': 'error',
      /*
       * THE THREE THAT WERE MEASURED, rather than three that sounded sensible.
       *
       * The repo's formatting was compared against its own history on 2026-09-04, the 2024 tree
       * against today: no semicolons, two space indent, single quotes, arrow functions over
       * `function` by 1896 to 4, `type` over `interface` by 149 to 8, `export const` and never
       * `export function`. All of it already consistent, and `fmt` above pins the two that matter.
       *
       * What DID drift is type safety, per 1000 lines of code:
       *
       *   | | 2024 | now |
       *   | as-casts | 5.4 | 7.5 |
       *   | non-null `!` | 0.4 | 3.2 |
       *   | `any` | 0 | 1.4 |
       *
       * So these are the three, and nothing else was added: a rule that fires on nothing is only a
       * new way to fail.
       */
      /*
       * Clean as of 2026-09-04: 71 unnecessary assertions were removed to get here, and one of the
       * fixer's suggestions was a FALSE POSITIVE that broke the build (it stripped
       * `querySelector(...) as HTMLElement | null`, and `Element` has no `click`). Read what this
       * one auto-fixes rather than trusting it.
       */
      'typescript/no-unnecessary-type-assertion': 'error',
      /*
       * NOT CLEAN, and the count is here so it cannot quietly become background noise: 81 non-null
       * assertions and 26 `any` in `src/` on 2026-09-04. They are the one thing that measurably
       * drifted (non-null 0.4 to 3.2 per 1000 lines since 2024, `any` 0 to 1.4), so they are errors
       * rather than warnings, and `lint` is deliberately NOT a CI gate until they reach zero. A gate
       * that cannot pass is the thing this repo has just finished removing twice.
       */
      'typescript/no-non-null-assertion': 'error',
      'typescript/no-explicit-any': 'error',
      ...MESSAGE_RULES,
    },
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ['tests/**', '**/*.spec.ts', '**/*.test.ts', 'examples/**'],
        rules: {
          'no-floating-promises': 'off',
          'no-unused-vars': 'off',
          'no-unused-expressions': 'off',
          /*
           * A test cannot avoid these, so requiring it would be requiring worse tests.
           * `noUncheckedIndexedAccess` is on, which makes every `files[0]` a `T | undefined`, and a
           * fixture that has just built the array knows better than the compiler does: 399 of the
           * 480 non-null assertions in this repo are in `tests/` for exactly that reason. `any` is
           * the same story for the fakes that stand in for an engine or a navigator.
           */
          'typescript/no-non-null-assertion': 'off',
          'typescript/no-explicit-any': 'off',
        },
      },
    ],
  },
  build: {
    outDir: 'build',
    target: 'esnext',
    emptyOutDir: false,
    // the entry at the root, where a package's main has to be (scripts/check-npm-package.mjs), and hashed like every chunk;
    // keep Cadence's worker out of /assets/worker-*.js so scripts/build-sw.mjs keeps one engine worker and stays under 8 MB
    rolldownOptions: {
      output: {
        entryFileNames: 'index-[hash].js',
        assetFileNames: (info) =>
          (info.originalFileNames ?? []).some((file) => /[\\/]@banou[\\/]media-player[\\/]/.test(file)) && (info.names ?? []).includes('cadence-worker.js')
            ? 'cadence/worker-[hash][extname]'
            : 'assets/[name]-[hash][extname]',
      },
    },
  },
  // the @banou/ripple client SDK published alongside the built site inside build/sdk/
  pack: {
    entry: { index: 'src/sdk/index.ts' },
    outDir: 'build/sdk',
    format: 'esm',
    platform: 'browser',
    target: 'esnext',
    dts: true,
    clean: true,
    deps: { neverBundle: ['@fkn/lib', /^@fkn\/lib\//] },
  },
  server: {
    fs: {
      // Without this vite's /@fs/ returns the SPA fallback HTML for the sibling .wasm → "expected magic word"
      allow: ['..'],
    },
  },
  resolve: {
    alias: rigLib
      ? [
          { find: /^@fkn\/lib$/, replacement: `${rigLib}/index.js` },
          { find: /^@fkn\/lib\/(.+)$/, replacement: `${rigLib}/$1.js` },
        ]
      : [],
    // The symlinked libtorrent-wasm carries its own @fkn/lib + osra; without dedupe the worker's dgram talks to a different @fkn/lib than relayWorker bridges
    //
    // React and emotion are listed for the same reason via @banou/media-player, which is symlinked in
    // development and would otherwise bring its own. The videojs entries only keep one copy in the
    // bundle: ripple imports no @videojs package itself, so a second copy would be weight rather than
    // a split store.
    dedupe: [
      '@fkn/lib', 'osra',
      'react', 'react-dom', '@emotion/react',
      '@videojs/core', '@videojs/react',
    ],
  },
  optimizeDeps: {
    // React and its consumers are listed so they share ONE pre-bundled copy. `dedupe` above resolves
    // them to a single file but does not decide how each is loaded, and a dependency left un-optimised
    // imports React's raw CJS build while the test renderer carries a pre-bundled one. Two instances,
    // one hooks dispatcher: any component reaching a tooltip dies on "Cannot read properties of null
    // (reading 'useState')", in the browser project only.
    include: [
      '@fkn/lib', '@fkn/lib/react', '@fkn/lib/extension',
      'react', 'react-dom', 'react-dom/client', 'react-tooltip', 'lucide-react',
      // A SECOND REASON to be on this list, and it has nothing to do with React.
      //
      // A dependency reached for the first time mid run triggers a re-optimisation, and vite
      // RELOADS the page to pick it up. In the browser project that reload happens under the test
      // runner, which does not survive it: the file dies importing vitest-browser-react with
      // "Vitest failed to find the runner", an error that names neither the dependency nor the
      // reload. It reproduces only on a COLD cache, so it passes locally on the second run and
      // fails in CI every time, which is the worst shape a failure can have.
      //
      // @banou/ponyfill is imported by save-file.ts, which one browser test loads through
      // importOriginal, so it enters that graph late. Adding it here is the whole fix.
      '@banou/ponyfill', '@banou/ponyfill/canvas',
      // its own entry, which the engine worker writes through
      '@banou/ponyfill/file-system',
      // offline GeoIP range decompression, loaded lazily by the Peers globe
      'fflate',
      // Same reload, through the engine worker a browser test starts (tests/optimize-deps.test.ts).
      '@fkn/lib/net', '@fkn/lib/dgram', '@fkn/lib/dns', '@fkn/lib/websocket',
      // the plugins' connections
      '@fkn/lib/packages',
      // the account's files, relay's quota and setup speed probe
      '@fkn/lib/cloud/fetch', '@fkn/lib/cloud/fs', '@fkn/lib/cloud/fs/errors', '@fkn/lib/cloud',
      // and its WebRTC half, the only importer of these two
      'libtorrent-wasm/webtorrent', 'libtorrent-wasm/webrtc',
      // opt-in Cadence video layer
      '@banou/media-player/cadence',
      '@banou/media-player/embed', '@banou/media-player/remote', '@banou/ponyfill/fullscreen',
      // And again with no build/ (CI, a fresh clone): the player's GET /build/libav-worker.js falls
      // back to index.html, vite pre-transforms its /src/index.tsx, and that reaches the only
      // `react-router` import. A tree with a build never shows it.
      'react-router',
      // the same way: /src/index.tsx reaches it through src/i18n
      'react-intl',
    ],
  },
  worker: {
    format: 'es',
    // No React plugin here: Fast Refresh's import.meta.hot injection into the worker's @fkn/lib graph corrupts the osra relay
    plugins: () => [nodeShims(), noEmptyChunks()],
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(env.mode),
    __APP_VERSION__: JSON.stringify(pkg.version),
    __COMMIT_HASH__: JSON.stringify(commitHash),
  },
  plugins: lazyPlugins(() => [
    react({
      jsxImportSource: '@emotion/react',
    }),
    nodeShims(),
    jassubOwnAssets(),
    noEmptyChunks(),
    serveServiceWorkerInDev(),
    serveJassubAssetsInDev(),
  ]),
  /**
   * `unit` is the pure logic in node. `browser` mounts things in real Chrome, which is the only place
   * a duplicated player store shows up: two copies of @videojs/core mean the chrome subscribes to one
   * and the player writes the other, and nothing throws, the controls just never respond.
   */
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['tests/**/*.test.{ts,tsx}'],
          exclude: ['tests/**/*.browser.test.{ts,tsx}'],
          // the first test of a worker's file loads the whole engine module, over 5 s on a machine with other runs
          testTimeout: 20_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'browser',
          include: ['tests/**/*.browser.test.{ts,tsx}'],
          setupFiles: ['tests/no-fkn-page.ts'],
          browser: {
            enabled: true,
            headless: !process.env.RIPPLE_HEADFUL,
            // --mute-audio because this is the owner's machine and a browser test can autoplay
            // whatever a component renders. Output only, so no measurement here can change.
            // en-US because ripple's text, dates and numbers follow the browser's language
            provider: playwright({ launchOptions: { executablePath: findChrome(), args: ['--mute-audio'] }, contextOptions: { locale: 'en-US' } }),
            // explicit: the default is a 414px phone, and the player chrome branches on 768px
            instances: [
              { browser: 'chromium', viewport: { width: 1280, height: 720 } },
              // the files whose behaviour has differed between engines, run in the other two as well
              {
                browser: 'firefox',
                viewport: { width: 1280, height: 720 },
                include: ACROSS_ENGINES,
                provider: playwright({
                  launchOptions: { executablePath: findFirefox(), firefoxUserPrefs: { 'media.volume_scale': '0.0' } },
                  contextOptions: { locale: 'en-US' },
                }),
              },
              // WebKit has no mute switch: the server's container has no audio device, and these files play nothing
              ...(withWebkit ? [{
                browser: 'webkit' as const,
                viewport: { width: 1280, height: 720 },
                include: ACROSS_ENGINES,
                provider: playwright({
                  launchOptions: !webkitServer && webkitBin ? { executablePath: webkitBin } : undefined,
                  // the test server is reached through this client's loopback, and the container's network reaches nothing
                  connectOptions: webkitServer ? { wsEndpoint: webkitServer, exposeNetwork: '<loopback>' } : undefined,
                  contextOptions: { locale: 'en-US' },
                }),
              }] : []),
            ],
          },
        },
      },
    ],
  },
}))
