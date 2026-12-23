import { useCallback, useEffect, useRef, useState } from 'react'
import { get, set } from 'idb-keyval'

import { showDirectoryPicker, showOpenFilePicker } from '@banou/ponyfill'

import type { Said } from '../i18n'
import type { Built, CreateOptions } from './create-source'
import type { HashProgress } from './hash-pieces'
import type { Persisted } from './library'

import { waitsForItsSource } from './use-torrents'
import type { PickedFile } from './walk-source'
import type { Torrent } from './types'
import type { TorrentClient } from './client'
import type { TorrentFormat, TorrentPlan } from './make-torrent'

import type { CopyProgress, CopyRoom } from './copy-source'

import { intl } from '../i18n'
import { DEFAULT_TRACKERS, buildTorrent, optionsError } from './create-source'
import { HashCancelled, hashPieces } from './hash-pieces'
import { copyPickIntoBrowserStorage, measureRoomForCopy } from './copy-source'
import { plan } from './make-torrent'
import { changedSince, fileFrom, pickedFile, readPicked, walkDirectory } from './walk-source'
import { holdWhileStored, pageWork } from '../utils/page-work'

// Hashing runs in the page, not in a worker: `crypto.subtle.digest` is off the main thread in Chrome already, and the
// handles, the user gesture and the dialog are all here.

export type CreateStage =
  'idle' | 'reading' | 'ready' | 'hashing' | 'checking' | 'copying' | 'adding' | 'done' | 'error'

export type CreateState = {
  stage: CreateStage
  plan: TorrentPlan | null
  skipped: Said[]
  truncated: boolean
  progress: HashProgress | null
  error: string | null
  built: Built | null
  filesFound: number
  /** Whether this pick can hand the same files back after a reload, null before a pick. See {@link canBeReopened}. */
  reopenable: boolean | null
  /** Only set for a pick that cannot be re-opened, the only kind whose bytes are copied. */
  room: CopyRoom | null
  copy: CopyProgress | null
}

const IDLE: CreateState = {
  stage: 'idle',
  plan: null,
  skipped: [],
  truncated: false,
  progress: null,
  error: null,
  built: null,
  filesFound: 0,
  reopenable: null,
  room: null,
  copy: null,
}

const sourceKey = (infoHash: string) => 'ripple:source:' + infoHash

type PermissionCapable = FileSystemHandle & {
  queryPermission?: (descriptor: { mode: 'read' }) => Promise<PermissionState>
  requestPermission?: (descriptor: { mode: 'read' }) => Promise<PermissionState>
}

/**
 * Requested and queried in the same mode: a query in another one answers `prompt` after a granted request. `read`, so the
 * browser itself refuses a write to a source.
 */
const READ: { mode: 'read' } = { mode: 'read' }

const queryRead = async (handle: FileSystemHandle): Promise<PermissionState> =>
  await (handle as PermissionCapable).queryPermission?.call(handle, READ) ?? 'granted'

const requestRead = async (handle: FileSystemHandle): Promise<boolean> =>
  await (handle as PermissionCapable).requestPermission?.call(handle, READ) === 'granted'

export const createSupported = () => typeof window !== 'undefined'

/**
 * Whether this pick can hand the same files back after a reload, asked by cloning it as IndexedDB will. A native handle
 * clones; the ponyfill's wrapper around an `<input>` file throws `DataCloneError` (measured on Chromium, Firefox and
 * WebKit, 2026-09-03).
 */
const canBeReopened = (root: FileSystemDirectoryHandle | FileSystemFileHandle): boolean => {
  try {
    structuredClone(root)
    return true
  } catch {
    return false
  }
}

const changedWhileRead = (path: string) =>
  intl.formatMessage({ id: '{path} changed while it was being read. Try again.', defaultMessage: '{path} changed while it was being read. Try again.' }, { path })

/** The same pick fails at every try, so the window goes back to picking. */
class PickChanged extends Error {}

/** Each report has the library page drawn, which takes longer than what it reports. */
const tenTimesASecond = <T,>(say: (value: T) => void) => {
  let saidAt = 0
  return (value: T) => {
    if (performance.now() - saidAt < 100) return
    saidAt = performance.now()
    say(value)
  }
}

const readPick = async (
  root: FileSystemDirectoryHandle | FileSystemFileHandle,
  { signal, onFound }: { signal?: AbortSignal, onFound?: (n: number) => void },
) => {
  if (root.kind === 'file') {
    const only = await pickedFile(root)
    return { files: [only], skipped: [], truncated: false, single: true }
  }
  const walked = await walkDirectory(root, { signal, onFound })
  return { ...walked, single: false }
}

