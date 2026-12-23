import type { CreateOptions } from '../../src/torrent/create-source'
import type { TorrentClient } from '../../src/torrent/client'
import type { UseCreateTorrent } from '../../src/torrent/use-create-torrent'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import { CreateTorrentDialog } from '../../src/components/create-torrent-dialog'
import { IntlRoot } from '../../src/i18n'
import { DEFAULT_TRACKERS, useCreateTorrent } from '../../src/torrent/use-create-torrent'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { showEnglish, showIn } from '../i18n/show-in'

import de from '../../src/locales/de.json'

type Add = { options: unknown, lengthAtCall: number }

/** every page work call and whether it has ended, kept here rather than in the lock, which other test files share */
const work = vi.hoisted(() => ({ calls: [] as { done: boolean }[] }))
vi.mock('../../src/utils/page-work', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/page-work')>()
  const pageWork = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const call = { done: false }
    work.calls.push(call)
    try { return await fn() } finally { call.done = true }
  }
  const holdWhileStored = () => { void pageWork(() => new Promise<void>((resolve) => setTimeout(resolve, actual.ENGINE_STORE_MS))) }
  return { ...actual, pageWork, holdWhileStored }
})
/** page work still running among the calls made since `from` */
const running = (from: number) => work.calls.slice(from).filter((call) => !call.done).length

const fakeClient = () => {
  const adds: Add[] = []
  const sources: unknown[] = []
  const reserved: { infoHash: string, on: boolean }[] = []
  const locations: unknown[] = []
  const client = {
    addTorrentFile: (bytes: Uint8Array, options?: unknown) => {
      adds.push({ options, lengthAtCall: bytes.byteLength })
      structuredClone(bytes.buffer, { transfer: [bytes.buffer] })
    },
    /*
     * CLONED FOR REAL, because the worker is reached by `postMessage` and that is what it does.
     *
     * A fake that merely kept the object could not see the failure this guards: the handles for a
     * pick that cannot be re-opened are wrappers around a `File`, and a wrapper carries its methods
     * as own properties so `structuredClone` refuses it. The post then throws, the torrent is
     * already published, and what the person sees is one that never reaches a single per cent with
     * nothing reporting a fault. Measured against the real engine before this line existed.
     */
    createSource: (torrent: unknown) => { sources.push(structuredClone(torrent)) },
    reserveStorage: (infoHash: string, on: boolean) => { reserved.push({ infoHash, on }) },
    setLocation: (infoHash: string, to: unknown) => { locations.push({ infoHash, to }) },
  } as unknown as TorrentClient
  return { client, adds, sources, reserved, locations }
}

// `Uint8Array<ArrayBuffer>` rather than a bare `Uint8Array`: since TS 5.7 the default parameter is
// `ArrayBufferLike`, which includes SharedArrayBuffer and is therefore not a `BlobPart`
const pick = (path: string, bytes: Uint8Array<ArrayBuffer>, over: Partial<{ stream: () => ReadableStream }> = {}) => {
  const blob = new Blob([bytes])
  return {
    name: path.split('/').pop()!,
    webkitRelativePath: path,
    size: blob.size,
    lastModified: 1_700_000_000_000,
    slice: (start?: number, end?: number) => blob.slice(start, end),
    stream: () => blob.stream(),
    ...over,
  } as unknown as File
}

/**
 * The publish path for a pick that cannot be re-opened, driven in a REAL browser against a fake
 * engine, because five separate faults in it are invisible to every other kind of test.
 *
 * A Playwright spec proves the torrent seeds and survives a reload, which is the outcome. It cannot
 * see any of these, because each is about what the page does on the way there:
 *
 *  - the bytes handed to `addTorrentFile` are TRANSFERRED, so passing `out.bytes` rather than a copy
 *    detaches the page's own view to zero length, silently, with nothing throwing. `fakeClient` here
 *    performs the transfer for real, with `structuredClone(buffer, { transfer: [buffer] })`, so the
 *    detaching is not simulated.
 *  - `saveTo` has to travel WITH the add. A `setLocation` sent after it runs FIRST, because
 *    add-torrent-file is unqueued and polls up to ten seconds for the infohash, and then finds no
 *    entry to patch. `locations` being empty is the assertion for that.
 *  - the save directory has to be RESERVED against the orphan sweep before the first byte, and
 *    released again on the failure path only.
 *  - a name the engine would rename has to decline the copy and fall back to sharing from the pick.
 *  - cancelling mid-copy has to land back at `idle`, not on a red error, which needs `AbortError` to
 *    be one of the cancellation shapes `fail()` knows.
 *
 * Every one of the five was proven by reverting its fix and watching exactly these tests go red.
 *
 * A real browser rather than the node project because the copy writes to OPFS through
 * `createWritable`, and because `File.stream()` and a transferable ArrayBuffer are the two things the
 * hazards are actually made of.
 */

