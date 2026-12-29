import type { Access, DriveFiles, FileToSave, SaveOptions, SaveResult } from '@banou/drive'
import type { TorrentClient, TorrentSnapshot } from '../../src/torrent/client'
import type { Torrent } from '../../src/torrent/types'

import { del, get } from 'idb-keyval'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createDriveBackup } from '../../src/torrent/drive-backup'
import { savedTarget } from '../../src/torrent/drive-files'
import { DRIVE_PACKAGE, SYNC_ACCOUNT_ID_KEY } from '../../src/torrent/constants'
import { pageWorkHere } from '../../src/utils/page-work'

const fkn = vi.hoisted(() => ({
  install: vi.fn(), connect: vi.fn(), show: vi.fn(), list: vi.fn(), hide: vi.fn(),
  account: { info: vi.fn(), onChange: vi.fn() },
}))
vi.mock('@fkn/lib/packages', () => fkn)
vi.mock('@fkn/lib', () => ({ account: fkn.account }))

const hash = 'a'.repeat(40)
const other = 'b'.repeat(40)
const first = { hash, files: [{ name: 'Film.mkv', index: 2, offset: 0, size: 5 }] }
const second = { hash: other, files: [{ name: 'Photo.jpg', index: 0, offset: 0, size: 6 }] }
const row = {
  id: '22', infoHash: hash, files: first.files, state: 'seeding', ephemeral: false,
  bitfield: { pieceLength: 8, numPieces: 1, length: 5, pieces: Uint8Array.of(128) },
} as Torrent
const read = vi.fn(async (_handle: number, _index: number, _start: number, size: number) => new Uint8Array(size))
const owns = vi.fn(() => true)
const client = {
  read, owns,
  onEngineReset: () => () => {},
  onState: (tell: (state: TorrentSnapshot[]) => void) => {
    tell([hash, other].map((h, i) => ({ handle: 22 + i, magnet: 'magnet:?xt=urn:btih:' + h, files: {} })) as TorrentSnapshot[])
    return () => {}
  },
} as unknown as TorrentClient

const access = vi.fn<DriveFiles['access']>()
const ask = vi.fn<DriveFiles['ask']>()
const save = vi.fn<DriveFiles['save']>()
const saved = vi.fn<DriveFiles['saved']>()
const link = vi.fn<DriveFiles['link']>()
const granted: Access = { state: 'allowed', room: 1000 }
const hashRecord = () => backup.current().book?.copies[hash]?.[2]
let backup: ReturnType<typeof createDriveBackup>
let off: () => void
let change: (event: { switched: boolean }) => void
let count = 0

const start = () => {
  backup = createDriveBackup()
  off = backup.subscribe(() => { count++ })
}

beforeEach(async () => {
  vi.resetAllMocks()
  await del('ripple:drive')
  localStorage.removeItem(SYNC_ACCOUNT_ID_KEY)
  fkn.account.info.mockResolvedValue({ id: 'first', name: 'same name' })
  fkn.account.onChange.mockImplementation(async (cb) => { change = cb; return () => {} })
  fkn.list.mockResolvedValue([{ uri: DRIVE_PACKAGE }])
  fkn.install.mockResolvedValue({ uri: DRIVE_PACKAGE })
  fkn.connect.mockResolvedValue({ remote: { access, ask, save, saved, link } })
  fkn.show.mockResolvedValue({ hide: fkn.hide })
  access.mockResolvedValue(granted)
  ask.mockResolvedValue(granted)
  saved.mockResolvedValue({ Film: 'there' })
  link.mockImplementation(async (id) => 'https://drive.fkn.app/files?item=' + id)
  save.mockImplementation(async (file) => {
    await file.read(0, file.size)
    return { id: file.path.split('.')[0] || '', folder: null }
  })
  count = 0
  start()
  await expect.poll(() => count).toBeGreaterThan(0)
})

afterEach(async () => {
  off()
  await del('ripple:drive')
  localStorage.removeItem(SYNC_ACCOUNT_ID_KEY)
})