export type UseCreateTorrent = {
  supported: boolean
  state: CreateState
  suggestedName: string
  pickFolder: () => Promise<void>
  pickFile: () => Promise<void>
  publish: (options: CreateOptions) => Promise<void>
  replan: (options?: { pieceLength?: number, format?: TorrentFormat }) => void
  cancel: () => void
  reset: () => void
}

export const useCreateTorrent = (client: TorrentClient): UseCreateTorrent => {
  const [state, setState] = useState<CreateState>(IDLE)
  const [suggestedName, setSuggestedName] = useState('')
  const source = useRef<{
    root: FileSystemDirectoryHandle | FileSystemFileHandle
    name: string
    files: PickedFile[]
    single: boolean
    reopenable: boolean
  } | null>(null)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  const fail = (error: unknown) => {
    // AbortError is the copy's answer to the same Cancel
    const name = (error as Error)?.name
    if (error instanceof HashCancelled || name === 'WalkCancelled' || name === 'AbortError') { setState(IDLE); return }
    setState((prev) => ({ ...prev, stage: 'error', error: String((error as Error)?.message ?? error), plan: error instanceof PickChanged ? null : prev.plan }))
  }

  const accept = useCallback((
    read: { files: PickedFile[], skipped: Said[], truncated: boolean, single: boolean },
    name: string,
    root: FileSystemDirectoryHandle | FileSystemFileHandle,
  ) => {
      if (!read.files.length) throw new Error(intl.formatMessage({ id: 'There are no files in there to put in a torrent', defaultMessage: 'There are no files in there to put in a torrent' }))
      // `plan()` allows a zero total and libtorrent refuses one in every format, so it is refused before any hashing
      if (!read.files.reduce((sum, file) => sum + file.size, 0)) {
        throw new Error(intl.formatMessage({ id: 'Every file in there is empty', defaultMessage: 'Every file in there is empty' }))
      }
      const reopenable = canBeReopened(root)
      source.current = { root, name, files: read.files, single: read.single, reopenable }
      const built = plan({
        name,
        files: read.files.map(({ path, size }) => ({ path, size })),
        single: read.single,
      })
      setState({
        ...IDLE,
        stage: 'ready',
        plan: built,
        skipped: read.skipped,
        truncated: read.truncated,
        filesFound: read.files.length,
        reopenable,
      })
      // asked before anybody agrees to it: the dialog says whether the copy this pick needs will fit
      if (!reopenable) {
        // the paths as the torrent will carry them: the name is a path element too, for every file
        const paths = read.single ? [name] : read.files.map((file) => [name, ...file.path].join('/'))
        void measureRoomForCopy(built.totalBytes, paths).then((room) => {
          setState((prev) => (prev.stage === 'ready' ? { ...prev, room } : prev))
        })
      }
  }, [])

  const take = useCallback((root: FileSystemDirectoryHandle | FileSystemFileHandle) => pageWork(async () => {
    const controller = new AbortController()
    abort.current = controller
    setState({ ...IDLE, stage: 'reading' })
    setSuggestedName(root.name)
    try {
      const read = await readPick(root, {
        signal: controller.signal,
        onFound: tenTimesASecond((filesFound) => setState((prev) => (prev.stage === 'reading' ? { ...prev, filesFound } : prev))),
      })
      accept(read, root.name, root)
    } catch (error) { fail(error) }
  }), [accept])

  // from either picker, an AbortError is the person closing the dialog
  const pickFolder = useCallback(async () => {
    const root = await showDirectoryPicker({ id: 'ripple-source', mode: 'read' }).catch((error: unknown) => {
      if ((error as Error)?.name !== 'AbortError') fail(error)
      return null
    })
    if (root) await take(root)
  }, [take])

  const pickFile = useCallback(async () => {
    const picked = await showOpenFilePicker({ id: 'ripple-source', multiple: false }).catch((error: unknown) => {
      if ((error as Error)?.name !== 'AbortError') fail(error)
      return null
    })
    if (picked?.[0]) await take(picked[0])
  }, [take])

  const publish = useCallback((options: CreateOptions) => pageWork(async () => {
    const pick = source.current
    if (!pick) return
    const invalid = optionsError(options)
    if (invalid) { setState((prev) => ({ ...prev, stage: 'error', error: invalid })); return }

    const controller = new AbortController()
    abort.current = controller
    setState((prev) => ({ ...prev, stage: 'hashing', error: null, progress: null }))
    try {
      // the options `buildTorrent` plans from again: with another piece length here the hashes would not fit it
      const built = plan({
        name: options.name,
        files: pick.files.map(({ path, size }) => ({ path, size })),
        single: pick.single,
        pieceLength: options.pieceLength,
        format: options.format,
      })
      const hashed = await hashPieces(built, async (file, offset, length) => {
        const path = file.path.join('/')
        const match = pick.files.find((candidate) => candidate.path.join('/') === path)
        if (!match) throw new Error(`no handle for ${path}`)
        // a file saved again mid-pass fails its read, in the browser's own English, or reads short
        const bytes = await readPicked(match, offset, length).catch((error: unknown) => {
          if (error instanceof DOMException) return null
          throw error
        })
        if (bytes?.length !== length) throw new PickChanged(changedWhileRead(path))
        return bytes
      }, {
        signal: controller.signal,
        onProgress: tenTimesASecond((progress) => setState((prev) => ({ ...prev, progress }))),
      })

      setState((prev) => ({ ...prev, stage: 'checking' }))
      // a file edited mid-pass gives self-consistent hashes of two versions, which publish and then fail for every peer
      const changed = await changedSince(pick.files)
      if (changed.length) {
        const { path } = changed[0]!
        throw new PickChanged(changed.length > 1
          ? intl.formatMessage({
            id: '{count, plural, one {{path} changed while it was being read, along with {count} more. Try again.} other {{path} changed while it was being read, along with {count} more. Try again.}}',
            defaultMessage: '{count, plural, one {{path} changed while it was being read, along with {count} more. Try again.} other {{path} changed while it was being read, along with {count} more. Try again.}}',
          }, { path, count: changed.length - 1 })
          : changedWhileRead(path))
      }

      const out = await buildTorrent({ picked: pick.files, hashed, options, single: pick.single })

      /*
       * A pick that cannot be re-opened is copied into browser storage, so that it seeds after a reload too. The copy
       * comes before the add, so a failed one leaves no row. One that does not fit seeds while this page is open.
       */
      if (!pick.reopenable) {
        const room = await measureRoomForCopy(
          out.plan.totalBytes,
          out.files.map((file) => file.name),
        )
        setState((prev) => ({ ...prev, room }))
        if (room.kind === 'fits') {
          setState((prev) => ({ ...prev, stage: 'copying', copy: null }))
          /*
           * Before the first byte: the orphan sweep deletes a `/dl/<infoHash>` with no list entry, which this is until
           * the add. The worker releases it once the entry exists, and the catch below when there will be none.
           */
          client.reserveStorage(out.infoHash, true)
          try {
            const { savePath } = await copyPickIntoBrowserStorage({
              built: out,
              signal: controller.signal,
              onProgress: (copy) => setState((prev) => ({ ...prev, copy })),
            })
            setState((prev) => ({ ...prev, stage: 'adding' }))
            // sliced because `addTorrentFile` transfers the buffer, and `out` is kept in `state.built`. `saveTo` goes
            // with the add: a `setLocation` after it is not queued and would run before the entry exists
            client.addTorrentFile(out.bytes.slice(), { savePath, saveTo: 'browser', created: true })
            holdWhileStored()
          } catch (error) {
            client.reserveStorage(out.infoHash, false)
            throw error
          }
          setState((prev) => ({ ...prev, stage: 'done', built: out, plan: out.plan }))
          return
        }
      }

      setState((prev) => ({ ...prev, stage: 'adding' }))
      /*
       * Stored before the engine is told, or the next load could not find the source. The root and not the file handles:
       * a grant attaches to it, and walking it again checks the files. A refused store is not fatal: this session seeds.
       */
      const stored = pick.reopenable
        ? await set(sourceKey(out.infoHash), pick.root).then(() => true).catch(() => false)
        : false
      // a handle that cannot be stored cannot be posted either (both are a structured clone), so its `File` goes instead
      const refs = pick.reopenable
        ? out.handles
        : await Promise.all(out.handles.map((ref) => (ref ? fileFrom(ref) : Promise.resolve(null))))
      client.createSource({
        infoHash: out.infoHash,
        magnet: out.magnet,
        bytes: out.bytes,
        handles: refs,
        name: out.plan.name,
        size: out.plan.totalBytes,
        format: out.format,
        pieceLength: out.plan.pieceLength,
        files: out.files,
        // false makes the entry a ghost row: a source without a handle would be listed nowhere and could not be removed
        reopenable: stored,
      })
      holdWhileStored()
      // `stored` and not the probe's guess: IndexedDB may refuse a handle that clones, and the closing line reads this
      setState((prev) => ({ ...prev, stage: 'done', built: out, plan: out.plan, reopenable: stored }))
    } catch (error) { fail(error) }
  }), [client])

  const replan = useCallback(({ pieceLength, format }: { pieceLength?: number, format?: TorrentFormat } = {}) => {
    const pick = source.current
    if (!pick) return
    try {
      const built = plan({
        name: pick.name,
        files: pick.files.map(({ path, size }) => ({ path, size })),
        single: pick.single,
        pieceLength,
        format,
      })
      setState((prev) => (prev.stage === 'ready' || prev.stage === 'error' ? { ...prev, plan: built } : prev))
    } catch { /* an invalid choice is reported by optionsError, not by throwing here */ }
  }, [])

  const cancel = useCallback(() => { abort.current?.abort() }, [])
  const reset = useCallback(() => { abort.current?.abort(); source.current = null; setState(IDLE) }, [])

  return {
    supported: createSupported(),
    state,
    suggestedName,
    pickFolder,
    pickFile,
    publish,
    replan,
    cancel,
    reset,
  }
}

