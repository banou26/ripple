// node cycles.mjs <ripple checkout with build/> <what,what,..> [times] [looks]
// One thing done again and again in one tab, and what stays behind in the page and in each of its workers once the garbage is
// collected (Chromium). A second browser shares a film and three small torrents over WebRTC on this machine. What grows by the
// same amount with every turn is never given back, and a person who leaves Ripple open for a day pays for it.
// SNAP=page or SNAP=<part of a worker's address> also says which objects are more at the end than at the first look, and
// HELD=<name of a kind of object, as HTMLVideoElement> who holds on to some of them, from the root on. PARTS=1 says which part of
// Chrome the memory of its processes is in, for what no script of the page holds.
// REAL=1: four free films from the people who share them, in place of what this machine shares, and `left` as the thing done: five
// minutes of nothing (EACH_S). `REAL=1 node cycles.mjs . left 60 60` is a Ripple left open for five hours. VPN=off for a browser's own peers.
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [checkout, whats = 'watch', timesText = '40', looksText = '5'] = process.argv.slice(2)
const REAL = !!process.env.REAL, VPN = REAL && process.env.VPN !== 'off'
const ripple = resolve(checkout), times = Number(timesText), looks = Number(looksText)
const here = dirname(fileURLToPath(import.meta.url))
const { chromium } = createRequire(join(ripple, 'package.json'))('@playwright/test')
const { startTracker } = await import(pathToFileURL(join(ripple, 'tests/vpn-off/tracker.mjs')))
const PORT = Number(process.env.PORT ?? 5195), DEBUG = PORT + 4000
const out = process.env.OUT ?? join(tmpdir(), 'ripple-cycles')
mkdirSync(out, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'ripple-cycles-files-'))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const began = Date.now()
const say = (line) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} ${line}`)

// --- what is shared
const film = join(here, 'film.mkv')
if (!REAL && !existsSync(film)) {
  const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=60', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=60:sample_rate=48000',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-b:v', '800k', '-g', '48', '-c:a', 'aac', '-ac', '2', '-t', '60', film], { encoding: 'utf8' })
  if (made.status !== 0) throw new Error(`no film: ${made.stderr}`)
}
const bytesOf = (n, salt) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 131 + salt * 17 + (i >> 9)) & 255; return b }
const TRACKERS = ['wss://tracker.btorrent.xyz', 'wss://tracker.openwebtorrent.com', 'wss://tracker.webtorrent.dev', 'udp://tracker.opentrackr.org:1337/announce', 'udp://open.tracker.cl:1337/announce', 'udp://tracker.torrent.eu.org:451/announce']
const FREE = [['08ada5a7a6183aae1e09d831df6748d566095a10', 'Sintel'], ['dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c', 'Big Buck Bunny'], ['c9e15763f722f23e98a29decdfae341b98d53056', 'Cosmos Laundromat'], ['209c8226b299b308beaf2b9cd3fb49212dbd13ec', 'Tears of Steel']]
  .map(([hash, name]) => ({ name, hash, magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}${TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}` }))
const MADE = REAL ? FREE : [{ name: 'film.mkv', path: film }, ...['One.bin', 'Two.bin', 'Three.bin'].map((name, i) => {
  const path = join(work, name)
  writeFileSync(path, bytesOf(300_000 + i * 50_000, i + 1))
  return { name, path }
})]

const server = spawn('npx', ['serve', '-s', '-C', '-p', String(PORT), 'build'], { cwd: ripple, env: { ...process.env, NO_UPDATE_CHECK: '1' }, stdio: 'ignore', detached: true })
const tracker = await startTracker()
const base = `http://127.0.0.1:${PORT}`
for (let i = 0; i < 100; i++) { if (await fetch(base).then((r) => r.ok, () => false)) break; await wait(100) }
const launch = (...more) => chromium.launch({ headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required',
  ...(REAL ? [] : ['--host-resolver-rules=MAP ripple-tracker.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']), ...more] })
