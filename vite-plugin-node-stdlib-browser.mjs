// https://github.com/sodatea/vite-plugin-node-stdlib-browser
import { createRequire } from 'module'

import inject from '@rollup/plugin-inject'
import stdLibBrowser from 'node-stdlib-browser'
import esbuildPlugin from 'node-stdlib-browser/helpers/esbuild/plugin'
import {
  handleCircularDependancyWarning
} from 'node-stdlib-browser/helpers/rollup/plugin'


const require = createRequire(import.meta.url)

// Vite's optimizeDeps scanner externalizes node_modules paths, and esbuild then rejects "injected path cannot be marked as external"
// Must run FIRST in optimizeDeps.esbuildOptions.plugins: it short-circuits the shim's resolution with `external: false`, so the scanner never gets a chance to externalize it
const shimPath = require.resolve('node-stdlib-browser/helpers/esbuild/shim')
const keepShimInternalPlugin = {
  name: 'keep-stdlib-browser-shim-internal',
  setup(build) {
    build.onResolve(
      { filter: /node-stdlib-browser[\\/]helpers[\\/]esbuild[\\/]shim/ },
      () => ({ path: shimPath, external: false })
    )
  }
}

const plugin = () => ({
  name: 'vite-plugin-node-stdlib-browser',
  config: () => ({
    resolve: {
      // Without net and dgram, which fall through to vite.config's alias → @webvpn/net and @webvpn/dgram, not WebTorrent's null
      // stub, nor util: its one importer, readable-stream, leaves it out in a browser, and it is 30 kB with what it needs
      alias: (() => { const { net, dgram, util, ...rest } = stdLibBrowser; return rest })()
    },
    optimizeDeps: {
      include: ['buffer', 'process'],
      esbuildOptions: {
        inject: [shimPath],
        define: {
          global: 'global',
          process: 'process',
          Buffer: 'Buffer'
        },
        // Pre-bundled deps (e.g. webtorrent's webtorrent.min.js) carry
        // //# sourceMappingURL=… comments. esbuild's scanner follows them
        // and errors out with "No loader is configured for .map files"
        // unless we tell it to treat them as empty.
        loader: { '.map': 'empty' },
        plugins: [keepShimInternalPlugin, esbuildPlugin(stdLibBrowser)]
      }
    },
    plugins: [
      {
        ...inject({
          global: [
            require.resolve('node-stdlib-browser/helpers/esbuild/shim'),
            'global'
          ],
          process: [
            require.resolve('node-stdlib-browser/helpers/esbuild/shim'),
            'process'
          ],
          Buffer: [
            require.resolve('node-stdlib-browser/helpers/esbuild/shim'),
            'Buffer'
          ]
        }),
        enforce: 'post'
      }
    ],
    build: {
      rollupOptions: {
        onwarn: (warning, rollupWarn) => {
          handleCircularDependancyWarning(warning, rollupWarn)
        }
      }
    }
  })
})

export default plugin