export type WaitingSource = { entry: Persisted, name: string }

/**
 * Created torrents in the library whose source cannot be read yet, the ordinary state after a reload: a picker grant
 * needs a user gesture again. The worker does not add them on restore, since a read that throws reaches libtorrent as a
 * fatal disk error. Every open library asks for them, since the tab that runs the engine may show another page.
 */
export const useCreatedSources = (
  client: TorrentClient, list: Persisted[], rows: Torrent[],
): { waiting: WaitingSource[], allow: (infoHash: string) => Promise<boolean> } => {
  const [waiting, setWaiting] = useState<WaitingSource[]>([])
  const started = useRef(new Set<string>())
  const [engine, setEngine] = useState(0)
  // a new engine holds none of them, a change of the VPN's included: each is handed over again
  useEffect(() => client.onEngineReset(() => { started.current.clear(); setEngine((count) => count + 1) }), [client])

  const startFrom = useCallback(async (entry: Persisted, root: FileSystemDirectoryHandle | FileSystemFileHandle) => {
    const read = await readPick(root, {})
    // in the format and at the piece length it was created with: they fix where the pads fall, and reads are by index
    const built = plan({
      name: entry.name ?? root.name,
      files: read.files.map(({ path, size }) => ({ path, size })),
      single: read.single,
      format: entry.format ?? 'v1',
      pieceLength: entry.pieceLength,
    })
    // a file added or removed since shifts every index after it, and one file's bytes would be served for another
    const want = (entry.size ?? built.totalBytes)
    if (built.totalBytes !== want) {
      throw new Error(`${root.name} now holds ${built.totalBytes} bytes where the torrent describes ${want}`)
    }
    const byPath = new Map(read.files.map((file) => [file.path.join('/'), file]))
    const handles = built.files.map((file) => {
      // a pad occupies its index and has no file; see `Built.handles` in create-source.ts
      if (file.pad) return null
      const match = byPath.get(file.path.join('/'))
      if (!match) throw new Error(`${file.path.join('/')} is no longer in ${root.name}`)
      return match.handle
    })
    client.startSource(entry.infoHash, handles)
    started.current.add(entry.infoHash)
  }, [client])

  // the list's own predicate, or an entry both leave out would be shown nowhere. One with a row is in the engine already
  const absent = list.filter((entry) => waitsForItsSource(entry) && !rows.some((row) => row.infoHash === entry.infoHash))
  // as text, since the rows are built anew at every report of the engine
  const absentHashes = absent.map((entry) => entry.infoHash).join()

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const stillWaiting: WaitingSource[] = []
      for (const entry of absent) {
        if (started.current.has(entry.infoHash)) continue
        const root = await get<FileSystemDirectoryHandle | FileSystemFileHandle>(sourceKey(entry.infoHash)).catch(() => undefined)
        if (!root) continue
        if (await queryRead(root) === 'granted') {
          await startFrom(entry, root).catch(() => stillWaiting.push({ entry, name: root.name }))
          continue
        }
        stillWaiting.push({ entry, name: root.name })
      }
      if (!cancelled) setWaiting(stillWaiting)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [absentHashes, startFrom, engine])

  /** One torrent per click: `requestPermission` consumes the transient activation, so a second one in a loop fails. */
  const allow = useCallback(async (infoHash: string) => {
    const entry = list.find((candidate) => candidate.infoHash === infoHash)
    if (!entry) return false
    const root = await get<FileSystemDirectoryHandle | FileSystemFileHandle>(sourceKey(infoHash)).catch(() => undefined)
    if (!root) return false
    if (!(await requestRead(root))) return false
    try {
      await startFrom(entry, root)
      setWaiting((prev) => prev.filter((candidate) => candidate.entry.infoHash !== infoHash))
      return true
    } catch { return false }
  }, [list, startFrom])

  return { waiting, allow }
}

export { DEFAULT_TRACKERS }