const options = (name: string): CreateOptions =>
  ({ name, trackers: [...DEFAULT_TRACKERS], private: false, format: 'v1' })

const SETTLED = ['done', 'error', 'idle']

/**
 * Wait for the flow to stop moving, then insist it stopped on `done`.
 *
 * Polling straight for `done` would sit there for the whole timeout on any failure and report a
 * matcher that ran out of time, saying nothing about what went wrong. Waiting for any resting state
 * and then reading `error` puts the reason in the failure message.
 */
const settle = async (api: () => UseCreateTorrent) => {
  await expect.poll(() => SETTLED.includes(api().state.stage), { timeout: 10_000 }).toBe(true)
  expect(api().state.error).toBeNull()
  expect(api().state.stage).toBe('done')
}

/**
 * A directory handle shaped like the one `@banou/ponyfill` hands back where an engine has no picker.
 *
 * Its methods are OWN properties, which is not a style choice: that is what makes `structuredClone`
 * refuse it, and refusing is how ripple learns this pick cannot be re-opened and its bytes have to be
 * copied. A prototype here would clone silently and every test below would take the other branch.
 *
 * Built by hand rather than driven out of the real ponyfill because these cases need `File` objects
 * with a stalled `stream()`, which no real picker can produce. That the ponyfill's actual wrapper is
 * walkable is pinned separately, in tests/torrent/walk-ponyfill-pick.test.ts.
 */
const wrappedDirectory = (name: string, files: File[], walkable = Promise.resolve()): FileSystemDirectoryHandle => {
  const entries = files.map((file) => [file.name, {
    kind: 'file',
    name: file.name,
    getFile: async () => file,
    isSameEntry: async () => false,
  }] as [string, unknown])
  return {
    kind: 'directory',
    name,
    entries: async function * () { await walkable; for (const entry of entries) yield entry },
    values: async function * () { await walkable; for (const [, handle] of entries) yield handle },
    isSameEntry: async () => false,
  } as unknown as FileSystemDirectoryHandle
}

/**
 * And the control: a handle shaped like a NATIVE one, which is the only difference that matters.
 *
 * Its methods live on a prototype, so `structuredClone` copies it happily, exactly as a real
 * `FileSystemDirectoryHandle` does. That is the whole of what ripple asks a pick, so a stand-in that
 * answers the same way exercises the same branch.
 */
class NativeLikeDirectory {
  kind = 'directory' as const
  constructor (public name: string, private files: File[]) {}
  async * entries () { for (const file of this.files) yield [file.name, new NativeLikeFile(file)] }
  async * values () { for (const file of this.files) yield new NativeLikeFile(file) }
  async isSameEntry () { return false }
}

class NativeLikeFile {
  kind = 'file' as const
  constructor (private file: File) {}
  get name () { return this.file.name }
  async getFile () { return this.file }
  async isSameEntry () { return false }
}

/** Pick that folder, through the same call the dialog's button makes. */
const pickWrapped = async (api: () => UseCreateTorrent, name: string, files: File[]) => {
  ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker =
    async () => wrappedDirectory(name, files)
  await api().pickFolder()
}

const pickNative = async (api: () => UseCreateTorrent, name: string, files: File[]) => {
  ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker =
    async () => new NativeLikeDirectory(name, files)
  await api().pickFolder()
}

const mount = async (client: TorrentClient, onDraw: (drawn: UseCreateTorrent) => void = () => {}) => {
  const held = { current: null as UseCreateTorrent | null }
  const Harness = () => {
    held.current = useCreateTorrent(client)
    onDraw(held.current)
    return <div/>
  }
  render(<Harness/>)
  await expect.poll(() => held.current).not.toBeNull()
  return () => held.current!
}

