// node film.mjs <ripple checkout with build/> <seed> [steps]
// A person who watches a film at random: pauses, jumps with the bar and the arrows, reloads, closes the tab that runs the
// engine, switches the VPN, pauses the torrent or checks it from the list, while a second browser context shares the film over WebRTC.
// Every half second of the film carries its own number in white boxes, so each picture is read back and has to belong to the
// player's clock. After each step the film has to go on. The same seed watches the same way. BROWSER=firefox for that one.
// JUMPS=1 only watches and jumps, ONLY=next,watch does only those. SERIES=1 is somebody who watches a series in an app that shows Ripple's player, as Stub does: a
// page of another site frames /watch and opens one episode after the other in it.
// Prints a line `@@ seed` with how long each kind of step took until the picture moved again.
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout, seedText = '1', stepsText = '25'] = process.argv.slice(2)
const ripple = resolve(checkout), seed = Number(seedText), steps = Number(stepsText)
const kind = process.env.BROWSER ?? 'chromium'
const playwright = createRequire(join(ripple, 'package.json'))('@playwright/test')
const { offlineLaunchOptions } = await import(pathToFileURL(join(ripple, 'tests/offline-launch.ts')))
const { startTracker } = await import(pathToFileURL(join(ripple, 'tests/vpn-off/tracker.mjs')))
const PORT = Number(process.env.PORT ?? 5190 + (seed % 9))
const out = process.env.OUT ?? join(tmpdir(), 'ripple-random')
const films = process.env.FILMS ?? join(tmpdir(), 'ripple-random-films')
for (const folder of [out, films]) mkdirSync(folder, { recursive: true })
/** How long a film may stand still before it counts as a finding. */
const PATIENCE = Number(process.env.PATIENCE_S ?? 45) * 1000

let state = seed >>> 0
const random = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const upTo = (n) => Math.floor(random() * n)
const pick = (list) => list[upTo(list.length)]
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const began = Date.now()
const log = []
const say = (line) => { const text = `${((Date.now() - began) / 1000).toFixed(1).padStart(6)} ${line}`; log.push(text); if (process.env.LOUD) console.log(text) }

// --- the film: 5 minutes, about 60 MB, a keyframe every 5 s as in most, and the number of each half second in ten white boxes beside one that is always white
const SERIES = !!process.env.SERIES
const LENGTH = SERIES ? 100 : 300, BITS = 10
const KINDS = {
  h264: ['mkv', ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac']],
  vp9: ['webm', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-pix_fmt', 'yuv420p', '-c:a', 'libopus']],
}
const codec = process.env.CODEC ?? pick(Object.keys(KINDS))
const [ending_, encode] = KINDS[codec]
// an episode carries its own number too, in a second row of boxes
const EPISODES = SERIES ? ['Show/Episode 1', 'Show/Episode 2', 'Show/Episode 3', 'Special'] : ['Film']
const NAME = `Film ${codec}.${ending_}`
const pathOf = (title) => join(films, SERIES ? `series-${codec}` : '', SERIES ? `${title}.${ending_}` : NAME)
const boxesOf = (y, bits, lit) => [`drawbox=x=0:y=${y - 20}:w=640:h=80:color=black:t=fill`, `drawbox=x=4:y=${y}:w=40:h=40:color=white:t=fill`,
  ...Array.from({ length: bits }, (_, i) => lit(i) && `drawbox=x=${56 + i * 52}:y=${y}:w=40:h=40:color=white:t=fill${lit(i) === true ? '' : lit(i)}`).filter(Boolean)]
for (const [episode, title] of EPISODES.entries()) {
  const film = pathOf(title)
  if (existsSync(film)) continue
  mkdirSync(dirname(film), { recursive: true })
  const made = join(films, `making-${process.pid}.${ending_}`)
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `nullsrc=s=640x360:r=24:d=${LENGTH},geq=random(1)*160:128:128,${[
      ...boxesOf(160, BITS, (i) => `:enable='gt(bitand(floor(t*2)\\,${2 ** i})\\,0)'`), ...(SERIES ? boxesOf(260, 3, (i) => !!(episode & 2 ** i)) : [])].join(',')}`,
    '-f', 'lavfi', '-i', `sine=frequency=${330 + episode * 110}:duration=${LENGTH}:sample_rate=48000`,
    ...encode, '-b:v', '1600k', '-maxrate', '2000k', '-bufsize', '4000k', '-g', '120', '-ac', '2', '-t', String(LENGTH), made], { encoding: 'utf8' })
  if (run.status !== 0) { console.log(`seed ${seed}: no film: ${run.stderr.slice(0, 400)}`); process.exit(4) }
  renameSync(made, film)
}
const film = pathOf(EPISODES[0])
const RATE = statSync(film).size / LENGTH
// the sharer sends one and a half to eight times what the film needs
const UP = Number(process.env.UP || Math.round(RATE * pick((process.env.UP_TIMES || '1.5,3,8').split(',').map(Number))))