const announce = `ws://ripple-tracker.test:${tracker.port}`
const prepare = (vpn) => {
  try {
    if (!localStorage.getItem('cycles:ready')) {
      localStorage.setItem('cycles:ready', '1')
      localStorage.setItem('ripple:demo-seeded', '1')
      localStorage.setItem('ripple:add-dialog', '0')
      if (!vpn) localStorage.setItem('ripple:vpn', 'off')
    }
  } catch { /* a frame */ }
  delete window.showDirectoryPicker
  delete window.showOpenFilePicker
}
const contextOf = async (browser) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.grantPermissions(['microphone'], { origin: base })
  await context.addInitScript(prepare, VPN)
  return context
}

// --- a line to the browser of its own: Playwright's cannot speak to the workers of a page
const connect = async (port) => {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
  const socket = new WebSocket(webSocketDebuggerUrl)
  await new Promise((r, no) => { socket.onopen = r; socket.onerror = no })
  let id = 0
  const waiting = new Map(), hear = new Set()
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (!m.id) { for (const h of hear) h(m); return }
    const asked = waiting.get(m.id)
    waiting.delete(m.id)
    if (m.error) asked.no(new Error(`${asked.method}: ${m.error.message}`)); else asked.yes(m.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((yes, no) => { const n = ++id; waiting.set(n, { yes, no, method }); socket.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })) })
  return { send, hear: (h) => { hear.add(h); return () => hear.delete(h) } }
}

let ending = false
const finish = async (code) => {
  if (ending) return
  ending = true
  await sharer?.close().catch(() => {})
  await walker?.close().catch(() => {})
  await tracker.close().catch(() => {})
  try { process.kill(-server.pid) } catch { /* gone */ }
  rmSync(work, { recursive: true, force: true })
  process.exit(code)
}
let sharer, walker, page
setTimeout(() => { say('too long'); void finish(2) }, Number(process.env.LIMIT_S ?? 3000) * 1000).unref()