describe('publishing a pick that cannot be re-opened', () => {
  it('keeps its own bytes readable after the add, and tells the add where they went', async () => {
    const { client, adds, sources, reserved, locations } = fakeClient()
    const api = await mount(client)

    await pickWrapped(api, 'Slice Pack', [
      pick('a.mkv', new Uint8Array(40_001).fill(0x11)),
      pick('b.mkv', new Uint8Array(40_002).fill(0x22)),
    ])
    await expect.poll(() => api().state.stage).toBe('ready')
    await expect.poll(() => api().state.room?.kind).toBe('fits')

    await api().publish(options('Slice Pack'))
    await settle(api)

    const built = api().state.built!
    expect(adds.length).toBe(1)
    expect(adds[0]!.options).toEqual({ savePath: `/dl/${built.infoHash}`, saveTo: 'browser', created: true })
    expect(locations).toEqual([])
    expect(sources).toEqual([])
    expect(reserved).toEqual([{ infoHash: built.infoHash, on: true }])

    expect(built.bytes.byteLength).toBe(adds[0]!.lengthAtCall)
    const readBack = await readTorrentFile(built.bytes)
    expect(readBack?.magnet).toContain(built.infoHash)
    expect(readBack?.files?.map((file) => file.name)).toEqual(['Slice Pack/a.mkv', 'Slice Pack/b.mkv'])
  })

  it('declines the copy for a name the engine would rename, and shares from the pick instead', async () => {
    const { client, adds, sources, reserved } = fakeClient()
    const api = await mount(client)
    const long = 'x'.repeat(237) + '.mkv'

    /*
     * A REAL `File`, because this is the one case that reaches `createSource`.
     *
     * The copy is declined here, so the bytes cross to the worker as the files themselves, and the
     * fake above is not one: its `slice` and `stream` are own properties, which is exactly what
     * makes something refuse to clone. Using it would fail the post for a reason that has nothing to
     * do with the handles under test.
     */
    const real = new File([new Uint8Array(30_001).fill(0x11)], long, { lastModified: 1_700_000_000_000 })
    await pickWrapped(api, 'Long Pack', [real])
    await expect.poll(() => api().state.stage).toBe('ready')
    await expect.poll(() => api().state.room?.kind).toBe('unsafe')

    await api().publish(options('Long Pack'))
    await settle(api)

    expect(api().state.room).toEqual({ kind: 'unsafe', element: long })
    expect(adds).toEqual([])
    expect(reserved).toEqual([])
    expect(sources.length).toBe(1)
    /*
     * AND IT SAYS SO, which is what keeps this entry visible after a reload.
     *
     * No copy was made and no handle could be stored, so nothing can re-open this source. The worker
     * writes `started: false` for that, which gives it a ghost row somebody can remove. Without the
     * flag the entry renders in no list at all: not live, not starting, not a ghost, not waiting.
     */
    expect(sources[0]).toMatchObject({ reopenable: false })
    /*
     * AND WHAT IS IN `handles`, which is the half `reopenable` does not prove.
     *
     * The worker reads this torrent's bytes through these, by file index. A wrapped handle cannot
     * cross the post at all, so the page resolves each one to the `File` behind it; posting the
     * wrappers instead throws inside `postMessage` and the torrent never reaches a single per cent.
     * Without this assertion `out.handles.map(() => null)` would satisfy every other line here.
     */
    const posted = sources[0] as { handles: unknown[] }
    expect(posted.handles).toHaveLength(1)
    expect(posted.handles[0], 'the worker was handed no bytes to read').toBeInstanceOf(File)
    expect((posted.handles[0] as File).size).toBe(30_001)
  })

  /**
   * The control, and the branch that did not exist before: a pick that CAN be re-opened.
   *
   * Nothing is measured, nothing is copied, the handle is stored, and the entry is an ordinary
   * running source. A `reopenable` that were hard-coded either way would fail here or above.
   */
  it('stores the handle for a pick that can be re-opened, and copies nothing', async () => {
    const { client, adds, sources, reserved } = fakeClient()
    const api = await mount(client)

    /*
     * A REAL `File`, not the fake above, and the difference is the whole point.
     *
     * `pick()` builds an object whose `slice` and `stream` are own properties, which is exactly what
     * makes a wrapped handle refuse to clone. A control for the cloneable branch therefore cannot
     * use one: the handle would be uncloneable for a reason that has nothing to do with the handle.
     */
    const real = new File([new Uint8Array(20_001).fill(0x33)], 'a.mkv', { lastModified: 1_700_000_000_000 })
    await pickNative(api, 'Kept Pack', [real])
    await expect.poll(() => api().state.stage).toBe('ready')
    expect(api().state.reopenable, 'a handle that clones is one the browser can keep').toBe(true)
    // the room question is never asked, because nothing is going to be copied
    expect(api().state.room).toBeNull()

    await api().publish(options('Kept Pack'))
    await settle(api)

    expect(adds).toEqual([])
    expect(reserved).toEqual([])
    expect(sources.length).toBe(1)
    expect(sources[0]).toMatchObject({ reopenable: true })
    /*
     * And the control for the conversion above: a handle that clones goes over UNTOUCHED.
     *
     * Turning every pick into a `File` would work and would quietly throw away what a native handle
     * is for, which is a fresh read per chunk rather than one snapshot taken at pick time.
     */
    const posted = sources[0] as { handles: unknown[] }
    expect(posted.handles[0], 'a native handle was flattened into a snapshot').not.toBeInstanceOf(File)
  })

  it('counts the bytes of a file as they are copied, and goes back to where it started when cancelled in the middle of one', async () => {
    const { client, adds, reserved } = fakeClient()
    const api = await mount(client)

    const stalled = new Uint8Array(50_002).fill(0x22)

    await pickWrapped(api, 'Cancel Pack', [
      pick('a.mkv', new Uint8Array(50_001).fill(0x11)),
      pick('b.mkv', stalled, {
        // a part of the file, later than the tenth of a second the dialog waits between two counts, and never the rest
        stream: () => new ReadableStream({
          async start (controller) {
            await new Promise((resolve) => setTimeout(resolve, 200))
            controller.enqueue(stalled.slice(0, 20_000))
          },
        }),
      }),
      pick('c.mkv', new Uint8Array(50_003).fill(0x33)),
    ])
    await expect.poll(() => api().state.stage).toBe('ready')
    await expect.poll(() => api().state.room?.kind).toBe('fits')

    const publishing = api().publish(options('Cancel Pack'))
    await expect.poll(() => api().state.copy?.copiedBytes, { timeout: 20_000 }).toBe(50_001 + 20_000)
    api().cancel()
    await publishing

    await expect.poll(() => api().state.stage).toBe('idle')
    expect(api().state.error).toBeNull()
    expect(adds).toEqual([])
    expect(reserved.map((call) => call.on)).toEqual([true, false])
  })
})