it('starts off without installing Drive and keeps every byte here before permission', async () => {
  backup.automatic(client, [row])
  expect(fkn.install).not.toHaveBeenCalled()
  access.mockResolvedValue({ state: 'ask' })
  let shown = false
  ask.mockImplementation(async () => {
    shown = backup.current().jobs[hash]?.fraction !== undefined
    const element: HTMLElement = fkn.show.mock.calls[0]?.[1].element
    expect(element.isConnected).toBe(true)
    expect(element.getBoundingClientRect().width).toBe(window.innerWidth)
    expect(read).not.toHaveBeenCalled()
    return { state: 'ask' }
  })
  await backup.save(client, [first])
  expect(fkn.connect).toHaveBeenCalledWith(DRIVE_PACKAGE, expect.objectContaining({ protocol: 'drive-files@1' }))
  expect(ask).toHaveBeenCalledOnce()
  expect(shown).toBe(false)
  expect(fkn.hide).toHaveBeenCalledOnce()
  expect(fkn.show.mock.calls[0]?.[1].element.isConnected).toBe(false)
  expect(save).not.toHaveBeenCalled()
  expect(backup.current().jobs).toEqual({})
  expect(backup.current().problem).toBeUndefined()
  expect(await get('ripple:drive')).toBeUndefined()
})

it('asks once for selected downloads and never backs up a duplicate row twice', async () => {
  access.mockResolvedValue({ state: 'locked' })
  await backup.save(client, [first, first, second])
  expect(ask).toHaveBeenCalledOnce()
  expect(save.mock.calls.map(([file]) => file.path)).toEqual(['Film.mkv', 'Photo.jpg'])
  expect(hashRecord()).toMatchObject({ id: 'Film', href: 'https://drive.fkn.app/files?item=Film' })
  expect(backup.current().book?.automatic).toBe(false)
  expect(pageWorkHere()).toBe(false)
})

it('rejects the entire selection before a read if only the first file fits and stops automatic saves', async () => {
  await backup.toggle()
  expect(backup.current().book?.automatic).toBe(true)
  access.mockResolvedValue({ state: 'allowed', room: 66 })
  await backup.save(client, [first, second])
  expect(save).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(backup.current().problem).toBe('full')
  expect(backup.current().book?.automatic).toBe(false)
})

it('keeps a successful save when the account fills during the next one', async () => {
  await backup.toggle()
  save.mockResolvedValueOnce({ id: 'Film', folder: null }).mockResolvedValueOnce({ refused: 'full' })
  await backup.save(client, [first, second])
  expect(backup.current().book?.automatic).toBe(false)
  expect(hashRecord()).toMatchObject({ id: 'Film' })
  expect(backup.current().book?.copies[other]).toBeUndefined()
})

