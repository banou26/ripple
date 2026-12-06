// Real refused-write coverage in Firefox's fixed 2 GiB frame room against local transmission seeders (APP-1297).
//
// `tests/full-room.spec.ts` runs headless with no peers and checks only what happens BEFORE a write is refused.
// Here local seeders serve sparse faststart MP4 fixtures over WebVPN inside netns.sh so writes really fill OPFS until
// Firefox refuses with QuotaExceededError (via @banou/ponyfill's short-write check), proving what happens AFTER refusal:
// a release moves to a sliding window (`Streams as you watch`) once a cold film can be evicted, a batch's left episode
// goes once the next episode needs its room, and a release that still cannot fit shows "Too big for this browser's storage here".
// Runs only under playwright.rig.config.ts (`npm run test:e2e:rig`, see tests/swarm-rig/README.md).
import type { BrowserType, LaunchOptions, Page, ViewportSize } from '@playwright/test'

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { DEMO_SEEDED_KEY } from '../src/torrent/constants'
import { bencode, magnetFor, type Bencodable, type Fixture } from './swarm-rig/fixture'
import { SeederFleet } from './swarm-rig/seeders'

test.use({ headless: false })

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const CHUNK = 64 * MiB
// divides 64 MiB evenly (16 pieces per chunk), so multi-file episodes never share a piece
const PIECE_LENGTH = 4 * MiB
const STORAGE_LINE = /Too big for this browser|Out of storage space/
const TOO_BIG_LINE = /Too big for this browser's storage here/
const WINDOW_NOTE = 'Streams as you watch'
const STATE = process.env.RIPPLE_RIG_STATE ?? join(tmpdir(), 'ripple-swarm-rig')
const FFMPEG = process.env.RIG_FFMPEG ?? 'ffmpeg'
const topology = JSON.parse(readFileSync(new URL('./swarm-rig/topology.json', import.meta.url), 'utf8'))

// Dummy unseeded releases whose OPFS chunks/files hold room before the test torrent opens.
const dummyTorrent = (name: string, sizes: number[], pieceLength = 16 * MiB) => {
  const total = sizes.reduce((a, b) => a + b, 0)
  const pieces = Buffer.concat(Array.from({ length: Math.ceil(total / pieceLength) }, (_, i) => createHash('sha1').update(`${name}:${i}`).digest()))
  const info: Bencodable = sizes.length === 1
    ? { name, length: sizes[0]!, 'piece length': pieceLength, pieces }
    : { name, 'piece length': pieceLength, pieces, files: sizes.map((length, i) => ({ length, path: [`${name} - ${String(i + 1).padStart(2, '0')}.mkv`] })) }
  const infoBytes = bencode(info)
  const infoHash = createHash('sha1').update(infoBytes).digest('hex')
  return { infoHash, name, size: total, bytes: [...bencode({ info })], magnet: `magnet:?xt=urn:btih:${infoHash}&dn=${name}` }
}
type DummyFixture = ReturnType<typeof dummyTorrent>

const FILM = dummyTorrent('Film', [31 * CHUNK])
const OWN = dummyTorrent('Own', [10 * CHUNK])
const CACHED = dummyTorrent('Cached', [21 * CHUNK])

type SeededFixture = Fixture & { bytes: number[], totalSize: number }

const ensureBaseMp4 = (basePath: string) => {
  if (existsSync(basePath) && statSync(basePath).size > 0) return readFileSync(basePath)
  const partial = `${basePath}.partial.mp4`
  rmSync(partial, { force: true })
  const result = spawnSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2M', '-pix_fmt', 'yuv420p', '-g', '60',
    '-threads', '4', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-map_metadata', '-1',
    '-movflags', '+faststart', partial,
  ], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`ffmpeg could not build base MP4 (${result.error?.message ?? result.stderr})`)
  }
  const bytes = readFileSync(partial)
  if (bytes.length >= PIECE_LENGTH - 32) {
    throw new Error(`base MP4 (${bytes.length} B) does not leave room for 64-bit free box header inside ${PIECE_LENGTH} B piece`)
  }
  writeFileSync(basePath, bytes)
  rmSync(partial, { force: true })
  return bytes
}

const ZERO_BODY = Buffer.alloc(PIECE_LENGTH - 8)