/** Ripple's update gate waits for page work, since a reload in the middle of a create throws it away. */
it('draws its progress ten times a second at most, however many pieces it hashes', async () => {
  const drawn = new Set<number>()
  const api = await mount(fakeClient().client, ({ state }) => { if (state.progress) drawn.add(state.progress.pieces) })
  await pickNative(api, 'Small Pieces', [pick('film.mkv', new Uint8Array(4 * 1024 * 1024).fill(0x11))])
  await expect.poll(() => api().state.stage).toBe('ready')
  const from = performance.now()
  await api().publish({ ...options('Small Pieces'), pieceLength: 16 * 1024 })
  await settle(api)
  expect(api().state.built?.plan.pieceCount).toBe(256)
  expect(drawn.size).toBeGreaterThan(0)
  expect(drawn.size).toBeLessThanOrEqual(2 + (performance.now() - from) / 100)
})

it('draws the count of a picked folder ten times a second at most, however many files it finds', async () => {
  const drawn = new Set<number>()
  const api = await mount(fakeClient().client, ({ state }) => { if (state.stage === 'reading') drawn.add(state.filesFound) })
  // a real folder answers for each file in a task of its own, which lets a draw in between
  class SlowDirectory extends NativeLikeDirectory {
    async * entries () { for await (const entry of super.entries()) { await new Promise((resolve) => setTimeout(resolve)); yield entry } }
  }
  const files = Array.from({ length: 200 }, (_, i) => pick(`${i}.txt`, new Uint8Array(1)))
  ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => new SlowDirectory('Many Files', files)
  const from = performance.now()
  await api().pickFolder()
  await expect.poll(() => api().state.stage).toBe('ready')
  expect(api().state.filesFound).toBe(200)
  expect(drawn.size).toBeLessThanOrEqual(3 + (performance.now() - from) / 100)
})