try {
  if (!REAL) {
    sharer = await launch()
    const source = await (await contextOf(sharer)).newPage()
    await source.goto(base + '/')
    await source.getByRole('button', { name: 'Create a torrent' }).click()
    const dialog = source.getByRole('dialog')
    for (const [i, t] of MADE.entries()) {
      const chooser = source.waitForEvent('filechooser')
      await dialog.getByRole('button', { name: 'Choose a file', exact: true }).click()
      await (await chooser).setFiles(t.path)
      await dialog.getByLabel('Trackers, one per line').fill(announce)
      await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
      await dialog.getByText('is being shared').waitFor({ timeout: 120_000 })
      t.hash = await dialog.locator('code').first().textContent()
      t.magnet = `magnet:?xt=urn:btih:${t.hash}&dn=${encodeURIComponent(t.name)}&tr=${encodeURIComponent(announce)}`
      if (i < MADE.length - 1) await dialog.getByRole('button', { name: 'Create another' }).click()
  }
  await dialog.getByRole('button', { name: 'Close' }).click()
  say(`shared ${MADE.length} torrents`)
  }

  walker = await launch(`--remote-debugging-port=${DEBUG}`)
  const context = await contextOf(walker)
  page = await context.newPage()
  await page.goto('about:blank#cycles')
  const line = await connect(DEBUG)
  const { targetInfos } = await line.send('Target.getTargets')
  const { sessionId: main } = await line.send('Target.attachToTarget', { targetId: targetInfos.find((t) => t.url === 'about:blank#cycles').targetId, flatten: true })
  const workers = new Map()
  const follow = (session) => line.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session).catch(() => {})
  line.hear(({ method, params }) => {
    if (method === 'Target.attachedToTarget' && /worker/.test(params.targetInfo.type)) { workers.set(params.sessionId, params.targetInfo.url); void follow(params.sessionId) }
    if (method === 'Target.detachedFromTarget') workers.delete(params.sessionId)
  })
  await follow(main)
  await line.send('Performance.enable', {}, main)

  const short = (url) => url.replace(/^blob:.*/, 'blob').replace(/.*\//, '').replace(/-[\w-]{8}\.js.*/, '').slice(0, 24) || 'worker'
  const memoryOf = (pid) => {
    try { return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0) / 1024 } catch { return Number(spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout) / 1024 }
  }
  const COUNTS = ['Nodes', 'JSEventListeners', 'Documents', 'Frames', 'Resources', 'ContextLifecycleStateObservers', 'WorkerGlobalScopes', 'RTCPeerConnections', 'ArrayBufferContents', 'DetachedScriptStates', 'AudioHandlers']
  /** The memory of the page's process by Chrome's own account, in MB: name of the part to size. */
  const parts = async () => {
    const events = []
    let over
    const done = new Promise((r) => { over = r })
    const stop = line.hear(({ method, params }) => { if (method === 'Tracing.dataCollected') events.push(...params.value); if (method === 'Tracing.tracingComplete') over() })
    await line.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } } })
    await line.send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' })
    await line.send('Tracing.end')
    await done
    stop()
    const sizes = {}
    const { processInfo } = await line.send('SystemInfo.getProcessInfo')
    const own = new Set(processInfo.filter((p) => p.type === 'renderer').map((p) => p.id))
    for (const e of events) {
      if (e.ph !== 'v' || !own.has(e.pid)) continue
      for (const [name, { attrs }] of Object.entries(e.args?.dumps?.allocators ?? {})) {
        const size = attrs?.size ?? attrs?.effective_size
        if (!size || name.split('/').length > Number(process.env.DEEP ?? 4)) continue
        const key = name.replace(/0x[0-9a-f]+/gi, '*').replace(/\d+/g, '#')
        sizes[key] = (sizes[key] ?? 0) + parseInt(size.value, 16) / 1048576
      }
    }
    return sizes
  }
  const look = async () => {
    await wait(1_500)
    for (let i = 0; i < 3; i++) {
      for (const s of [main, ...workers.keys()]) await line.send('HeapProfiler.collectGarbage', {}, s).catch(() => {})
      await wait(250)
    }
    const at = {}
    const { metrics } = await line.send('Performance.getMetrics', {}, main)
    for (const { name, value } of metrics) if (COUNTS.includes(name)) at[name] = value
    const heap = async (s) => { const h = await line.send('Runtime.getHeapUsage', {}, s).catch(() => null); return h && { js: h.usedSize / 1024, own: (h.embedderHeapUsedSize ?? 0) / 1024, buffers: (h.backingStorageSize ?? 0) / 1024 } }
    const add = (name, h) => { if (h) for (const [k, v] of Object.entries(h)) at[`${name} ${k} KB`] = (at[`${name} ${k} KB`] ?? 0) + v }
    add('page', await heap(main))
    at.workers = workers.size
    for (const [s, url] of workers) add(short(url), await heap(s))
    const { processInfo } = await line.send('SystemInfo.getProcessInfo')
    for (const { type, id } of processInfo) { const name = `${type.replace('utility', '').toLowerCase() || 'utility'} MB`; at[name] = (at[name] ?? 0) + memoryOf(id) }
    if (process.env.PARTS) for (const [name, size] of Object.entries(await parts())) at[`: ${name} MB`] = size
    return at
  }
  const heapOf = async (s) => {
    const parts = []
    const stop = line.hear(({ method, params, sessionId }) => { if (method === 'HeapProfiler.addHeapSnapshotChunk' && sessionId === s) parts.push(params.chunk) })
    await line.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false }, s)
    stop()
    return JSON.parse(parts.join(''))
  }
  /** The shortest way from the root to the objects of a name, a line for each step. */
  const held = ({ snapshot: { meta }, nodes, edges, strings }, wanted, most = 3) => {
    const size = meta.node_fields.length, step = meta.edge_fields.length
    const [name, count] = ['name', 'edge_count'].map((f) => meta.node_fields.indexOf(f))
    const [kind, label, to] = ['type', 'name_or_index', 'to_node'].map((f) => meta.edge_fields.indexOf(f))
    const kinds = meta.edge_types[0], total = nodes.length / size
    const starts = new Uint32Array(total + 1)
    for (let i = 0; i < total; i++) starts[i + 1] = starts[i] + nodes[i * size + count]
    const from = new Int32Array(total).fill(-1), by = new Int32Array(total)
    const queue = [0]
    from[0] = 0
    for (let at = 0; at < queue.length; at++) {
      const n = queue[at]
      for (let e = starts[n]; e < starts[n + 1]; e++) {
        if (kinds[edges[e * step + kind]] === 'weak') continue
        const next = edges[e * step + to] / size
        if (from[next] !== -1) continue
        from[next] = n; by[next] = e
        queue.push(next)
      }
    }
    const found = []
    for (let i = 0; i < total && found.length < 400; i++) if (from[i] !== -1 && strings[nodes[i * size + name]] === wanted) found.push(i)
    const ways = found.map((n) => {
      const way = []
      for (; n; n = from[n]) {
        const e = by[n] * step, k = kinds[edges[e + kind]]
        way.unshift(`${k === 'element' || k === 'hidden' ? `[${edges[e + label]}]` : `.${strings[edges[e + label]]}`} ${k === 'context' ? '(closed over) ' : ''}-> ${strings[nodes[n * size + name]].slice(0, 90)}`)
      }
      return way
    })
    const seen = new Set()
    return [found.length, ways.filter((w) => { const key = w.map((l) => l.replace(/\[\d+\]/g, '[]')).join(); return !seen.has(key) && seen.add(key) }).slice(0, most)]
  }
  /** How many objects of each kind a heap has. */
  const objects = ({ snapshot: { meta }, nodes, strings }) => {
    const fields = meta.node_fields, size = fields.length, kinds = meta.node_types[0]
    const [type, name, self, detached] = ['type', 'name', 'self_size', 'detachedness'].map((f) => fields.indexOf(f))
    const found = new Map()
    for (let i = 0; i < nodes.length; i += size) {
      const kind = kinds[nodes[i + type]]
      if (kind === 'string' || kind === 'concatenated string' || kind === 'sliced string' || kind === 'number' || kind === 'hidden' || kind === 'code' && !process.env.CODE) continue
      const key = `${kind} ${strings[nodes[i + name]].slice(0, 70)}${detached >= 0 && nodes[i + detached] === 2 ? ' (detached)' : ''}`
      const seen = found.get(key) ?? { n: 0, bytes: 0 }
      seen.n++; seen.bytes += nodes[i + self]
      found.set(key, seen)
    }
    return found
  }

  const rowOf = (name) => page.locator('main .torrent').filter({ has: page.locator('.title strong', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) })
  const whole = (name) => page.waitForFunction((n) => [...document.querySelectorAll('main .torrent')].some((el) => el.querySelector('.title strong')?.textContent === n && /Seeding|Completed/.test(el.querySelector('.badge')?.textContent ?? '')), name, { timeout: Number(process.env.WHOLE_S ?? (REAL ? 2400 : 60)) * 1000 })
  const add = async (t) => { const field = page.getByPlaceholder('Add a magnet link'); await field.fill(t.magnet); await field.press('Enter'); await rowOf(t.name).waitFor({ timeout: 20_000 }) }
  const menu = async (name, item) => {
    for (let tries = 0; ; tries++) {
      try {
        await rowOf(name).locator('.title').click({ button: 'right', timeout: 5_000 })
        await page.getByRole('menuitem', { name: item }).click({ timeout: 2_000 })
        return
      } catch (e) { await page.keyboard.press('Escape'); if (tries === 5) throw e }
    }
  }
  const remove = async (name) => {
    await menu(name, /^Remove (and delete|from the library)/)
    await page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: /^(Remove|Delete)/ }).last().click({ timeout: 5_000 })
    await rowOf(name).waitFor({ state: 'detached', timeout: 10_000 })
  }
  const plays = (p = page) => p.waitForFunction(() => { const v = document.querySelector('video'); return v && v.currentTime > 0.5 && !v.paused }, null, { timeout: 40_000 })
  const [FILM, ONE, TWO] = MADE
  const linkTo = (route, t) => `${base}/${route}?${new URLSearchParams({ magnet: Buffer.from(t.magnet).toString('base64') })}`

  const DO = {
    nothing: () => wait(500),
    left: () => wait(Number(process.env.EACH_S ?? 300) * 1000),
    watch: async () => {
      await rowOf(FILM.name).getByRole('link', { name: /^Watch / }).first().click({ timeout: 10_000 })
      await plays()
      await page.goBack()
      await rowOf(FILM.name).waitFor({ timeout: 10_000 })
    },
    details: async () => {
      await rowOf(ONE.name).locator('.title').click({ timeout: 10_000 })
      const section = page.locator('main ~ section')
      for (const tab of ['Content', 'Peers', 'Trackers', 'General']) { await section.getByRole('button', { name: tab }).first().click({ timeout: 10_000 }); await wait(120) }
      await page.keyboard.press('Escape')
      await wait(200)
    },
    remove: async () => { await add(TWO); await whole(TWO.name); await remove(TWO.name) },
    pause: async () => {
      await rowOf(ONE.name).getByRole('button', { name: /^(Pause|Stop) / }).click({ timeout: 10_000 })
      await rowOf(ONE.name).getByRole('button', { name: /^(Resume|Start) / }).click({ timeout: 10_000 })
      await rowOf(ONE.name).getByRole('button', { name: /^(Pause|Stop) / }).waitFor({ timeout: 10_000 })
    },
    vpn: async () => {
      for (const want of ['true', 'false']) {
        const toggle = page.locator('[role="switch"].vpn')
        await toggle.click({ timeout: 10_000 })
        const off = page.getByRole('button', { name: 'Turn off' })
        if (want === 'false' && await off.waitFor({ timeout: 1_500 }).then(() => true, () => false)) await off.click()
        await page.waitForFunction((on) => { const s = document.querySelector('[role="switch"].vpn'); return s?.getAttribute('aria-checked') === on && !/Waiting/.test(s.textContent ?? '') }, want, { timeout: 30_000 })
        await wait(500)
      }
    },
    save: async () => {
      const tab = await context.newPage()
      const saved = tab.waitForEvent('download', { timeout: 40_000 })
      await tab.goto(linkTo('download', ONE))
      // in Chromium it may start by itself
      tab.locator('button.cta').click({ timeout: 0 }).catch(() => {})
      await (await saved).path()
      await tab.close()
    },
    tab: async () => { const tab = await context.newPage(); await tab.goto(base + '/'); await tab.locator('main .torrent').first().waitFor({ timeout: 20_000 }); await tab.close() },
    create: async () => {
      await page.getByRole('button', { name: 'Create a torrent' }).click()
      const made = page.getByRole('dialog')
      const chooser = page.waitForEvent('filechooser')
      await made.getByRole('button', { name: 'Choose a file', exact: true }).click()
      const file = join(work, 'Own.bin')
      writeFileSync(file, bytesOf(400_000, 77))
      await (await chooser).setFiles(file)
      await made.getByLabel('Trackers, one per line').fill(announce)
      await made.getByRole('button', { name: 'Create and start sharing' }).click()
      await made.getByText('is being shared').waitFor({ timeout: 60_000 })
      await made.getByRole('button', { name: 'Close' }).click()
      await whole('Own.bin')
      await remove('Own.bin')
    },
    share: async () => { await menu(FILM.name, /Share|share/); await page.getByRole('dialog').waitFor({ timeout: 5_000 }); await wait(200); await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 5_000 }) },
    embed: async () => { const tab = await context.newPage(); await tab.goto(linkTo('watch', FILM)); await plays(tab); await tab.close() },
  }

  for (const what of whats.split(',')) {
    if (!DO[what]) throw new Error(`no such thing: ${what}. ${Object.keys(DO)}`)
    await page.goto(base + '/')
    await page.locator('main').waitFor()
    for (const t of REAL ? MADE : [FILM, ONE]) { if (!await rowOf(t.name).waitFor({ timeout: 6_000 }).then(() => true, () => false)) await add(t); if (!REAL) await whole(t.name) }
    if (REAL) for (const t of MADE) say(await whole(t.name).then(() => `${t.name} is here`, () => `${t.name} is not whole yet`))
    // the first turns load what every later one uses again
    for (let i = 0; i < (what === 'left' ? 1 : 4); i++) await DO[what]()
    const seen = [[0, await look()]]
    const snapped = process.env.SNAP && (process.env.SNAP === 'page' ? main : [...workers].find(([, url]) => url.includes(process.env.SNAP))?.[0])
    const before = snapped && objects(await heapOf(snapped))
    const each = Math.max(1, Math.round(times / looks))
    const from = Date.now()
    for (let i = 1; i <= times; i++) {
      await DO[what]()
      if (i % each === 0 || i === times) seen.push([i, await look()])
      // hours of it: a run that is cut off has said what it saw
      if (what === 'left') say(`@@ ${i} ${JSON.stringify(Object.fromEntries(Object.entries(seen.at(-1)[1]).filter(([key]) => !key.startsWith(':')).map(([key, v]) => [key, Math.round(v * 10) / 10])))}`)
    }
    say(`== ${what}, ${times} times in ${Math.round((Date.now() - from) / 1000)} s`)
    const keys = [...new Set(seen.flatMap(([, at]) => Object.keys(at)))]
    for (const key of keys) {
      const values = seen.map(([, at]) => at[key] ?? 0)
      // a straight line through all looks but the first
      const pts = seen.slice(1).map(([i, at]) => [i, at[key] ?? 0]), mx = pts.reduce((a, [x]) => a + x, 0) / pts.length, my = pts.reduce((a, [, y]) => a + y, 0) / pts.length
      const slope = pts.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / (pts.reduce((a, [x]) => a + (x - mx) ** 2, 0) || 1)
      if (values.every((v) => v === values[0]) || (key.startsWith(':') && Math.abs(slope) < 0.05)) continue
      say(`   ${key.slice(0, 78).padEnd(process.env.PARTS ? 78 : 34)} ${values.map((v) => v.toFixed(v < 100 && v % 1 ? 1 : 0).padStart(8)).join('')}   ${slope >= 0 ? '+' : ''}${slope.toFixed(2)} a turn`)
    }
    if (before) {
      const heap = await heapOf(snapped), after = objects(heap)
      const more = [...after].map(([key, { n, bytes }]) => [key, n - (before.get(key)?.n ?? 0), bytes - (before.get(key)?.bytes ?? 0), n]).filter(([, n]) => n >= times * 0.8).sort((a, b) => b[2] - a[2]).slice(0, Number(process.env.TOP ?? 40))
      say(`   objects of ${process.env.SNAP} that are more by at least one in each turn:`)
      for (const [key, n, bytes, all] of more) say(`     ${key.padEnd(80)} +${String(n).padStart(6)} (${(n / times).toFixed(1)} a turn, now ${all}) ${(bytes / 1024).toFixed(0)} KB`)
      for (const name of (process.env.HELD ?? '').split(',').filter(Boolean)) {
        const [n, ways] = held(heap, name)
        say(`   ${n} of ${name}, held by:`)
        for (const way of ways) say(`     ${way.join('\n              ')}\n`)
      }
    }
  }
  await finish(0)
} catch (e) {
  say(`FAILED ${String(e.stack ?? e).slice(0, 700)}`)
  await page?.screenshot({ path: join(out, 'cycles-failed.png') }).catch(() => {})
  await finish(1)
}
