#!/usr/bin/env node
// The gate on what gets published, run by `npm run build` right after the manifest is written.
//
// Nothing else in this repo observes the package: torrent.fkn.app serves build/ as a SITE, where
// every absolute path is correct by construction, and the suites drive that site. So 0.0.7 published
// a package whose entry named three files that were not where it said, every check stayed green, and
// the only symptom was https://fkn.app/app/npm:@banou/ripple reporting "The download engine stopped"
// with a 404 on /assets/worker-SJZDGuG-.js behind it.
//
// Each rule pins one thing that was measured broken, plus the dual-purpose SDK and plugin exports.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

/** a static or dynamic ES import, which is what makes the entry a module rather than a script */
const ES_MODULE = /(?:^|[\s;}])(?:import|export)\s*[{*"'(]|(?:^|[\s;}])(?:import|export)\s+\w/

/** an origin-absolute path naming a file the package must carry */
const ABSOLUTE_ASSET = /["'`](\/[A-Za-z0-9_\-./@]*\.(?:js|mjs|wasm|woff2|png|svg|torrent|css|bin))["'`]/g

/** static ES module import / re-export specifiers */
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/gm

/** dynamic import("...") specifiers with string literal arguments */
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g

/**
 * Files the entry reaches by building a url at runtime, so no scan of it can see them.
 *
 * `embed.tsx` and `use-thumbnails.ts` compose these from an origin and a directory
 * (`new URL('worker.js', jassubBase)`), which is why a missing one would surface as a dead player
 * rather than as a broken build.
 */
const RESOLVED_AT_RUNTIME = [
  'libav-worker.js',
  'libav.wasm',
  'libav-jspi.wasm',
  'jassub/worker.js',
  'jassub/jassub-worker.wasm',
  'jassub/jassub-worker.js',
  'jassub/jassub-worker-modern.wasm',
  'jassub/jassub-worker-modern.js',
  'jassub/default.woff2',
  'jassub/noto-sans-jp.otf',
]

const named = (code) => new Set([...code.matchAll(ABSOLUTE_ASSET)].map((m) => m[1]))

const rel = (path) => path.replace(/^\.\//, '')

const stripComments = (code) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')

const importSpecifiers = (code) => {
  const clean = stripComments(code)
  const specs = new Set()
  for (const match of clean.matchAll(STATIC_IMPORT)) if (match[1]) specs.add(match[1])
  for (const match of clean.matchAll(DYNAMIC_IMPORT)) if (match[1]) specs.add(match[1])
  return [...specs]
}

const isPeerLib = (specifier) => specifier === '@fkn/lib' || specifier.startsWith('@fkn/lib/')

const checkModuleImports = (filePath, code, tree, label, problems) => {
  const dir = posix.dirname(filePath)
  for (const spec of importSpecifiers(code)) {
    if (isPeerLib(spec)) continue
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const target = posix.normalize(posix.join(dir, spec))
      if (!tree.exists(target)) {
        problems.push(`${label} (${filePath}) imports ${JSON.stringify(spec)}, which resolves to missing ${target}`)
      }
      continue
    }
    problems.push(`${label} (${filePath}) imports ${JSON.stringify(spec)}, which is not in peerDependencies (@fkn/lib)`)
  }
}

/**
 * Every reason this directory would not load as an app or be imported as an SDK, worst first. An empty array is a pass.
 *
 * @param pkg   the parsed package.json that ships WITH the build, not the repo's
 * @param repo  the repo's own package.json, which the shipped one must agree with
 * @param tree  `{ read(path), exists(path) }` over the directory being published
 * @returns {string[]} one line per problem, each naming the file it is about
 */
export const packageProblems = (pkg, repo, tree) => {
  const problems = []

  for (const field of ['name', 'version']) {
    if (pkg[field] !== repo[field]) {
      problems.push(`the published ${field} is ${JSON.stringify(pkg[field])} and the repo's is ${JSON.stringify(repo[field])}. Rebuild rather than publishing a stale manifest.`)
    }
  }
  if (pkg.repository?.url !== repo.repository?.url) {
    problems.push(`the published repository.url is ${JSON.stringify(pkg.repository?.url)} and the repo's is ${JSON.stringify(repo.repository?.url)}, which is what provenance compares the upload against`)
  }
  if (pkg.dependencies !== undefined) {
    problems.push('the published manifest must not declare runtime "dependencies"')
  }
  if (typeof pkg.peerDependencies?.['@fkn/lib'] !== 'string' || !pkg.peerDependencies['@fkn/lib'].trim()) {
    problems.push('package.json declares no peerDependencies["@fkn/lib"] for the client SDK')
  }

  const main = pkg.main
  if (typeof main !== 'string' || !main.trim()) {
    return [...problems, 'package.json declares no "main", so the platform has no module to load']
  }
  if (main.includes('/')) {
    problems.push(`"main" is ${JSON.stringify(main)}, so the entry sits below the package root while the app's own paths are absolute. The platform maps a tenant path 1:1 onto a package path, so every one of them would be a directory too deep.`)
  }

  const code = tree.read(main)
  if (code === undefined) {
    problems.push(`${main} does not exist. package.json names it as "main" and the platform loads exactly that file.`)
    return problems
  }
  if (!code.trim()) {
    problems.push(`${main} is empty`)
    return problems
  }
  if (!ES_MODULE.test(code)) {
    problems.push(`${main} carries no import or export, so <script type="module"> would load a script that exports nothing`)
  }

  // the class 0.0.7 shipped: an absolute path is a package path here, so it has to resolve here
  for (const path of named(code)) {
    if (!tree.exists(path.slice(1))) {
      problems.push(`${main} names ${path}, which the package does not carry. A tenant fetches that path from the package root, so it has to be there.`)
      continue
    }
    // a script the entry names is read for its own paths: the engine worker fetches the WebRTC stack's wasm by one
    if (!path.endsWith('.js')) continue
    for (const inner of named(tree.read(path.slice(1)) ?? '')) {
      if (!tree.exists(inner.slice(1))) {
        problems.push(`${path}, which ${main} names, names ${inner}, which the package does not carry.`)
      }
    }
  }

  // client SDK runtime & declarations (exports["."], pkg.types)
  const rootExport = pkg.exports?.['.']
  const sdkEntryRaw = rootExport && typeof rootExport === 'object' ? rootExport.default : undefined
  if (typeof sdkEntryRaw !== 'string' || !sdkEntryRaw.trim()) {
    problems.push('package.json declares no exports["."].default for the client SDK')
  } else {
    const sdkEntryPath = rel(sdkEntryRaw)
    const sdkCode = tree.read(sdkEntryPath)
    if (sdkCode === undefined) {
      problems.push(`exports["."].default names ${sdkEntryRaw}, which the package does not carry`)
    } else if (!sdkCode.trim()) {
      problems.push(`${sdkEntryRaw} is empty`)
    } else {
      if (!ES_MODULE.test(sdkCode)) {
        problems.push(`${sdkEntryRaw} carries no import or export`)
      }
      checkModuleImports(sdkEntryPath, sdkCode, tree, 'exports["."].default', problems)
    }
  }

  const sdkTypesRaw = rootExport && typeof rootExport === 'object' ? rootExport.types : undefined
  if (typeof pkg.types !== 'string' || !pkg.types.trim()) {
    problems.push('package.json declares no "types" for the client SDK')
  }
  if (typeof sdkTypesRaw !== 'string' || !sdkTypesRaw.trim()) {
    problems.push('package.json declares no exports["."].types for the client SDK')
  }
  if (typeof pkg.types === 'string' && typeof sdkTypesRaw === 'string') {
    const pkgTypesPath = rel(pkg.types)
    const sdkTypesPath = rel(sdkTypesRaw)
    if (pkgTypesPath !== sdkTypesPath) {
      problems.push(`"types" (${pkg.types}) disagrees with exports["."].types (${sdkTypesRaw})`)
    }
    const sdkDts = tree.read(sdkTypesPath)
    if (sdkDts === undefined) {
      problems.push(`exports["."].types names ${sdkTypesRaw}, which the package does not carry`)
    } else if (!sdkDts.trim()) {
      problems.push(`${sdkTypesRaw} is empty`)
    } else {
      checkModuleImports(sdkTypesPath, sdkDts, tree, 'exports["."].types', problems)
    }
  }

  // a plugin's author imports ripple-plugin@1's standalone types from ./plugin: no external imports, no runtime values
  const pluginExport = pkg.exports?.['./plugin']
  const pluginTypesRaw = pluginExport && typeof pluginExport === 'object' ? pluginExport.types : undefined
  if (typeof pluginTypesRaw !== 'string' || !pluginTypesRaw.trim()) {
    problems.push('package.json declares no exports["./plugin"].types so a plugin cannot import ripple-plugin@1\'s types')
  } else {
    const pluginTypesPath = rel(pluginTypesRaw)
    const types = tree.read(pluginTypesPath)
    if (types === undefined) {
      problems.push(`exports["./plugin"].types names ${pluginTypesRaw}, which the package does not carry`)
    } else {
      const cleanTypes = stripComments(types)
      if (/^\s*import\b|\bfrom\s*["']/m.test(cleanTypes)) problems.push(`${pluginTypesRaw} imports a module, which a plugin's build cannot resolve`)
      if (/\bdeclare\s+(?:const|let|var|function|class|enum|namespace)\b/.test(cleanTypes)) problems.push(`${pluginTypesRaw} declares a value, which ./plugin does not export`)
    }
  }

  for (const path of RESOLVED_AT_RUNTIME) {
    if (!tree.exists(path)) problems.push(`${path} is missing, and the entry builds its url at runtime so nothing else would notice`)
  }

  // fkn.app's package page reads these from the published package, and the signer refuses a release that names one it lacks
  const { background, cover, screenshots = [] } = pkg.fkn ?? {}
  for (const path of [background, cover, ...screenshots].filter(Boolean)) {
    if (!tree.exists(path)) problems.push(`the store listing names ${path}, which the package does not carry`)
  }

  return problems
}

/** Reads a directory for the checks above: undefined for a missing file, false for a missing path. */
export const readTree = (root) => ({
  read: (path) => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined,
  exists: (path) => existsSync(join(root, path)) && statSync(join(root, path)).size >= 0,
})

const isMain = process.argv[1]?.endsWith('check-npm-package.mjs')
if (isMain) {
  const dir = process.argv[2] ?? 'build'
  const repo = JSON.parse(readFileSync('package.json', 'utf8'))
  const tree = readTree(dir)
  const shipped = tree.read('package.json')
  if (shipped === undefined) {
    console.error(`${dir}/package.json does not exist, so there is nothing to publish. Run write-npm-manifest.mjs first.`)
    process.exit(1)
  }
  const problems = packageProblems(JSON.parse(shipped), repo, tree)
  if (problems.length) {
    console.error(`${resolve(dir)} cannot be loaded as an app:\n${problems.map((line) => `  - ${line}`).join('\n')}`)
    process.exit(1)
  }
  console.log(`${dir}/${JSON.parse(shipped).main} is an ES module the platform can load, and the client SDK exports validate cleanly`)
}