describe('a create holds updates', () => {
  it('while it reads the pick, while it publishes and while the engine stores it, and not in between', async () => {
    const { client } = fakeClient()
    const api = await mount(client)
    const from = work.calls.length

    let walked = () => {}
    const walking = new Promise<void>((resolve) => { walked = resolve })
    let copied = () => {}
    const copying = new Promise<void>((resolve) => { copied = resolve })
    const slow = new Uint8Array(40_002).fill(0x22)
    const slowWalk = wrappedDirectory('Hold Pack', [
      pick('a.mkv', new Uint8Array(40_001).fill(0x11)),
      pick('b.mkv', slow, {
        stream: () => new ReadableStream({
          async start (controller) {
            await copying
            controller.enqueue(slow)
            controller.close()
          },
        }),
      }),
    ], walking)
    ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => slowWalk

    const picking = api().pickFolder()
    await expect.poll(() => api().state.stage).toBe('reading')
    expect(running(from), 'reading the pick').toBe(1)
    walked()
    await picking
    await expect.poll(() => api().state.stage).toBe('ready')
    expect(running(from), 'a pick waiting to be confirmed').toBe(0)
    await expect.poll(() => api().state.room?.kind).toBe('fits')

    const publishing = api().publish(options('Hold Pack'))
    await expect.poll(() => api().state.stage, { timeout: 20_000 }).toBe('copying')
    expect(running(from), 'publishing').toBe(1)
    copied()
    await publishing
    await settle(api)
    expect(running(from), 'let go before the engine stored the torrent').toBe(1)
  })

  it('while the engine stores a torrent shared from a pick that can be re-opened', async () => {
    const { client } = fakeClient()
    const api = await mount(client)
    const from = work.calls.length
    // a real File, so the pick clones and takes the re-openable branch
    await pickNative(api, 'Native Hold', [new File([new Uint8Array(40_001).fill(0x11)], 'a.mkv', { lastModified: 1_700_000_000_000 })])
    await expect.poll(() => api().state.stage).toBe('ready')
    expect(api().state.reopenable).toBe(true)
    await api().publish(options('Native Hold'))
    await settle(api)
    expect(work.calls.length - from, 'the pick, the publish and the hold after it').toBe(3)
    expect(running(from)).toBe(1)
  })
})

/** A file somebody keeps saving: every read finds it modified since the last. */
class EditedFile {
  kind = 'file' as const
  private reads = 0
  constructor (public name: string) {}
  async getFile () { return new File([new Uint8Array(20_001).fill(0x44)], this.name, { lastModified: ++this.reads }) }
  async isSameEntry () { return false }
}

class EditedDirectory {
  kind = 'directory' as const
  constructor (public name: string, private files: EditedFile[]) {}
  async * entries () { for (const file of this.files) yield [file.name, file] }
  async * values () { for (const file of this.files) yield file }
  async isSameEntry () { return false }
}

/** What the disk holds now, which a file picked before it was saved again reads too. */
let onDisk: File
class SavedFile extends EditedFile { async getFile () { return onDisk } }

