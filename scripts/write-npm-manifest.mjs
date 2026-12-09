#!/usr/bin/env node
// Writes build/package.json, which turns the built site into the dual-purpose npm package.
//
// THE PACKAGE ROOT IS THE SITE ROOT, and that is the whole point. The platform maps a tenant path
// 1:1 onto a package path (fkn-client, web/src/sources/package-files.ts: "tenant paths map 1:1 onto
// package paths"), so an app that asks for `/libav-worker.js` gets `<package>/libav-worker.js`.
// Ripple asks with absolute paths because on torrent.fkn.app the origin root IS build/, and those
// same paths have to keep meaning the same thing inside a package. Publishing the repo root instead
// puts every one of them a directory too deep: 0.0.7 shipped that way and the engine died on a 404
// for `/assets/worker-SJZDGuG-.js` (2026-09-11).
//
// Only the fields a consumer or the platform reads are carried over. No dependencies: the app is
// bundled, unpkg installs nothing for it, and `@fkn/lib` stays a peerDependency of the client SDK.
// No scripts: there is nothing to run in a built site.

import { readFileSync, writeFileSync } from 'node:fs'

// `fkn` is the app's OWNERSHIP CLAIM and the platform reads it off the PUBLISHED manifest, so it has
// to survive this filter or it never leaves the repo. The api fetches
// `registry.npmjs.org/<name>/latest` and compares `document.fkn.app` to the app id for exact
// equality; a claim filtered out here reads as absent, and the source sits `pending` for ever with
// every gate green, which is the failure this list caused before it named the field.
const KEPT = ['name', 'version', 'type', 'repository', 'keywords', 'license', 'description', 'homepage', 'fkn']

/** The client SDK runtime bundle emitted into `build/` by `vp pack`. */
export const SDK_ENTRY = 'sdk/index.js'
/** The client SDK declarations (which also re-export `ripple-plugin@1` types). */
export const SDK_TYPES = 'sdk/index.d.ts'
/** The plugin contract's standalone types, `ripple-plugin@1`, written by tsc into `build/`. */
export const PLUGIN_TYPES = 'types/contract.d.ts'
/** Alias kept for compatibility with existing manifest checks. */
export const TYPES = PLUGIN_TYPES
/** Minimum `@fkn/lib` peer version required by the `@banou/ripple` client SDK. */
export const PEER_FKN_LIB = '>=0.9.94'

/** The manifest that ships beside the built site, given the repo's own. `main` is always the entry
 *  at the root of that directory, while `exports["."]` exposes the client SDK and `./plugin`
 *  exposes the standalone `ripple-plugin@1` contract types. */
export const npmManifest = (pkg, entry) => ({
  ...Object.fromEntries(KEPT.filter((key) => pkg[key] !== undefined).map((key) => [key, pkg[key]])),
  main: entry,
  types: `./${SDK_TYPES}`,
  ...(entry ? { sideEffects: [`./${entry}`] } : {}),
  exports: {
    '.': {
      types: `./${SDK_TYPES}`,
      default: `./${SDK_ENTRY}`,
    },
    './plugin': {
      types: `./${PLUGIN_TYPES}`,
    },
  },
  peerDependencies: {
    '@fkn/lib': PEER_FKN_LIB,
  },
})

/**
 * The entry the built index.html loads, `index-<hash>.js` at the root: its name changes with its bytes, so the page
 * vite wrote is where it is read. Throws when the page names no such entry.
 */
export const entryIn = (html) => {
  const entry = html.match(/<script type="module"[^>]* src="\/(index-[A-Za-z0-9_-]{8}\.js)"/)?.[1]
  if (!entry) throw new Error('index.html loads no /index-<hash>.js')
  return entry
}

const isMain = process.argv[1]?.endsWith('write-npm-manifest.mjs')
if (isMain) {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const out = npmManifest(pkg, entryIn(readFileSync('build/index.html', 'utf8')))
  writeFileSync('build/package.json', `${JSON.stringify(out, null, 2)}\n`)
  console.log(`build/package.json: ${out.name} ${out.version}, main ${out.main}`)
}