it('lets only the engine tab save automatically, and never asks from the background', async () => {
  await backup.toggle()
  owns.mockReturnValueOnce(false)
  backup.automatic(client, [row])
  expect(backup.current().jobs).toEqual({})
  access.mockResolvedValue({ state: 'ask' })
  backup.automatic(client, [row])
  await expect.poll(() => backup.current().problem).toBe('not-allowed')
  expect(backup.current().book?.automatic).toBe(false)
  expect(ask).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

it('leaves a file in the trash across reloads, but lets a person save it again', async () => {
  await backup.toggle()
  await backup.save(client, [first])
  off()
  saved.mockResolvedValue({ Film: 'trash' })
  start()
  await expect.poll(hashRecord).toBeNull()
  backup.automatic(client, [row])
  expect(backup.current().jobs).toEqual({})
  await backup.save(client, [first])
  expect(hashRecord()).toMatchObject({ id: 'Film' })
  expect(save).toHaveBeenCalledTimes(2)
})

it.each(['trash', 'gone'] as const)('opens the moved files when the original Drive folder is %s', async (state) => {
  const pack = { hash, files: [...first.files, ...second.files] }
  const target = () => savedTarget(pack, backup.current().book?.copies[hash])
  save.mockResolvedValueOnce({ id: 'Film', folder: 'Trip' }).mockResolvedValueOnce({ id: 'Photo', folder: 'Trip' })
  link.mockImplementation(async (id) => 'https://drive.fkn.app/files' + (id === 'Trip' ? '/Trip' : '?item=' + id))
  await backup.toggle()
  await backup.save(client, [pack])
  expect(target()).toBe('https://drive.fkn.app/files/Trip')
  off()
  saved.mockImplementation(async (ids) => Object.fromEntries(ids.map((id) => [id, id === 'Trip' ? state : 'there'])))
  start()
  await expect.poll(target).toBe('https://drive.fkn.app/files?item=Film')
  expect(saved.mock.calls[0]?.[0].sort()).toEqual(['Film', 'Photo', 'Trip'])
  await backup.save(client, [pack])
  expect(save).toHaveBeenCalledTimes(2)
})

it('retains the previous answer when Drive cannot tell where the file is', async () => {
  await backup.save(client, [first])
  off()
  saved.mockResolvedValue(null)
  start()
  await expect.poll(() => saved.mock.calls.length).toBe(1)
  expect(hashRecord()).toMatchObject({ id: 'Film' })
})

const stall = async (file: FileToSave, options?: SaveOptions) => {
  options?.onProgress?.(file.size / 2)
  return new Promise<SaveResult>((resolve) => options?.signal?.addEventListener('abort', () => resolve({ refused: 'stopped' })))
}

it('reports progress, cancels and does not start the stopped file again at the next tick', async () => {
  await backup.toggle()
  save.mockImplementation(stall)
  backup.automatic(client, [row])
  await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
  expect(pageWorkHere()).toBe(true)
  backup.stop(hash)
  await expect.poll(() => backup.current().jobs).toEqual({})
  expect(hashRecord()).toBeNull()
  backup.automatic(client, [row])
  expect(backup.current().jobs).toEqual({})
  expect(pageWorkHere()).toBe(false)
})

it('stops before the next file on an account switch even if both names are the same', async () => {
  save.mockImplementation(stall)
  const pending = backup.save(client, [first, second])
  await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
  fkn.account.info.mockResolvedValue({ id: 'second', name: 'same name' })
  change({ switched: true })
  await pending
  expect(save).toHaveBeenCalledOnce()
  expect(backup.current().book).toBeUndefined()
  expect(pageWorkHere()).toBe(false)
})

it('does not send files from a previous account while the library is changing', async () => {
  localStorage.setItem(SYNC_ACCOUNT_ID_KEY, 'other')
  await backup.save(client, [first])
  expect(save).not.toHaveBeenCalled()
  expect(backup.current().problem).toBe('unavailable')
})

it('updates a pinned package if it can no longer open the library', async () => {
  await backup.save(client, [first])
  fkn.install.mockClear()
  access.mockResolvedValueOnce({ state: 'unavailable' })
  await backup.save(client, [second])
  expect(fkn.install.mock.calls.map(([, options]) => options.latest)).toEqual([false, true])
  expect(save).toHaveBeenCalledTimes(2)
})

it('pauses an automatic upload on mobile data and retries that file once back on Wi-Fi', async () => {
  const network = Object.assign(new EventTarget(), { type: 'wifi' })
  Object.defineProperty(navigator, 'connection', { configurable: true, value: network })
  const move = (to: string) => {
    network.type = to
    network.dispatchEvent(new Event('change'))
  }
  try {
    await backup.toggle()
    save.mockImplementationOnce(stall)
    backup.automatic(client, [row])
    await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
    move('cellular')
    await expect.poll(() => backup.current().jobs).toEqual({})
    expect(hashRecord()).toBeUndefined()
    backup.automatic(client, [row])
    expect(backup.current().jobs).toEqual({})
    move('wifi')
    backup.automatic(client, [row])
    await expect.poll(hashRecord).toMatchObject({ id: 'Film' })
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    backup.stop(hash)
    Reflect.deleteProperty(navigator, 'connection')
  }
})

it('shows an existing upload in a newly opened tab and accepts Stop from it', async () => {
  save.mockImplementation(stall)
  const pending = backup.save(client, [first])
  await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
  const otherTab = createDriveBackup()
  const leave = otherTab.subscribe(() => {})
  try {
    await expect.poll(() => otherTab.current().jobs[hash]?.fraction).toBe(0.5)
    otherTab.stop(hash)
    await expect.poll(() => otherTab.current().jobs).toEqual({})
    expect(backup.current().jobs).toEqual({})
  } finally {
    backup.stop(hash)
    await pending
    leave()
  }
})

it('finishes the first row while the next one in a selection is still sending', async () => {
  save.mockResolvedValueOnce({ id: 'Film', folder: null }).mockImplementationOnce(stall)
  const pending = backup.save(client, [first, second])
  try {
    await expect.poll(() => backup.current().jobs[other]?.fraction).toBe(0.5)
    expect(hashRecord()?.id).toBe('Film')
    expect(backup.current().jobs[hash]).toBeUndefined()
  } finally {
    backup.stop(other)
    await pending
  }
})

it('retries a missing link without sending a saved file again', async () => {
  link.mockRejectedValueOnce(new Error('offline'))
  await backup.save(client, [first])
  expect(hashRecord()?.id).toBe('Film')
  await backup.save(client, [first])
  expect(hashRecord()?.href).toBe('https://drive.fkn.app/files?item=Film')
  expect(save).toHaveBeenCalledOnce()
})

it('does not reopen an installation the person removed when refreshing saved marks', async () => {
  await backup.toggle()
  off()
  fkn.list.mockResolvedValue([])
  fkn.install.mockClear()
  start()
  await expect.poll(() => backup.current().problem).toBe('not-allowed')
  expect(backup.current().book?.automatic).toBe(false)
  expect(fkn.install).not.toHaveBeenCalled()
})

it('keeps the switch off on a full Drive, including an account with only empty files', async () => {
  access.mockResolvedValue({ state: 'allowed', room: 0 })
  await backup.toggle()
  expect(backup.current().book?.automatic).not.toBe(true)
  expect(backup.current().problem).toBe('full')
})

it('drops the links on a local sign-out and restores them only for the same account', async () => {
  await backup.save(client, [first])
  expect(hashRecord()?.id).toBe('Film')
  fkn.account.info.mockResolvedValue(null)
  change({ switched: false })
  await expect.poll(() => backup.current().book).toBeUndefined()
  fkn.account.info.mockResolvedValue({ id: 'another', name: 'same name' })
  const reads = fkn.account.info.mock.calls.length
  change({ switched: true })
  await expect.poll(() => fkn.account.info.mock.calls.length).toBeGreaterThan(reads)
  expect(backup.current().book).toBeUndefined()
  fkn.account.info.mockResolvedValue({ id: 'first', name: 'same name' })
  change({ switched: false })
  await expect.poll(hashRecord).toMatchObject({ id: 'Film' })
})

it('cancels an ongoing save on sign-out from Ripple alone', async () => {
  save.mockImplementationOnce(stall)
  const pending = backup.save(client, [first])
  try {
    await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
    fkn.account.info.mockResolvedValue(null)
    change({ switched: false })
    await expect.poll(() => backup.current().jobs).toEqual({})
    expect(hashRecord()).toBeUndefined()
  } finally {
    backup.stop(hash)
    await pending
  }
})

it('leaves a save running through a token refresh for the same account', async () => {
  save.mockImplementationOnce(stall)
  const pending = backup.save(client, [first])
  try {
    await expect.poll(() => backup.current().jobs[hash]?.fraction).toBe(0.5)
    const before = fkn.account.info.mock.calls.length
    change({ switched: false })
    await expect.poll(() => fkn.account.info.mock.calls.length).toBeGreaterThan(before)
    expect(backup.current().jobs[hash]?.fraction).toBe(0.5)
    expect(save.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false)
  } finally {
    backup.stop(hash)
    await pending
  }
})

it('lets Drive complete the sign-in it started before any file was offered', async () => {
  fkn.account.info.mockResolvedValue(null)
  access.mockResolvedValue({ state: 'signed-out' })
  ask.mockImplementationOnce(async () => {
    fkn.account.info.mockResolvedValue({ id: 'first', name: 'signed in' })
    change({ switched: true })
    expect(read).not.toHaveBeenCalled()
    return granted
  })
  await backup.save(client, [first])
  expect(hashRecord()?.id).toBe('Film')
  expect(save).toHaveBeenCalledOnce()
})

it('keeps the package connected until Drive has acted on Stop', async () => {
  const stopping = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<SaveResult>()
  save.mockImplementationOnce(async (_file, options) => {
    options?.signal?.addEventListener('abort', () => stopping.resolve(), { once: true })
    return answer.promise
  })
  const work = backup.save(client, [first])
  await expect.poll(() => save.mock.calls.length).toBe(1)
  const connection = fkn.connect.mock.calls[0]?.[1].signal as AbortSignal
  backup.stop(hash)
  await stopping.promise
  const closedEarly = connection.aborted
  const hadProgress = !!backup.current().jobs[hash]
  answer.resolve({ refused: 'stopped' })
  await work
  expect(closedEarly).toBe(false)
  expect(hadProgress).toBe(true)
  expect(connection.aborted).toBe(true)
  expect(hashRecord()).toBeUndefined()
})

it('closes a connection used only to check the saved files', async () => {
  await backup.save(client, [first])
  off()
  start()
  await expect.poll(() => saved.mock.calls.length).toBe(1)
  const connection = fkn.connect.mock.calls.at(-1)?.[1].signal as AbortSignal
  await expect.poll(() => connection.aborted).toBe(true)
})

it('leaves a cancelled row out of the space check while the permission question is open', async () => {
  const decision = Promise.withResolvers<Access>()
  access.mockResolvedValue({ state: 'ask' })
  ask.mockReturnValue(decision.promise)
  const work = backup.save(client, [first, second])
  await expect.poll(() => ask.mock.calls.length).toBe(1)
  backup.stop(other)
  decision.resolve({ state: 'allowed', room: 33 })
  await work
  expect(save.mock.calls.map(([file]) => file.path)).toEqual(['Film.mkv'])
  expect(backup.current().problem).toBeUndefined()
})