const server = spawn('npx', ['serve', '-s', '-C', '-p', String(PORT), resolve(ripple, process.env.BUILD ?? 'build')], { cwd: ripple, env: { ...process.env, NO_UPDATE_CHECK: '1' }, stdio: 'ignore', detached: true })
const tracker = await startTracker()
// BASE: a site that is live, instead of a build
const live = process.env.BASE, base = live ?? `http://127.0.0.1:${PORT}`
for (let i = 0; i < 100; i++) { if (await fetch(base).then((r) => r.ok, () => false)) break; await wait(100) }
const browser = await playwright[kind].launch(kind === 'chromium'
  ? { headless: true, args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', ...(live
    ? ['--host-resolver-rules=MAP ripple-tracker.test 127.0.0.1', '--allow-running-insecure-content', '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,LocalNetworkAccessChecksWebRTC']
    : ['--host-resolver-rules=MAP ripple-tracker.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'])] }
  : offlineLaunchOptions(kind, { headless: true, firefoxUserPrefs: { 'media.volume_scale': '0.0', 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0, 'media.peerconnection.ice.loopback': true, 'media.peerconnection.ice.obfuscate_host_addresses': false } }))
const announce = `ws://ripple-tracker.test:${tracker.port}`
// the app around the player: localhost is another site than 127.0.0.1, so what Ripple stores in there is apart from its own pages'
const app = SERIES && createServer((_, answer) => answer.setHeader('content-type', 'text/html').end(`<!doctype html><title>An app</title>
<style>html, body, iframe { margin: 0; width: 100%; height: 100%; border: 0; overflow: hidden; background: #000 }</style><script>
  const said = [], show = (url) => { document.querySelector('iframe')?.remove(); document.body.append(Object.assign(document.createElement('iframe'), { allow: 'autoplay *; fullscreen *; microphone *', src: url })) }
  const ask = (what) => document.querySelector('iframe').contentWindow.postMessage(what, '*')
  addEventListener('message', ({ data }) => { if (data?.ripple) said.push(data) })
</script><body>`)).listen(0)

