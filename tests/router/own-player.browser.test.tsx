import type { EmbeddedPlayerProps } from '@banou/media-player/embed'
import type { EmbedderAsk } from '../../src/router/embedder'
import type { TorrentSnapshot } from '../../src/torrent/client'

import { cleanup, render } from 'vitest-browser-react'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

import { usePlayerSlot } from '../../src/plugins/player-slot'

const engine = vi.hoisted(() => ({
  state: (_: TorrentSnapshot[]) => {},
  ask: (_: EmbedderAsk) => {},
  picked: vi.fn(),
  watch: vi.fn(),
  read: vi.fn(),
  unwatch: vi.fn(),
  reachable: true,
}))

const shown: EmbeddedPlayerProps[] = []
vi.mock('@banou/media-player/embed', () => ({
  EmbeddedPlayer: (props: EmbeddedPlayerProps) => { shown.push(props); return null },
}))
vi.mock('../../src/router/player-choice', () => ({ prefersBuiltInPlayer: () => false }))
vi.mock('../../src/torrent/use-folder', () => ({ useReachable: () => ({ reachable: engine.reachable }) }))
vi.mock('../../src/torrent/use-quota', () => ({ useQuota: () => null }))
vi.mock('../../src/torrent/use-reachability', () => ({ useReachability: () => null, useEngineTransport: () => 'direct' }))
vi.mock('../../src/router/embedder', () => ({
  tellPicked: engine.picked,
  useEmbedder: (ask: typeof engine.ask) => { engine.ask = ask },
}))
vi.mock('../../src/torrent/client', () => {
  const client = {
    newViewerId: () => 'viewer',
    addMagnet: vi.fn(),
    onStorageUnavailable: () => () => {},
    onStorageFull: () => () => {},
    onWorkerError: () => () => {},
    onEngineReset: () => () => {},
    onState: (fn: typeof engine.state) => { engine.state = fn; return () => {} },
    read: engine.read,
    watch: engine.watch,
    unwatch: engine.unwatch,
  }
  return { getTorrentClient: () => client, setVpn: vi.fn() }
})

const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40) + '&dn=Closed'
const snapshot = {
  handle: 9, magnet, ephemeral: true, swarmDownloads: -1, displayDownloadRate: 100,
  files: { files: [{ path: 'Private/old.mkv', offset: 0, size: 48 }, { path: 'Private/new.mkv', offset: 48, size: 16 }] },
  bitfield: { pieceLength: 16, numPieces: 4, length: 64, pieces: Uint8Array.of(0xb0) },
  status: { numPeers: 4, numSeeds: 1, state: 3, totalDone: 48, progress: 0.75, uploadRate: 0 },
} as unknown as TorrentSnapshot

const latest = () => shown[shown.length - 1]!
const Slot = () => {
  const slot = usePlayerSlot()
  return <output>{slot?.overlay && slot.box ? slot.file : 'absent'}</output>
}
const open = async () => {
  const { default: Embed } = await import('../../src/router/embed')
  const { IntlRoot } = await import('../../src/i18n')
  const page = await render(<IntlRoot>
    <MemoryRouter initialEntries={['/watch?magnet=' + btoa(magnet) + '&fileIndex=0&audio=ja&subtitles=fr&anime=1']}>
      <Embed/>
      <Slot/>
    </MemoryRouter>
  </IntlRoot>)
  await expect.poll(() => latest()?.video).toBe(1)
  return page
}
afterEach(async () => {
  await cleanup()
  shown.length = 0
  engine.reachable = true
  vi.clearAllMocks()
})

it('passes only file ranges and hints, cancels a pending read on Next and keeps quiet reads out of playback', async () => {
  const screen = await open()
  expect(latest().read).toBeUndefined()
  expect(latest().thumbnailRead).toBeUndefined()
  engine.state([snapshot])
  await expect.poll(() => latest().size).toBe(48)
  const before = latest()
  expect(before.downloadedRanges).toEqual([{ startByteOffset: 0, endByteOffset: 16 }, { startByteOffset: 32, endByteOffset: 48 }])
  expect(before).toMatchObject({ preferredAudioLanguage: 'ja', preferredSubtitleLanguage: 'fr', anime: true })
  for (const absent of ['title', 'magnet', 'infoHash', 'onPreferredAudioLanguageChange', 'onPreferredSubtitleLanguageChange', 'onNormalizeVolumeChange']) {
    expect(before).not.toHaveProperty(absent)
  }
  expect(screen.container.querySelector('output')?.textContent).toBe('0')
  engine.read.mockImplementationOnce(async () => new Uint8Array([1, 2, 3]))
  await before.thumbnailRead!(32, 3)
  expect(engine.read).toHaveBeenLastCalledWith(9, 0, 32, 3, false, 'viewer', expect.any(AbortSignal), true)
  engine.read.mockImplementationOnce((...args: unknown[]) => new Promise((_, reject) => {
    const signal = args[6] as AbortSignal
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const pending = before.read!(16, 8).catch((error: DOMException) => error.name)
  await expect.poll(() => engine.read.mock.calls.length).toBe(2)
  expect(engine.read).toHaveBeenLastCalledWith(9, 0, 16, 8, true, 'viewer', expect.any(AbortSignal), true)
  engine.ask({ ripple: 'open', magnet, fileIndex: 1 })
  await expect.poll(() => latest().video).toBe(2)
  engine.state([snapshot])
  expect(await pending).toBe('AbortError')
  await expect(before.read!(0, 4)).rejects.toMatchObject({ name: 'AbortError' })
  await expect.poll(() => latest().size).toBe(16)
  expect(latest().downloadedRanges).toEqual([{ startByteOffset: 0, endByteOffset: 16 }])
  await expect.poll(() => screen.container.querySelector('output')?.textContent).toBe('1')
  expect(engine.picked).not.toHaveBeenCalled()
  await screen.unmount()
  expect(engine.unwatch).toHaveBeenCalledTimes(2)
})

it('offers no read callback while the folder is unavailable', async () => {
  engine.reachable = false
  const screen = await open()
  engine.state([snapshot])
  await expect.element(screen.getByText('old.mkv')).toBeVisible()
  expect(latest().read).toBeUndefined()
  expect(latest().thumbnailRead).toBeUndefined()
  expect(latest().size).toBeUndefined()
  engine.reachable = true
  engine.state([{ ...snapshot }])
  await expect.poll(() => latest().size).toBe(48)
  expect(latest().video).toBe(1)
})