it.each([['shorter', 10_000], ['as long as before', 20_000]])('goes back to picking once a picked file changed, and shares it as it is now: %s', async (_, size) => {
  const save = (bytes: number, lastModified: number) => { onDisk = new File([new Uint8Array(bytes)], 'a.mkv', { lastModified }) }
  const { client, sources } = fakeClient()
  const Dialog = () => <CreateTorrentDialog create={useCreateTorrent(client)} onClose={() => {}} onShare={() => {}} onToast={() => {}}/>
  const screen = await render(<Dialog/>, { wrapper: IntlRoot })
  const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text)
  const press = async (text: string) => {
    await expect.poll(() => button(text), { message: `"${text}" is there to press` }).toBeTruthy()
    button(text)!.click()
  }
  save(20_000, 1)
  ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => new EditedDirectory('Saved', [new SavedFile('a.mkv')])
  await press('Choose a folder')
  // the pick is read, and its name is filled in just after it shows
  await expect.poll(() => document.querySelector<HTMLInputElement>('label.field input')?.value).toBe('Saved')
  save(size, 2)
  await press('Create and start sharing')
  await expect.poll(() => document.querySelector('.warn')?.textContent, { timeout: 10_000 }).toBe('a.mkv changed while it was being read. Try again.')
  await press('Try again')
  await press('Choose a folder')
  await press('Create and start sharing')
  await expect.poll(() => sources, { timeout: 10_000 }).toMatchObject([{ name: 'Saved', size }])
  await screen.unmount()
})

describe('what a pick is refused for, in the page\'s language', () => {
  afterEach(showEnglish)

  const refusals = async () => {
    const api = await mount(fakeClient().client)
    const said: (string | null)[] = []
    const refused = async () => {
      await expect.poll(() => api().state.stage).toBe('error')
      said.push(api().state.error)
      api().reset()
      await expect.poll(() => api().state.stage).toBe('idle')
    }
    await pickNative(api, 'Nothing', [])
    await refused()
    await pickNative(api, 'Zeroes', [new File([], 'a.mkv')])
    await refused()
    for (const names of [['a.mkv'], ['a.mkv', 'b.mkv', 'c.mkv']]) {
      const edited = new EditedDirectory('Edited', names.map((name) => new EditedFile(name)))
      ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => edited
      await api().pickFolder()
      await expect.poll(() => api().state.stage).toBe('ready')
      await api().publish(options('Edited'))
      await refused()
    }
    return said
  }

  it('says why in English, as it did before it was translated', async () => {
    expect(await refusals()).toEqual([
      'There are no files in there to put in a torrent', 'Every file in there is empty', 'a.mkv changed while it was being read. Try again.',
      'a.mkv changed while it was being read, along with 2 more. Try again.',
    ])
  })

  it('says why in German once the page is', async () => {
    await showIn('de', de)
    expect(await refusals()).toEqual([
      'Darin sind keine Dateien für einen Torrent', 'Alle Dateien darin sind leer', 'a.mkv wurde beim Lesen geändert. Versuche es erneut.',
      'a.mkv und 2 weitere Dateien wurden beim Lesen geändert. Versuche es erneut.',
    ])
  })

  /** A file saved again mid-pass: its read fails in the browser's own English, or comes back short. */
  const savedWhileRead = async () => {
    const api = await mount(fakeClient().client)
    const handle = await (await navigator.storage.getDirectory()).getFileHandle('saved-while-read.mkv', { create: true })
    const write = async (size: number) => {
      const writable = await handle.createWritable()
      await writable.write(new Uint8Array(size).fill(0x55))
      await writable.close()
    }
    await write(20_001)
    const snapshot = await handle.getFile()
    let reads = 0
    const said: (string | null)[] = []
    for (const getFile of [
      // a snapshot the browser refuses to read once the file under it is written again
      async () => snapshot,
      async () => new File([new Uint8Array(reads++ ? 10 : 20_001)], 'a.mkv', { lastModified: 1 }),
    ]) {
      const edited = new EditedDirectory('Saved', [Object.assign(new EditedFile('a.mkv'), { getFile })])
      ;(window as unknown as { showDirectoryPicker: unknown }).showDirectoryPicker = async () => edited
      await api().pickFolder()
      await expect.poll(() => api().state.stage).toBe('ready')
      await write(30_002)
      await api().publish(options('Saved'))
      await expect.poll(() => api().state.stage).toBe('error')
      said.push(api().state.error)
      api().reset()
      await expect.poll(() => api().state.stage).toBe('idle')
    }
    return said
  }

  it('says a file saved again while it is read changed, in the page\'s words rather than the browser\'s', async () => {
    expect(await savedWhileRead()).toEqual(Array(2).fill('a.mkv changed while it was being read. Try again.'))
    await showIn('de', de)
    expect(await savedWhileRead()).toEqual(Array(2).fill('a.mkv wurde beim Lesen geändert. Versuche es erneut.'))
  })
})