const pieceMarker = (tag: number, pieceIndex: number) => {
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(tag, 0)
  buf.writeUInt32BE(pieceIndex, 4)
  return buf
}

/**
 * Builds a sparse MP4 whose first piece holds `baseBytes` + a 64-bit `free` box header,
 * with a unique 8-byte `(tag, pieceIndex)` marker at the end of every piece so libtorrent
 * cannot match zero-filled unallocated chunks to later pieces.
 */
const writeSparseMp4 = (filePath: string, baseBytes: Buffer, totalSize: number, tag: number): Buffer[] => {
  if (totalSize % PIECE_LENGTH !== 0 || totalSize <= PIECE_LENGTH) {
    throw new Error(`sparse MP4 size ${totalSize} must be an integer multiple of ${PIECE_LENGTH}`)
  }
  const piece0 = Buffer.alloc(PIECE_LENGTH)
  baseBytes.copy(piece0, 0)
  const freeHeader = Buffer.alloc(16)
  freeHeader.writeUInt32BE(1, 0)
  freeHeader.write('free', 4, 'ascii')
  freeHeader.writeBigUInt64BE(BigInt(totalSize - baseBytes.length), 8)
  freeHeader.copy(piece0, baseBytes.length)
  piece0[baseBytes.length + 16] = tag
  pieceMarker(tag, 0).copy(piece0, PIECE_LENGTH - 8)

  const numPieces = totalSize / PIECE_LENGTH
  const hashes: Buffer[] = [createHash('sha1').update(piece0).digest()]
  const fd = openSync(filePath, 'w')
  try {
    writeSync(fd, piece0, 0, piece0.length, 0)
    for (let p = 1; p < numPieces; p++) {
      const marker = pieceMarker(tag, p)
      writeSync(fd, marker, 0, marker.length, p * PIECE_LENGTH + PIECE_LENGTH - marker.length)
      hashes.push(createHash('sha1').update(ZERO_BODY).update(marker).digest())
    }
    ftruncateSync(fd, totalSize)
  } finally {
    closeSync(fd)
  }

  return hashes
}

const ensureFixtures = (root: string): { big: SeededFixture, pair: SeededFixture } => {
  mkdirSync(root, { recursive: true })
  const baseBytes = ensureBaseMp4(join(root, 'base-5s.mp4'))

  const bigDir = join(root, 'big')
  const bigName = 'ripple-rig-big.mp4'
  const bigFile = join(bigDir, bigName)
  const bigSize = 48 * CHUNK
  mkdirSync(bigDir, { recursive: true })
  const bigHashes = writeSparseMp4(bigFile, baseBytes, bigSize, 1)
  const bigInfo: Bencodable = { name: bigName, length: bigSize, 'piece length': PIECE_LENGTH, pieces: Buffer.concat(bigHashes) }
  const bigInfoBytes = bencode(bigInfo)
  const bigTorrentBytes = bencode({ info: bigInfo, 'creation date': 0 })
  const bigTorrentFile = join(root, 'ripple-rig-big.torrent')
  writeFileSync(bigTorrentFile, bigTorrentBytes)
  const big: SeededFixture = {
    dir: bigDir,
    file: bigFile,
    name: bigName,
    size: bigSize,
    totalSize: bigSize,
    pieceLength: PIECE_LENGTH,
    torrentFile: bigTorrentFile,
    infoHash: createHash('sha1').update(bigInfoBytes).digest('hex'),
    private: false,
    sha256: '',
    bytes: [...bigTorrentBytes],
  }

  const pairDir = join(root, 'pair')
  const pairName = 'ripple-rig-pair'
  const pairPayload = join(pairDir, pairName)
  mkdirSync(pairPayload, { recursive: true })
  const epSize = 22 * CHUNK
  const pairSpecs = [
    { path: 'Pair - 01.mp4', size: epSize, tag: 2 },
    { path: 'Pair - 02.mp4', size: epSize, tag: 3 },
  ]
  const pairHashes = pairSpecs.flatMap((spec) => writeSparseMp4(join(pairPayload, spec.path), baseBytes, spec.size, spec.tag))
  const pairInfo: Bencodable = {
    name: pairName,
    'piece length': PIECE_LENGTH,
    pieces: Buffer.concat(pairHashes),
    files: pairSpecs.map((spec) => ({ length: spec.size, path: [spec.path] })),
  }
  const pairInfoBytes = bencode(pairInfo)
  const pairTorrentBytes = bencode({ info: pairInfo, 'creation date': 0 })
  const pairTorrentFile = join(root, 'ripple-rig-pair.torrent')
  writeFileSync(pairTorrentFile, pairTorrentBytes)
  const pair: SeededFixture = {
    dir: pairDir,
    file: join(pairPayload, pairSpecs[0]!.path),
    name: pairName,
    size: epSize * 2,
    totalSize: epSize * 2,
    pieceLength: PIECE_LENGTH,
    torrentFile: pairTorrentFile,
    infoHash: createHash('sha1').update(pairInfoBytes).digest('hex'),
    private: false,
    sha256: '',
    bytes: [...pairTorrentBytes],
  }

  return { big, pair }
}