const prepare = ([began, BITS, wire]) => {
  const note = (line) => console.debug(`~${((Date.now() - began) / 1000).toFixed(2).padStart(7)} ${line}`)
  note(`page ${location.pathname}${location.search.slice(0, 40)}`)
  window.__engines = 0
  window.__fatal = []
  try {
    // once: Ripple stores the VPN's On by taking the key away
    if (!localStorage.getItem('walk:ready')) for (const [key, value] of [['walk:ready', '1'], ['ripple:demo-seeded', '1'], ['ripple:add-dialog', '0'], ['ripple:vpn', 'off']]) localStorage.setItem(key, value)
  } catch { /* a frame */ }
  addEventListener('cancel', (e) => { if (e.target instanceof HTMLInputElement) e.stopImmediatePropagation() }, true)
  delete window.showDirectoryPicker
  delete window.showOpenFilePicker
  const Native = window.Worker
  window.Worker = class extends Native {
    constructor(url, options) {
      super(url, options)
      if (!/\/assets\/worker-/.test(String(url))) return
      window.__engine = this
      window.__engines++
      note('engine started')
      const end = this.terminate.bind(this)
      this.terminate = () => { note('engine ended'); end() }
      let last = '', held = null
      this.addEventListener('message', ({ data }) => {
        if (data?.type === 'state') {
          for (const t of data.torrents ?? []) if (t.files) (window.__files ??= {})[t.magnet.match(/btih:(\w+)/)[1].toLowerCase()] = t.files.files.map((f) => f.path)
          for (const t of data.torrents ?? []) {
            const st = t.status
            const line = `#${t.handle} state ${st?.state} ${st?.paused ? 'paused' : 'runs'}${t.userPaused ? ' userPaused' : ''} ${st?.numPeers} peers ${Math.round((st?.totalDone ?? 0) / 1e6)} MB`
            if (last !== line) { last = line; note(`  < ${line}`) }
            // which pieces came since the last state
            const { bitfield } = t
            if (!bitfield) continue
            const now = Array.from({ length: bitfield.numPieces }, (_, p) => !!((bitfield.pieces[p >> 3] ?? 0) & (0x80 >> (p & 7))))
            const came = now.flatMap((has, p) => (has && !held?.[p] ? [p] : [])), runs = []
            for (const p of came) if (runs.at(-1)?.[1] === p - 1) runs.at(-1)[1] = p; else runs.push([p, p])
            held = now
            if (came.length) note(`  + ${runs.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(' ')}`)
          }
        } else if (['ready', 'fatal', 'error', 'worker-error', 'add-failed', 'added', 'storage-unavailable'].includes(data?.type)) note(`  < ${JSON.stringify(data).slice(0, 200)}`)
        // an engine made with rigs/ripple-engine/why.py says why it asks a peer for nothing
        if (data?.type === 'lt-why') for (const [at, text] of data.notes) console.debug(`~${((at - began) / 1000).toFixed(2).padStart(7)}   * ${text}`)
        if (data?.type === 'fatal' || data?.type === 'worker-error') window.__fatal.push(JSON.stringify(data).slice(0, 300))
        else if (/read/.test(data?.type ?? '')) note(`  < ${data.type} ${data.id ?? ''} ${data.error ?? data.bytes?.byteLength ?? data.data?.byteLength ?? ''}`)
      })
      const post = this.postMessage.bind(this)
      this.postMessage = (m, ...rest) => {
        if (typeof m?.type === 'string' && !['inspect', 'torrent-detail', 'set-folders', 'close-sockets'].includes(m.type)) note(`  > ${m.type} ${m.id ?? ''} ${m.handle === undefined ? '' : `#${m.handle}${m.fileIndex === undefined ? '' : `/${m.fileIndex}`} `}${m.offset !== undefined ? `${(m.offset / 1e6).toFixed(2)} MB +${m.size ?? m.len ?? ''}` : ''}`)
        return post(m, ...rest)
      }
    }
  }
  // what the player asks of the browser's own: where it jumps, what it hands over and takes away
  const clock = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
  Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...clock, set(t) { note(`  clock ${this.currentTime.toFixed(2)} to ${Number(t).toFixed(2)}`); clock.set.call(this, t) } })
  const holds = (buffer) => { try { return Array.from({ length: buffer.buffered.length }, (_, i) => `${buffer.buffered.start(i).toFixed(2)}-${buffer.buffered.end(i).toFixed(2)}`).join(' ') } catch { return 'gone' } }
  if (window.SourceBuffer) for (const name of ['appendBuffer', 'remove']) {
    const own = SourceBuffer.prototype[name]
    SourceBuffer.prototype[name] = function (...rest) {
      const what = name === 'remove' ? `takes ${rest.map((n) => n.toFixed(2)).join('-')}` : `gives ${rest[0].byteLength}`
      this.addEventListener('updateend', () => note(`  ${what}, holds ${holds(this)}`), { once: true })
      return own.apply(this, rest)
    }
  }
  // what goes over the data channels, as `?` asked, `x` cancelled, `!` refused and `.` sent, each with its piece and block
  if (wire) {
    let connections = 0
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(...rest) {
        super(...rest)
        const n = ++connections
        this.addEventListener('connectionstatechange', () => note(`  link ${n} ${this.connectionState}`))
        const { close } = this
        this.close = () => { note(`  link ${n} closed here`); close.call(this) }
      }
    }
    const reader = (from) => {
      let bytes = new Uint8Array(0), greeted = false
      return (chunk) => {
        const next = new Uint8Array(bytes.length + chunk.byteLength)
        next.set(bytes); next.set(new Uint8Array(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength), bytes.length); bytes = next
        if (!greeted) { if (bytes.length < 68) return; bytes = bytes.subarray(68); greeted = true }
        let said = ''
        for (;;) {
          if (bytes.length < 4) break
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), length = view.getUint32(0)
          if (bytes.length < 4 + length) break
          const sign = length ? { 6: '?', 7: '.', 8: 'x', 16: '!' }[bytes[4]] : undefined
          if (sign) said += ` ${sign}${view.getUint32(5)}:${view.getUint32(9) / 16384}`
          else if (length === 1) said += ` ${['choke', 'unchoke', 'wants', 'wants nothing'][bytes[4]] ?? `(${bytes[4]})`}`
          bytes = bytes.subarray(4 + length)
        }
        if (said) note(`${from}${said}`)
      }
    }
    const sends = new WeakMap(), channel = RTCDataChannel.prototype, { send } = channel
    // before Ripple's own listener, which gives the bytes away
    const hear = (c) => { if (sends.has(c)) return; sends.set(c, reader('to  ')); const read = reader('from'); EventTarget.prototype.addEventListener.call(c, 'message', ({ data }) => read(data)) }
    const { set } = Object.getOwnPropertyDescriptor(channel, 'onmessage')
    Object.defineProperty(channel, 'onmessage', { set(f) { hear(this); set.call(this, f) } })
    channel.addEventListener = function (type, ...rest) { if (type === 'message') hear(this); return EventTarget.prototype.addEventListener.call(this, type, ...rest) }
    channel.send = function (data) { hear(this); sends.get(this)(data); return send.call(this, data) }
  }
  const canvas = document.createElement('canvas')
  canvas.width = 640; canvas.height = 80
  const paint = canvas.getContext('2d', { willReadFrequently: true })
  /** The half second the picture shows, null for none, and what the player says beside it. */
  window.__look = () => {
    const v = document.querySelector('main video')
    if (!v) return { none: true, page: document.body.innerText.replace(/\s+/g, ' ').slice(0, 200) }
    let shows = null, episode = null
    if (v.videoWidth && v.readyState >= 2) {
      for (const [row, y] of [160, 260].entries()) paint.drawImage(v, 0, v.videoHeight * y / 360, v.videoWidth, v.videoHeight * 40 / 360, 0, row * 40, 640, 40)
      const lit = (x, row) => paint.getImageData(x + 14, row * 40 + 14, 12, 12).data.reduce((sum, n, i) => (i % 4 === 0 ? sum + n : sum), 0) / 144
      /** The number in a row of boxes, null where its first one is not white. */
      const number = (row, bits) => (lit(4, row) > 128 ? Array.from({ length: bits }, (_, i) => (lit(56 + i * 52, row) > 128 ? 2 ** i : 0)).reduce((a, b) => a + b, 0) : null)
      const half = number(0, BITS)
      if (half !== null) shows = half / 2
      episode = number(1, 3)
    }
    return {
      t: v.currentTime, shows, episode, paused: v.paused, seeking: v.seeking, ready: v.readyState, ended: v.ended, length: v.duration,
      error: v.error?.message ?? document.querySelector('main .errors')?.textContent ?? null,
      says: document.querySelector('.loading-information')?.textContent ?? '', peers: document.querySelector('[data-testid="peers"]')?.textContent ?? '',
      buffered: Array.from({ length: v.buffered.length }, (_, i) => `${v.buffered.start(i).toFixed(0)}-${v.buffered.end(i).toFixed(0)}`).join(' '),
    }
  }
}
const problems = []
const problem = (text) => { problems.push(text.replace(/\s*\n\s*/g, ' ')); say(`PROBLEM ${text}`) }
const contextFor = async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 } })
  if (kind === 'chromium') await context.grantPermissions(['microphone'], SERIES ? {} : { origin: base })
  await context.addInitScript(prepare, [began, BITS, !!process.env.WIRE])
  return context
}
/** What the pages said to the engine and heard from it, a page that is gone included. */
const traced = []
// The last ones: a read that ends as its torrent is paused in the list, and the tracker's connection of a page that goes
const NOISE = /fkn\.app|wss:|ERR_NAME_NOT_RESOLVED|ERR_FAILED|ERR_INTERNET_DISCONNECTED|NS_BINDING_ABORTED|Blocked attempt|codec frame size is not set|Error: Cancelled|Reading the video file failed|ws:\/\/ripple-tracker/
// In a series: a player that is closed while it starts has its last read cut off, and says so of a film nobody sees any more
const CLOSED = /Could not find codec parameters|Consider increasing the value|File ended prematurely|Unsupported pixel format|CHUNK_DEMUXER_ERROR_APPEND_FAILED|Truncating packet|Seek to desired resync point failed/
const listen = (page, who) => {
  page.on('console', (m) => { if (m.type() === 'debug' && m.text().startsWith('~')) traced.push(`${m.text().slice(1)}   (${who})`) })
  page.on('pageerror', (e) => problem(`${who}: page error ${String(e).slice(0, 300)}`))
  page.on('console', async (m) => {
    if (m.type() !== 'error') return
    // Firefox writes an error without what it says
    const words = await Promise.all(m.args().map((arg) => arg.evaluate((v) => (v instanceof Error ? `${v.name}: ${v.message}` : String(v))).catch(() => '')))
    const text = `${words.join(' ') || m.text()} ${m.location().url}`
    if (!NOISE.test(text) && !(SERIES && CLOSED.test(text))) problem(`${who}: console ${text.slice(0, 300)}`)
  })
}
let watching, lists = [], doing = 'the start', ending = false
const inTime = (what, ms, else_) => Promise.race([Promise.resolve(what).catch((e) => `${else_}: ${String(e).slice(0, 80)}`), wait(ms).then(() => else_)])
const took = []
const finish = async (code) => {
  if (ending) return new Promise(() => {})
  ending = true
  if (code) for (const [i, page] of [watching, ...lists].filter(Boolean).entries()) {
    await inTime(page.screenshot({ path: join(out, `film-${seed}-look-${i}.png`), timeout: 5_000 }), 6_000, '')
  }
  if (code || process.env.TRACE) writeFileSync(join(out, `film-${seed}-trace.txt`), traced.join('\n') + '\n')
  await browser.close().catch(() => {})
  await tracker.close().catch(() => {})
  try { process.kill(-server.pid) } catch { /* gone */ }
  if (app) app.close()
  writeFileSync(join(out, `film-${seed}.log`), log.join('\n') + '\n')
  const fromConsole = (text) => Number(/: console /.test(text)), first = [...new Set(problems)].sort((a, b) => fromConsole(a) - fromConsole(b)).slice(0, 3)
  console.log(`@@ seed ${seed} ${codec} ${(UP / RATE).toFixed(1)}x ${took.map(([what, s]) => `${what} ${s.toFixed(1)}`).join(', ')}`)
  console.log(`seed ${seed}: ${code === 0 ? 'fine' : 'FOUND'} ${steps} steps in ${Math.round((Date.now() - began) / 1000)} s${problems.length ? ' | ' + first.join(' | ') : ''}`)
  process.exit(code)
}
setTimeout(() => { problem(`the walk itself took too long, at: ${doing}`); void finish(2) }, Number(process.env.LIMIT_S ?? 900) * 1000).unref()

