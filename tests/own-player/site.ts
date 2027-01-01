import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'

import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'

import { build } from 'vite-plus'

const types: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.otf': 'font/otf',
}

const serve = async (root: string, buildDir?: string) => {
  const server = createServer((req, response) => {
    const name = decodeURIComponent(new URL(req.url!, 'http://test').pathname).slice(1)
    if (!buildDir && (!name || name === 'silent')) {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><meta charset="utf-8"><body>' + (name ? '' : '<script type="module" src="/app/embed.js"></script>'))
      return
    }
    const from = (dir: string, file: string) => {
      const path = resolve(dir, file)
      return path.startsWith(dir + sep) && existsSync(path) && statSync(path).isFile() ? path : undefined
    }
    const file = from(root, name) ?? (buildDir && (from(buildDir, name) ?? from(root, 'index.html')))
    if (!file) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
    createReadStream(file).pipe(response)
  })
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
  return { server, origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port }
}

const close = (server: Server) => new Promise<void>(done => {
  server.close(() => done())
  server.closeAllConnections()
})

/** A normal app build except for the one widget mount. The package runs unmodified, on a second origin. */
export const playerSite = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ripple-widget-'))
  try {
    await build({
      configFile: resolve('vite.config.ts'),
      logLevel: 'error',
      build: { outDir: dir, emptyOutDir: true },
      plugins: [{
        name: 'local-player-mount', enforce: 'pre',
        resolveId(id, importer) {
          return id === '@fkn/lib/packages' && (importer === resolve('src/router/own-player.tsx') || importer === resolve('src/router/prepare-player.ts'))
            ? resolve('tests/own-player/mount.ts') : undefined
        },
      }],
    })
    const site = await serve(dir, resolve('build'))
    const player = await serve(resolve('node_modules/@banou/media-player'))
    return {
      app: site.origin, widget: player.origin,
      close: async () => {
        await Promise.all([close(site.server), close(player.server)])
        rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