type Earlier = { t: DummyFixture, kind: 'cache' | 'library' }
type SeedOptions = {
  earlier: Earlier[]
  opened?: { infoHash: string, magnet: string, bytes?: number[] }
  chunks?: number[][]
  chunkTags?: number[]
}

const seedOrigin = (page: Page, { earlier, opened, chunks = [], chunkTags }: SeedOptions) => page.evaluate(async ({ earlier, opened, chunks, chunkTags, CHUNK, PIECE_LENGTH }) => {
  const now = Date.now()
  const pathOf = ({ t, kind }: typeof earlier[number]) => (kind === 'cache' ? '/cache/' : '/dl/') + t.infoHash
  const list: Record<string, unknown>[] = earlier.map((e) => ({
    infoHash: e.t.infoHash,
    magnet: e.t.magnet,
    savePath: pathOf(e),
    addedAt: now,
    lastUsedAt: now,
    started: true,
    ephemeral: e.kind === 'cache',
  }))
  if (opened) {
    list.push({
      infoHash: opened.infoHash,
      magnet: opened.magnet,
      savePath: `/cache/${opened.infoHash}`,
      addedAt: now - 86_400_000,
      lastUsedAt: now - 86_400_000,
      started: true,
      ephemeral: true,
    })
  }
  await new Promise<void>((resolve, reject) => {
    const openReq = indexedDB.open('keyval-store', 1)
    openReq.onupgradeneeded = () => openReq.result.createObjectStore('keyval')
    openReq.onerror = () => reject(openReq.error)
    openReq.onsuccess = () => {
      const tx = openReq.result.transaction('keyval', 'readwrite')
      const store = tx.objectStore('keyval')
      store.put(list, 'ripple:torrents')
      for (const e of earlier) store.put(new Uint8Array(e.t.bytes), `ripple:torrent:${e.t.infoHash}`)
      if (opened?.bytes) store.put(new Uint8Array(opened.bytes), `ripple:torrent:${opened.infoHash}`)
      tx.oncomplete = () => { openReq.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  })

  const code = `self.onmessage = async ({ data: { files, pieceLength } }) => {
    const root = await navigator.storage.getDirectory()
    for (const { path, size, tag, chunkIndex } of files) {
      const parts = path.split('/').filter(Boolean)
      const name = parts.pop()
      let dir = root
      for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true })
      const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle()
      if (tag !== undefined && pieceLength) {
        const marker = new Uint8Array(8)
        const view = new DataView(marker.buffer)
        const count = Math.floor(size / pieceLength)
        for (let j = 0; j < count; j++) {
          view.setUint32(0, tag, false)
          view.setUint32(4, chunkIndex * count + j, false)
          handle.write(marker, { at: (j + 1) * pieceLength - marker.length })
        }
      } else {
        handle.write(new Uint8Array(1), { at: size - 1 })
      }
      handle.flush()
      handle.close()
    }
    postMessage('planted')
  }`
  const files = [
    ...earlier.flatMap((e) => e.kind === 'cache'
      ? Array.from({ length: e.t.size / CHUNK }, (_, k) => ({ path: `${pathOf(e)}/${CHUNK}/0-${k}`, size: CHUNK, tag: undefined, chunkIndex: k }))
      : [{ path: `${pathOf(e)}/${e.t.name}`, size: e.t.size, tag: undefined, chunkIndex: 0 }]),
    ...chunks.flatMap((indices, i) => opened
      ? indices.map((k) => ({ path: `/cache/${opened.infoHash}/${CHUNK}/${i}-${k}`, size: CHUNK, tag: chunkTags?.[i], chunkIndex: k }))
      : []),
  ]
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })))
  await new Promise((resolve, reject) => {
    worker.onmessage = resolve
    worker.onerror = reject
    worker.postMessage({ files, pieceLength: PIECE_LENGTH })
  })
  worker.terminate()
}, { earlier, opened, chunks, chunkTags, CHUNK, PIECE_LENGTH })