try {
  // --- the one who shares
  const source = await (await contextFor()).newPage()
  listen(source, 'source')
  await source.goto(base + '/')
  await source.getByRole('button', { name: 'Create a torrent' }).click()
  const dialog = source.getByRole('dialog')
  /** Shares a file, or a folder of them, and gives its magnet. */
  const share = async (path, folder) => {
    const chooser = source.waitForEvent('filechooser')
    await dialog.getByRole('button', { name: folder ? 'Choose a folder' : 'Choose a file', exact: true }).click()
    await (await chooser).setFiles(path)
    await dialog.getByLabel('Trackers, one per line').fill(announce)
    await dialog.getByRole('button', { name: 'Create and start sharing' }).click()
    await dialog.getByText('is being shared').waitFor({ timeout: 120_000 })
    const hash = await dialog.locator('code').first().textContent()
    return { hash: hash.toLowerCase(), magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(path.split('/').at(-1))}&tr=${encodeURIComponent(announce)}` }
  }
  const first = await share(SERIES ? dirname(film) : film, SERIES)
  /** What the app opens: each episode of the folder by its place in the torrent, and a film of its own, which names no file. */
  let playable = [first]
  if (SERIES) {
    await dialog.getByRole('button', { name: 'Create another' }).click()
    const special = await share(pathOf(EPISODES[3]))
    await source.waitForFunction((hash) => window.__files?.[hash], first.hash, { timeout: 30_000 })
    const files = await source.evaluate((hash) => window.__files[hash], first.hash)
    playable = [...[1, 2, 3].map((n) => ({ ...first, fileIndex: files.findIndex((path) => path.endsWith(`Episode ${n}.${ending_}`)) })), special]
  }
  await dialog.getByRole('button', { name: 'Close' }).click()
  const send = (up) => source.evaluate((bytes) => window.__engine.postMessage({ type: 'set-session-limits', down: 0, up: bytes }), up)
  await send(UP)
  say(`${NAME}, ${(RATE / 1e3).toFixed(0)} kB/s, shared at ${(UP / RATE).toFixed(1)} times that`)

  // --- the one who watches
  const context = await contextFor()
  const urlOf = ({ magnet, fileIndex }) => `${base}/watch?${new URLSearchParams({ magnet: Buffer.from(magnet).toString('base64'), ...(fileIndex === undefined ? {} : { fileIndex: String(fileIndex) }) })}`
  const openList = async () => { const page = await context.newPage(); listen(page, `list ${lists.length + 1}`); await page.goto(base + '/'); lists.push(page); return page }
  if (!SERIES && random() < 0.6) { await openList(); say('a list is open first, and runs the engine') }
  watching = await context.newPage()
  listen(watching, 'the player')
  /** The page the player is in: the tab, or the frame an app shows it in. */
  const view = () => (SERIES ? watching.frames().find((f) => f.url().includes('/watch')) : watching)
  const nothing = { none: true, page: 'no frame' }
  const look = () => (SERIES ? view()?.evaluate(() => window.__look?.()).then((seen) => seen ?? nothing, () => nothing) ?? Promise.resolve(nothing) : watching.evaluate(() => window.__look()))
  /** Which one the person wants to see. */
  let episode = 0
  /** What the person wants: a film that runs, or stands. Where they jumped to last, until it is there. */
  let runs = true, target = null, vpn = false, wrongSince = 0, standsSince = 0, last = null
  /** Looks until the film does what the person wants, and gives how long that took. */
  const settles = async (what, patience = PATIENCE) => {
    const from = Date.now()
    standsSince = 0
    let moved = 0, first = null
    for (;;) {
      const now = await look()
      last = now
      if (now.error) return problem(`after "${what}" the player says ${now.error}`)
      if (now.none) { if (Date.now() - from > patience) return problem(`after "${what}" there is no player: ${now.page}`); await wait(100); continue }
      // a picture of another time than the clock's, for more than a second
      const other = SERIES && now.episode !== null && now.episode !== episode
      const wrong = !other && !now.seeking && now.shows !== null && Math.abs(now.shows - now.t) > 1.1
      if (!wrong) wrongSince = 0
      else if (!wrongSince) wrongSince = Date.now()
      if (wrong) traced.push(`${((Date.now() - began) / 1000).toFixed(2).padStart(7)} -- clock ${now.t.toFixed(2)}, picture ${now.shows}, ready ${now.ready}, ${now.paused ? 'stands' : 'runs'}, holds ${now.buffered}`)
      if (wrong && Date.now() - wrongSince > 1500) return problem(`after "${what}" the clock is at ${now.t.toFixed(1)} s and the picture of ${now.shows} s`)
      const there = target === null || (now.t > target - 1.5 && now.t < target + 4 + (Date.now() - from) / 1000)
      // for 3 s in a row: a film is there a moment before it is told to run
      if (now.paused !== runs || now.ended || now.ready < 1) standsSince = 0
      else if (!standsSince) standsSince = Date.now()
      if (standsSince && Date.now() - standsSince > 3000) return problem(`after "${what}" the film ${runs ? 'stands though it should run' : 'runs though it was paused'}, at ${now.t.toFixed(1)} s`)
      // the one before stands until the next has its first picture
      if (other || (SERIES && now.episode === null && now.shows !== null)) {
        if (Date.now() - from > patience) return problem(`after "${what}" the picture is of episode ${now.episode + 1}, wanted ${episode + 1}`)
        first = null
        await wait(50)
        continue
      }
      if (now.ended && runs && (target === null || target > LENGTH - 5)) { runs = false; target = null; return say(`${what}: the end`) }
      if (now.ended) { if (Date.now() - from > 3000) return problem(`after "${what}" the player stays at the end`); await wait(50); continue }
      if (there && !now.seeking && now.shows !== null && !wrong) {
        if (!runs) { target = null; break }
        if (first === null || now.t < first) first = now.t
        moved = now.t - first
        if (moved >= 0.6) { target = null; break }
      } else first = null
      if (Date.now() - from > patience) return problem(`after "${what}" the film stood for ${patience / 1000} s: ${JSON.stringify(now)}, wanted ${target?.toFixed(1) ?? 'to go on'}`)
      await wait(50)
    }
    const s = (Date.now() - from) / 1000 - moved
    traced.push(`${((Date.now() - began) / 1000).toFixed(2).padStart(7)} == ${what}: ${s.toFixed(1)} s, at ${last.t.toFixed(1)}`)
    took.push([what.split(' ')[0], Math.max(0, s)])
    say(`${what}: ${s.toFixed(1)} s, at ${last.t.toFixed(1)}, holds ${last.buffered}, ${last.peers}`)
  }
  if (SERIES) {
    await watching.goto(`http://localhost:${app.address().port}/`)
    await watching.evaluate((url) => show(url), urlOf(playable[0]))
  } else await watching.goto(urlOf(playable[0]))
  await settles('start')

  const bar = async () => {
    await watching.mouse.move(400 + upTo(300), 300 + upTo(100))
    const box = await view().locator('.progress-bar').first().boundingBox({ timeout: 5_000 })
    return { x: (part) => box.x + box.width * part, y: box.y + box.height / 2 }
  }
  const switchVpn = async (on) => {
    const chip = view().locator('.media-information [role="switch"]')
    await watching.mouse.move(400 + upTo(300), 300 + upTo(100))
    await chip.click({ timeout: 5_000 })
    if (!on) { const off = view().getByRole('button', { name: 'Turn off' }); if (await off.waitFor({ timeout: 2_000 }).then(() => true, () => false)) await off.click() }
    vpn = on
  }
  /** A key for the player, wherever the focus went. */
  const press = async (key) => { if (SERIES) await view().evaluate(() => window.focus()); await watching.keyboard.press(key) }
  /** The app opens another one in the player that is there, and is told so. */
  const open = async (next) => {
    const before = await watching.evaluate(() => said.filter((m) => m.ripple === 'opened').length)
    await watching.evaluate((what) => ask({ ripple: 'open', ...what }), playable[next])
    episode = next; runs = true; target = null
    await watching.waitForFunction((n) => said.filter((m) => m.ripple === 'opened').length > n, before, { timeout: 10_000 })
  }
  const another = () => (episode + 1 + upTo(playable.length - 1)) % playable.length
  const row = (page) => page.locator('main .torrent').first()
  const actions = {
    watch: [6, async () => { const ms = 1000 + upTo(8000); await wait(ms); return `watch for ${(ms / 1000).toFixed(1)} s` }],
    // a button that was pressed last, as the VPN's, has the space bar for itself
    pause: [4, async () => { const key = pick(['k', ' ']); await press(await view().evaluate(() => document.activeElement?.tagName === 'BUTTON') ? 'k' : key); runs = !runs; return runs ? 'play' : 'pause' }],
    arrows: [4, async () => {
      const key = pick(['ArrowRight', 'ArrowRight', 'ArrowLeft']), times = 1 + upTo(5)
      const { t } = await look()
      for (let i = 0; i < times; i++) { await press(key); await wait(upTo(250)) }
      // 5 s a press
      target = Math.min(LENGTH, Math.max(0, t + (key === 'ArrowRight' ? 5 : -5) * times))
      return `arrows ${key} ${times} times from ${t.toFixed(0)}`
    }],
    jump: [6, async () => {
      const part = 0.01 + random() * 0.95, b = await bar()
      await watching.mouse.move(b.x(part), b.y); await watching.mouse.click(b.x(part), b.y)
      target = part * LENGTH
      return `jump to ${target.toFixed(0)}`
    }],
    near: [2, async () => {
      const { t } = await look(), part = Math.min(0.97, Math.max(0.01, (t - 20 + upTo(60)) / LENGTH)), b = await bar()
      await watching.mouse.click(b.x(part), b.y)
      target = part * LENGTH
      return `near jump to ${target.toFixed(0)}`
    }],
    jumps: [2, async () => {
      const b = await bar()
      for (let i = 2 + upTo(4); i--;) { const part = 0.01 + random() * 0.95; await watching.mouse.click(b.x(part), b.y); target = part * LENGTH; await wait(upTo(900)) }
      return `jumps, the last to ${target.toFixed(0)}`
    }],
    drag: [2, async () => {
      const b = await bar(), a = 0.05 + random() * 0.9, z = 0.05 + random() * 0.9
      await watching.mouse.move(b.x(a), b.y); await watching.mouse.down()
      for (let i = 1; i <= 8; i++) { await watching.mouse.move(b.x(a + (z - a) * i / 8), b.y); await wait(60) }
      await watching.mouse.up()
      target = z * LENGTH
      return `drag to ${target.toFixed(0)}`
    }],
    closeEngine: [3, async () => {
      if (!lists.length) return null
      const at = (await Promise.all(lists.map((p) => p.evaluate(() => window.__engines > 0)))).indexOf(true)
      await lists.splice(Math.max(0, at), 1)[0].close()
      return at < 0 ? 'close a list' : 'closed-engine tab'
    }],
    list: [2, async () => { if (lists.length >= 2) return null; await openList(); return 'open a list' }],
    vpn: [2, async () => {
      await switchVpn(true)
      const ms = 500 + upTo(6000); await wait(ms)
      await switchVpn(false)
      return `vpn on for ${(ms / 1000).toFixed(1)} s and off`
    }],
    reload: [2, async () => {
      await watching.reload()
      if (SERIES) await watching.evaluate((url) => show(url), urlOf(playable[episode]))
      runs = true; target = null
      return 'reload'
    }],
    next: [SERIES ? 7 : 0, async () => { await open(another()); return `next, episode ${episode + 1} opened in place` }],
    prepared: [SERIES ? 4 : 0, async () => {
      const next = another()
      await watching.evaluate((what) => ask({ ripple: 'prepare', ...what }), playable[next])
      const ms = upTo(6000); await wait(ms)
      await open(next)
      return `prepared for ${(ms / 1000).toFixed(1)} s, then episode ${episode + 1}`
    }],
    hurried: [SERIES ? 3 : 0, async () => { for (let i = 2 + upTo(3); i--;) { await open(another()); await wait(upTo(1500)) } return `hurried, the last episode ${episode + 1}` }],
    frame: [SERIES ? 2 : 0, async () => { episode = another(); await watching.evaluate((url) => show(url), urlOf(playable[episode])); runs = true; target = null; return `frame of its own for episode ${episode + 1}` }],
    again: [1, async () => {
      await watching.goto(base + '/')
      await watching.getByRole('link', { name: /^Watch / }).first().click({ timeout: 20_000 })
      runs = true; target = null
      return 'again from the list'
    }],
    stopTorrent: [2, async () => {
      if (!lists.length) return null
      const button = (name) => row(lists[0]).getByRole('button', { name })
      if (!await button(/^Pause /).count()) return null
      await button(/^Pause /).click({ timeout: 5_000 }); await wait(500 + upTo(5000))
      await button(/^(Resume|Start) /).click({ timeout: 5_000 })
      return 'torrent paused and resumed in the list'
    }],
    check: [1, async () => {
      if (!lists.length) return null
      const box = await row(lists[0]).boundingBox()
      await lists[0].mouse.click(box.x + box.width / 3, box.y + 14, { button: 'right' })
      await lists[0].getByRole('menuitem', { name: 'Force recheck' }).click({ timeout: 3_000 })
      return 'recheck from the list'
    }],
    slow: [2, async () => { await send(Math.round(RATE / 3)); const ms = 2000 + upTo(6000); await wait(ms); await send(UP); return `slow sharer for ${(ms / 1000).toFixed(1)} s` }],
    mute: [1, async () => { await press('m'); await press(pick(['ArrowUp', 'ArrowDown'])); return 'mute and volume' }],
  }
  // an app's page has none of Ripple's own lists beside it: what Ripple stores there is its own
  if (SERIES) for (const name of ['closeEngine', 'list', 'again', 'stopTorrent', 'check']) actions[name][0] = 0
  if (process.env.ONLY) for (const name in actions) if (!process.env.ONLY.split(',').includes(name)) actions[name][0] = 0
  if (process.env.JUMPS) for (const name in actions) if (!['watch', 'arrows', 'jump', 'near', 'jumps', 'drag'].includes(name)) actions[name][0] = 0
  const bag = Object.entries(actions).flatMap(([name, [weight]]) => Array(weight).fill(name))
  for (let done = 0, tries = 0; done < steps && tries < steps * 5 && !problems.length; tries++) {
    const name = pick(bag)
    doing = name
    // at the end the player offers to play it again, as `k` does
    if (last?.ended && !['jump', 'reload', 'again', 'next', 'prepared', 'hurried', 'frame'].includes(name)) continue
    // and a jump back from the end shows a picture that stands, as in every browser's own player
    if (last?.ended) runs = name !== 'jump'
    let what
    try { what = await actions[name][1]() } catch (e) { problem(`${name} could not be done: ${String(e).split('\n')[0].slice(0, 200)}`); break }
    if (!what) continue
    done++
    await settles(what)
  }
  for (const page of [view(), ...lists]) for (const text of await page.evaluate(() => window.__fatal)) problem(`the engine: ${text}`)
} catch (e) { problem(`stopped at ${doing}: ${String(e).slice(0, 400)}`) }
await finish(problems.length ? 1 : 0)