// Runs in the framed Ripple player only.
const spy = (seededKey: string) => {
  if (window === window.top) return
  try { localStorage.setItem(seededKey, '1') } catch {}
  const rig = {
    full: [] as (boolean | 'kept')[],
    windowed: {} as Record<string, boolean>,
    running: {} as Record<string, boolean>,
    state: {} as Record<string, number | null>,
    done: {} as Record<string, number>,
    maxDone: {} as Record<string, number>,
    errors: {} as Record<string, string>,
    fatal: [] as string[],
    firstFrameAt: null as number | null,
  }
  ;(window as unknown as { __room: typeof rig }).__room = rig
  const Native = window.Worker
  const Spied = function (url: string | URL, options?: WorkerOptions) {
    const worker = new Native(url, options)
    worker.addEventListener('message', ({ data }) => {
      if (data?.type === 'fatal' || data?.type === 'worker-error') {
        rig.fatal.push(String(data.message ?? data.args))
      }
      if (data?.type === 'storage-full') rig.full.push(data.full)
      if (data?.type !== 'state') return
      for (const t of data.torrents ?? []) {
        const hash = /btih:([0-9a-f]{40})/i.exec(t.magnet)?.[1]?.toLowerCase()
        if (!hash) continue
        const totalDone = t.status?.totalDone ?? 0
        rig.windowed[hash] = t.windowed
        rig.state[hash] = t.status?.state ?? null
        rig.running[hash] = t.status?.state === 3 && !t.status.paused && !t.status.error
        rig.done[hash] = totalDone
        rig.maxDone[hash] = Math.max(rig.maxDone[hash] ?? 0, totalDone)
        if (t.status?.error) rig.errors[hash] = t.status.error
      }
    })
    return worker
  } as unknown as typeof Worker
  Object.setPrototypeOf(Spied, Native)
  Spied.prototype = Native.prototype
  window.Worker = Spied

  const poll = setInterval(() => {
    const video = document.querySelector('video')
    if (!video || typeof video.requestVideoFrameCallback !== 'function') return
    video.requestVideoFrameCallback(() => { rig.firstFrameAt ??= Date.now() })
    if (rig.firstFrameAt) clearInterval(poll)
  }, 100)
}

type BrowserSpec = { type: BrowserType, launchOptions: LaunchOptions, viewport: ViewportSize | null, baseURL: string | undefined }

type LookResult = {
  line: string | null
  kept: Record<string, boolean>
  chunks: string[]
  free: number
  usage: number
  quota: number
  full: (boolean | 'kept')[]
  windowed: boolean | undefined
  state: number | null | undefined
  running: boolean | undefined
  done: number
  maxDone: number
  torrentError: string | undefined
  fatal: string[]
  firstFrameAt: number | null
  spinning: boolean
  brokers: string[]
}

const chunksOf = (seen: { chunks: string[] }, fileIndex: number) =>
  seen.chunks.filter((name) => name.startsWith(`${fileIndex}-`)).length

const waitForRoom = async (what: string, look: () => Promise<LookResult>, pass: (seen: LookResult) => boolean, timeoutMs = 180_000) => {
  const deadline = Date.now() + timeoutMs
  let last: LookResult | undefined
  for (;;) {
    last = await look()
    if (pass(last)) return last
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs / 1000} s (${JSON.stringify(last)})`)
    await new Promise((r) => setTimeout(r, 500))
  }
}

const openRigRoom = async (
  browser: BrowserSpec,
  openedHash: string,
  magnet: string,
  fileIndex: number,
  seed: SeedOptions,
) => {
  // Launch a fresh Firefox per test (not launchPersistentContext): Playwright's Juggler
  // driver applies firefoxUserPrefs in Browser.enable after startup, which races with the
  // default persistent context's QuotaManager init and drops temporaryStorage.fixedLimit.
  const launched = await browser.type.launch({
    ...browser.launchOptions,
    headless: false,
  })
  try {
    const context = await launched.newContext({
      baseURL: browser.baseURL,
      viewport: browser.viewport,
    })
    const pageErrors: string[] = []
    const page = await context.newPage()
    page.on('pageerror', (err) => pageErrors.push(String(err)))
    await context.addInitScript(spy, DEMO_SEEDED_KEY)

    await page.goto('/legal')
    const quota = await page.evaluate(async () => (await navigator.storage.estimate()).quota ?? 0)
    expect(quota, 'THE CONTROL: Firefox did not apply the 2 GiB frame quota fixedLimit').toBeGreaterThanOrEqual(1.9 * GiB)
    expect(quota, 'THE CONTROL: Firefox did not apply the 2 GiB frame quota fixedLimit').toBeLessThanOrEqual(2.1 * GiB)

    await seedOrigin(page, seed)

    const mountWatch = async () => {
      const src = `/watch?${new URLSearchParams({ magnet: Buffer.from(magnet).toString('base64'), fileIndex: String(fileIndex) })}`
      await page.evaluate((frameSrc) => {
        const frame = Object.assign(document.createElement('iframe'), { id: 'ripple', src: frameSrc, allow: 'autoplay' })
        Object.assign(frame.style, { position: 'fixed', inset: '0', width: '100vw', height: '100vh', border: 'none' })
        document.body.append(frame)
      }, src)
      await page.bringToFront()
    }

    const lines: string[] = []
    const look = async (): Promise<LookResult> => {
      const seen = await page.evaluate(async ({ earlierHashes, openedHash, CHUNK }) => {
        const frame = (document.getElementById('ripple') as HTMLIFrameElement | null)?.contentWindow as any
        const root = await navigator.storage.getDirectory()
        const dirOf = async (path: string) => {
          let dir: FileSystemDirectoryHandle | null = root
          for (const part of path.split('/').filter(Boolean)) dir = dir ? await dir.getDirectoryHandle(part).catch(() => null) : null
          return dir
        }
        const kept: Record<string, boolean> = {}
        for (const hash of earlierHashes) kept[hash] = !!(await dirOf(`/cache/${hash}`)) || !!(await dirOf(`/dl/${hash}`))
        const chunks: string[] = []
        const chunkDir = await dirOf(`/cache/${openedHash}/${CHUNK}`)
        if (chunkDir) for await (const name of (chunkDir as unknown as { keys: () => AsyncIterable<string> }).keys()) chunks.push(name)
        const { usage = 0, quota = 0 } = await navigator.storage.estimate()
        const elements: Element[] = [...(frame?.document?.querySelectorAll('*') ?? [])]
        const brokers = [...(frame?.document?.querySelectorAll('iframe') ?? [])].map((el: HTMLIFrameElement) => el.src)
        return {
          line: frame?.document?.querySelector('.loading-information')?.textContent ?? null,
          kept,
          chunks,
          free: quota - usage,
          usage,
          quota,
          full: [...(frame?.__room?.full ?? [])] as (boolean | 'kept')[],
          windowed: frame?.__room?.windowed?.[openedHash] as boolean | undefined,
          state: frame?.__room?.state?.[openedHash] as number | null | undefined,
          running: frame?.__room?.running?.[openedHash] as boolean | undefined,
          done: (frame?.__room?.done?.[openedHash] as number | undefined) ?? 0,
          maxDone: (frame?.__room?.maxDone?.[openedHash] as number | undefined) ?? 0,
          torrentError: frame?.__room?.errors?.[openedHash] as string | undefined,
          fatal: [...(frame?.__room?.fatal ?? [])] as string[],
          firstFrameAt: (frame?.__room?.firstFrameAt as number | null | undefined) ?? null,
          spinning: elements.some((el) => frame.getComputedStyle(el, '::after').animationIterationCount === 'infinite'),
          brokers,
        }
      }, { earlierHashes: seed.earlier.map((e) => e.t.infoHash), openedHash, CHUNK })
      if (seen.line) lines.push(seen.line)
      return seen
    }

    return { close: () => launched.close(), page, pageErrors, mountWatch, look, lines }
  } catch (error) {
    await launched.close().catch(() => {})
    throw error
  }
}

const fleetFor = (f: Fixture, arm: string) => {
  const dir = join(STATE, 'seeders', arm)
  rmSync(dir, { recursive: true, force: true })
  return new SeederFleet({ dir, dataDir: f.dir, torrentFile: f.torrentFile, ...topology.seeders })
}

let fixtures: { big: SeededFixture, pair: SeededFixture }

test.beforeAll(({}, testInfo) => {
  if (testInfo.project.name === 'rig-firefox') fixtures = ensureFixtures(join(STATE, 'full-room-fixture'))
})

test.describe('Firefox fixed 2 GiB room after real refused writes on the swarm rig', () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== 'rig-firefox', 'needs playwright.rig.config.ts and Firefox fixed room: npm run test:e2e:rig')
  })

  test('windows the release and drops the cold film after a real refused write', async ({ playwright, launchOptions, viewport, baseURL }) => {
    test.setTimeout(240_000)
    const { big } = fixtures
    const fleet = fleetFor(big, 'full-room-window')
    let close: (() => Promise<void>) | undefined
    try {
      await fleet.start()
      await fleet.waitSeeding()
      const magnet = magnetFor(big, fleet.peers)
      const session = await openRigRoom(
        { type: playwright.firefox, launchOptions, viewport, baseURL },
        big.infoHash,
        magnet,
        0,
        { earlier: [{ t: FILM, kind: 'cache' }] },
      )
      close = session.close
      await session.mountWatch()

      let last = await waitForRoom('window cleanly after refusal', session.look, (seen) =>
        seen.windowed === true
        && !seen.kept[FILM.infoHash]
        && (seen.line?.includes(WINDOW_NOTE) ?? false)
        && seen.free > 64 * MiB
        && seen.running === true
        && seen.maxDone >= 2 * big.pieceLength)

      await new Promise((r) => setTimeout(r, 2_000))
      last = await session.look()
      const uploaded = await fleet.uploaded()
      // eslint-disable-next-line no-console
      console.log(`swarm-rig-full-room window ${JSON.stringify({ windowed: last.windowed, kept: last.kept, line: last.line, maxDone: last.maxDone, free: last.free, uploaded, firstFrameAt: last.firstFrameAt, brokers: last.brokers, fatal: last.fatal, errors: session.pageErrors })}`)

      expect(last.brokers.some((src) => src.startsWith(`${topology.broker.origin}/api`)), `no broker frame at ${topology.broker.origin}`).toBe(true)
      expect(last.brokers.filter((src) => /fkn\.app/.test(src)), 'a broker frame points at production').toEqual([])
      expect(uploaded.reduce((a, b) => a + b, 0), 'no bytes uploaded by local seeders').toBeGreaterThan(0)
      expect(session.lines.filter((line) => STORAGE_LINE.test(line)), 'called full while windowing').toEqual([])
      expect(last.full.filter(Boolean)).toEqual([])
      expect(last.fatal).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      await close?.().catch(() => {})
      await fleet.stop().catch(() => {})
    }
  })

  test('drops the left batch episode after a real refused write so the next episode keeps downloading', async ({ playwright, launchOptions, viewport, baseURL }) => {
    test.setTimeout(240_000)
    const { pair } = fixtures
    const fleet = fleetFor(pair, 'full-room-batch')
    let close: (() => Promise<void>) | undefined
    try {
      await fleet.start()
      await fleet.waitSeeding()
      const magnet = magnetFor(pair, fleet.peers)
      const session = await openRigRoom(
        { type: playwright.firefox, launchOptions, viewport, baseURL },
        pair.infoHash,
        magnet,
        1,
        {
          earlier: [],
          // omit PAIR.torrent in IDB so worker restore adds via `magnet` (preserving local seeder x.pe peers)
          opened: { infoHash: pair.infoHash, magnet },
          // file 0 has all 22 chunks; file 1 has chunks 1..9 so chunk 0 (head) and chunks 10..21 (including tail) are missing
          chunks: [
            Array.from({ length: 22 }, (_, k) => k),
            Array.from({ length: 9 }, (_, k) => k + 1),
          ],
          chunkTags: [2, 3],
        },
      )
      close = session.close

      const beforeMount = await session.look()
      expect(chunksOf(beforeMount, 0), 'THE CONTROL: 22 chunks of file 0 planted').toBe(22)
      expect(chunksOf(beforeMount, 1), 'THE CONTROL: 9 chunks of file 1 planted').toBe(9)

      await session.mountWatch()

      const last = await waitForRoom('batch episode dropped and resumed after refusal', session.look, (seen) =>
        chunksOf(seen, 0) === 0
        && chunksOf(seen, 1) >= 11
        && seen.free > 512 * MiB
        && (seen.running === true || seen.state === 4 || seen.state === 5))

      const uploaded = await fleet.uploaded()
      // eslint-disable-next-line no-console
      console.log(`swarm-rig-full-room batch ${JSON.stringify({ file0Chunks: chunksOf(last, 0), file1Chunks: chunksOf(last, 1), free: last.free, state: last.state, done: last.done, maxDone: last.maxDone, uploaded, firstFrameAt: last.firstFrameAt, brokers: last.brokers, fatal: last.fatal, errors: session.pageErrors })}`)

      expect(last.brokers.some((src) => src.startsWith(`${topology.broker.origin}/api`)), `no broker frame at ${topology.broker.origin}`).toBe(true)
      expect(last.brokers.filter((src) => /fkn\.app/.test(src)), 'a broker frame points at production').toEqual([])
      expect(uploaded.reduce((a, b) => a + b, 0), 'seeders did not serve next episode').toBeGreaterThanOrEqual(pair.pieceLength)
      expect(session.lines.filter((line) => STORAGE_LINE.test(line)), 'called full on batch drop').toEqual([])
      expect(last.full.filter(Boolean)).toEqual([])
      expect(last.fatal).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      await close?.().catch(() => {})
      await fleet.stop().catch(() => {})
    }
  })

  test('shows the Too big line after a real refused write when kept downloads leave no room for a window', async ({ playwright, launchOptions, viewport, baseURL }) => {
    test.setTimeout(240_000)
    const { big } = fixtures
    const fleet = fleetFor(big, 'full-room-too-big')
    let close: (() => Promise<void>) | undefined
    try {
      await fleet.start()
      await fleet.waitSeeding()
      const magnet = magnetFor(big, fleet.peers)
      const session = await openRigRoom(
        { type: playwright.firefox, launchOptions, viewport, baseURL },
        big.infoHash,
        magnet,
        0,
        { earlier: [{ t: OWN, kind: 'library' }, { t: CACHED, kind: 'cache' }] },
      )
      close = session.close
      await session.mountWatch()

      let last = await waitForRoom('Too big line after refusal', session.look, (seen) =>
        !!seen.line && TOO_BIG_LINE.test(seen.line) && seen.full.includes(true) && !seen.spinning)

      await new Promise((r) => setTimeout(r, 2_000))
      last = await session.look()
      const uploaded = await fleet.uploaded()
      // eslint-disable-next-line no-console
      console.log(`swarm-rig-full-room too-big ${JSON.stringify({ line: last.line, kept: last.kept, windowed: last.windowed, full: last.full, spinning: last.spinning, maxDone: last.maxDone, uploaded, brokers: last.brokers, fatal: last.fatal, errors: session.pageErrors })}`)

      expect(last.brokers.some((src) => src.startsWith(`${topology.broker.origin}/api`)), `no broker frame at ${topology.broker.origin}`).toBe(true)
      expect(last.brokers.filter((src) => /fkn\.app/.test(src)), 'a broker frame points at production').toEqual([])
      expect(uploaded.reduce((a, b) => a + b, 0), 'no bytes uploaded before refusal').toBeGreaterThan(0)
      expect(last.kept[OWN.infoHash], 'kept download was given up').toBe(true)
      expect(last.kept[CACHED.infoHash], 'cache was given up for nothing').toBe(true)
      expect(last.windowed).toBe(false)
      expect(last.line).toMatch(TOO_BIG_LINE)
      expect(last.fatal).toEqual([])
      expect(session.pageErrors).toEqual([])
    } finally {
      await close?.().catch(() => {})
      await fleet.stop().catch(() => {})
    }
  })
})
