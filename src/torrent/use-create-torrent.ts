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

/**
 * Creating a torrent from something on this device, and keeping it seeding across loads.
 *
 * The pieces this joins are all tested on their own: `walk-source.ts` reads the pick,
 * `make-torrent.ts` decides what the torrent says, `hash-pieces.ts` walks the bytes, and
 * `create-source.ts` assembles and checks the result. What is here is the part that needs a browser:
 * the pickers, a permission grant that does not survive a reload, and the durable handle.
 *
 * IT RUNS IN THE PAGE, not in a worker. Hashing is `crypto.subtle.digest`, which Chrome runs off the
 * main thread, plus `slice().arrayBuffer()` reads, which are async, so the only main-thread work is
 * copying each chunk into the piece buffer. A dedicated worker would take that copy off the main
 * thread too and is the right answer for a very large pick; it is not here because the handles, the
 * gesture and the dialog are all in the page, and a worker would add a protocol before it added a
 * measurement showing the copies matter.
 */

/** Where the flow is. `ready` is a pick that has been read and is waiting to be confirmed. */
export type CreateStage =
  'idle' | 'reading' | 'ready' | 'hashing' | 'checking' | 'copying' | 'adding' | 'done' | 'error'

export type CreateState = {
  stage: CreateStage
  /** What the pick turned out to be, known before any hashing so it can be confirmed first. */
  plan: TorrentPlan | null
  /** Files left out of the pick, so the dialog can say so rather than quietly shrinking the torrent. */
  skipped: Said[]
  truncated: boolean
  progress: HashProgress | null
  error: string | null
  /** Set once it is published, for the link and the .torrent download. */
  built: Built | null
  filesFound: number
  /**
   * Whether THIS pick can hand the same files back after a reload.
   *
   * Null before anything is picked, because it is a property of the pick rather than of the browser.
   * It used to be the hook-level `durableSources`, which asked the window whether it carried the
   * handle pickers; every engine has them now, so the question moved to where the answer lives. See
   * {@link canBeReopened}.
   */
  reopenable: boolean | null
  /**
   * Whether this pick's bytes will be kept in browser storage, and if not, by how much it misses.
   *
   * Only ever set for a pick that cannot be re-opened, which is the only pick anything is copied
   * for. Measured as soon as the pick is read, so the dialog can say what will happen BEFORE anybody
   * agrees to it rather than reporting it afterwards.
   */
  room: CopyRoom | null
  /** Where the copy has got to, while `stage` is `copying`. */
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
 * `read`, never `readwrite`, and the same mode on the way back.
 *
 * The storage backend refuses every write to a source in code; asking for read only means the
 * browser refuses it too, so the guarantee does not rest on Ripple being correct. Querying a
 * different mode than was requested is the trap here: the request succeeds, the query still answers
 * `prompt`, and the row sits at "Waiting for access" with a button that appears to do nothing.
 */
const READ: { mode: 'read' } = { mode: 'read' }

const queryRead = async (handle: FileSystemHandle): Promise<PermissionState> =>
  await (handle as PermissionCapable).queryPermission?.call(handle, READ) ?? 'granted'

const requestRead = async (handle: FileSystemHandle): Promise<boolean> =>
  await (handle as PermissionCapable).requestPermission?.call(handle, READ) === 'granted'

/**
 * Whether a torrent can be created here at all, which is everywhere.
 *
 * Creating needs BYTES, and a plain `<input type="file">` has been able to hand those over in every
 * browser for as long as there have been browsers. This used to require the handle pickers as well,
 * so Firefox got no Create button and no reason for its absence, and the gate was stricter than the
 * feature by a wide margin.
 */
export const createSupported = () => typeof window !== 'undefined'

/**
 * Whether THIS PICK can hand the same files back after a reload, which is not a fact about the
 * browser.
 *
 * It used to be one. `handlePickers()` asked whether the window carried the two handle pickers, and
 * everything downstream read that as "this pick can re-open". The two agreed by coincidence: on an
 * engine with pickers every pick came from one, and on an engine without them every pick came from
 * an `<input>`. `@banou/ponyfill` ends the coincidence by giving every engine the pickers, so the
 * question has to be asked of the pick.
 *
 * AND THE PLATFORM ANSWERS IT, with no new API and no user agent sniffing. What re-opening needs is
 * for the handle to survive a trip through IndexedDB, and IndexedDB stores by structured clone. A
 * native handle clones; a wrapper around a `File` from an input cannot, because a snapshot is not an
 * entry on a disk, so it refuses with `DataCloneError` (measured on Chromium, Firefox and WebKit,
 * 2026-09-03, and the reason the ponyfill's wrapped handles carry their methods as own properties:
 * an ordinary object would clone SUCCESSFULLY into something with no methods left).
 *
 * So the question is asked by trying it. Cloning a native handle is cheap, it happens once per pick,
 * and it is the same operation `set()` performs later, which is the only definition of the word that
 * matters here.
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

/** A picked file was saved again since. The same pick fails at every try, so the window goes back to picking. */
class PickChanged extends Error {}

/** `say`, ten times a second at most: each report has the library page drawn, which takes longer than what it reports. */
const tenTimesASecond = <T,>(say: (value: T) => void) => {
  let saidAt = 0
  return (value: T) => {
    if (performance.now() - saidAt < 100) return
    saidAt = performance.now()
    say(value)
  }
}

/** Reads a pick into the list of files a torrent would be built from. */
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
  /** The name the pick suggests, which the dialog offers as an editable default. */
  suggestedName: string
  pickFolder: () => Promise<void>
  pickFile: () => Promise<void>
  /** Hash, assemble, check, and hand it to the engine. */
  publish: (options: CreateOptions) => Promise<void>
  /**
   * Re-plan under a different piece length or format, so the numbers beside the controls are real.
   *
   * The format belongs here as much as the piece length: a hybrid torrent pads every file up to a
   * piece boundary, so the piece count and the padded size both move when it changes, and a screen
   * that recomputed only one of the two would disagree with the torrent it is about to make.
   */
  replan: (options?: { pieceLength?: number, format?: TorrentFormat }) => void
  cancel: () => void
  reset: () => void
}

export const useCreateTorrent = (client: TorrentClient): UseCreateTorrent => {
  const [state, setState] = useState<CreateState>(IDLE)
  const [suggestedName, setSuggestedName] = useState('')
  const source = useRef<{
    root: FileSystemDirectoryHandle | FileSystemFileHandle
    /** Carried rather than read off `root`, because an empty folder cannot supply one. */
    name: string
    files: PickedFile[]
    single: boolean
    /** Whether this pick survives a reload, decided by {@link canBeReopened} at pick time. */
    reopenable: boolean
  } | null>(null)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  const fail = (error: unknown) => {
    // AbortError is the copy answering the same Cancel the other two answer with their own classes;
    // without it, pressing Cancel during the copy leaves the dialog on a red "the copy was cancelled"
    // as though something had gone wrong, rather than back where it started
    const name = (error as Error)?.name
    if (error instanceof HashCancelled || name === 'WalkCancelled' || name === 'AbortError') { setState(IDLE); return }
    setState((prev) => ({ ...prev, stage: 'error', error: String((error as Error)?.message ?? error), plan: error instanceof PickChanged ? null : prev.plan }))
  }

  /**
   * Everything after the pick: the two refusals, the plan, and the `ready` state.
   *
   * Split out of `take` because it is where the pick stops being a handle and becomes a torrent, and
   * because it is the one place that decides whether this one can re-open itself.
   */
  const accept = useCallback((
    read: { files: PickedFile[], skipped: Said[], truncated: boolean, single: boolean },
    name: string,
    root: FileSystemDirectoryHandle | FileSystemFileHandle,
  ) => {
      if (!read.files.length) throw new Error(intl.formatMessage({ id: 'There are no files in there to put in a torrent', defaultMessage: 'There are no files in there to put in a torrent' }))
      /*
       * A torrent of nothing is refused by libtorrent, in every format, so it is refused HERE.
       *
       * `plan()` allows a zero total on purpose, because a folder of empty files is a real thing to
       * describe. What cannot happen is publishing one: the engine answers the add with a refusal
       * and the flow ends on "The engine refused the torrent that was just built", after the whole
       * folder has been walked and hashed, saying nothing about the actual reason.
       */
      if (!read.files.reduce((sum, file) => sum + file.size, 0)) {
        throw new Error(intl.formatMessage({ id: 'Every file in there is empty', defaultMessage: 'Every file in there is empty' }))
      }
      const reopenable = canBeReopened(root)
      source.current = { root, name, files: read.files, single: read.single, reopenable }
      // planned here rather than at publish time so the file count, the total and the piece count
      // are on screen BEFORE anybody agrees to anything. No piece length yet: the dialog re-plans
      // through `replan` below once somebody chooses one.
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
      /*
       * Asked now, not at publish time, because it changes what the dialog PROMISES.
       *
       * A pick that cannot be re-opened has its bytes copied into browser storage so the torrent
       * survives a reload, and that copy is the largest the app can make. Whether it fits decides
       * which of two true sentences the screen shows, and somebody deciding whether to start at all
       * is owed the one that applies to them.
       *
       * The test is whether the HANDLE survives a structured clone, which is what re-opening
       * actually needs and what `handlePickers()` was standing in for until the ponyfill gave every
       * engine the pickers.
       */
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

  /**
   * Both pickers, on every engine, through `@banou/ponyfill`.
   *
   * There is no capability check left because there is nothing to check: where the platform has a
   * picker it is used and its handles come back untouched, and where it does not the ponyfill opens
   * an `<input type="file">` and wraps what comes back in the same shape. Ripple carried a whole
   * second route for the second case, with a `File` where the first had a handle and a union threaded
   * through everything downstream; that route is gone and this is what replaced it.
   *
   * `AbortError` is still the person closing the dialog, on both paths, so it stays silent.
   */
  const pickFolder = useCallback(async () => {
    // `mode: 'read'` so the browser itself refuses a write, rather than only this code refusing one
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
      /*
       * The SAME options the review showed, piece length included.
       *
       * `buildTorrent` plans again from these, so a piece length threaded into only one of the two
       * would have the pass hash one geometry and the encoder describe another: the piece count would
       * not match the hashes and every peer would reject the torrent.
       */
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
      /*
       * The freshness check, after hashing and before publishing.
       *
       * A file edited mid-pass gives pieces describing a mixture of two versions. Those hashes are
       * self-consistent, so it would publish without complaint and then fail every piece a peer
       * asked for, which is a failure that looks like a network problem and is not one.
       */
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
       * A pick that cannot be re-opened has its bytes KEPT, so the torrent goes on seeding.
       *
       * This is the whole of what a `FileSystemFileHandle` was buying: not the creating, which an
       * `<input type="file">` has always been able to do, but the RE-READING afterwards. A `File`
       * from an input is one snapshot, so a torrent built on it used to seed until the tab reloaded
       * and then sit in the library with its files gone. Copying into browser storage turns it into
       * an ordinary download that happens to be complete, with nothing to re-grant.
       *
       * Copy first, add second, and nothing in between. If the copy throws, the engine was never
       * told and the list has no row, so the whole thing is a retry rather than a torrent that
       * exists and cannot be served. The bytes a half-finished copy leaves under `/dl/<hash>` are
       * exactly what `runOrphanSweep` reclaims, so an abandoned attempt tidies itself up.
       *
       * When it does not FIT, the torrent is still made and still seeds; it seeds for as long as
       * this page is open, which is what the platform can promise without the copy. That is a
       * smaller thing than the person asked for and it is said on screen, rather than refusing to
       * create anything or copying most of a folder and failing at the end.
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
           * The sweep is told to leave this directory alone BEFORE the first byte.
           *
           * `/dl/<infoHash>` with no list entry and no live handle is exactly what `planSweep`
           * deletes, recursively, and that is the state a copy-first flow is in for its whole
           * duration. A first sweep runs a minute after the worker starts and then every ten, plus
           * one from the budget pass whenever the origin reads full, which a multi-gigabyte copy is
           * itself the cause of. Minutes of exposure, invisible to any fixture small enough to copy
           * in milliseconds.
           *
           * Released by the WORKER once the entry exists, so there is no gap between the two. What
           * is released here is the failure path, where no entry is ever going to appear and the
           * partial directory genuinely is an orphan.
           */
          client.reserveStorage(out.infoHash, true)
          try {
            const { savePath } = await copyPickIntoBrowserStorage({
              built: out,
              signal: controller.signal,
              onProgress: (copy) => setState((prev) => ({ ...prev, copy })),
            })
            setState((prev) => ({ ...prev, stage: 'adding' }))
            /*
             * SLICED, because `addTorrentFile` TRANSFERS the buffer it is given.
             *
             * `out` is kept in `state.built` and read after this line, and a transferred buffer is
             * detached: `bytes` becomes a zero-length view, silently, with nothing throwing. Nothing
             * in the dialog reads it today, which is exactly why this would go unnoticed until
             * something did. `createSource` on the other branch is documented as not transferring
             * for the same reason, so this keeps both branches honest about the same hazard.
             *
             * `saveTo` travels WITH the add rather than in a `setLocation` after it, because that
             * handler is unqueued and a following command would run before the entry exists.
             */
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
       * The handle is stored BEFORE the engine is told, and the ROOT is stored rather than the file
       * handles.
       *
       * Before, because a torrent the engine has and the page cannot find the source for on the next
       * load is the one state with no way out. The root, because that is what a permission grant
       * attaches to and what can be re-walked; re-walking also re-checks that the files are still
       * the ones the torrent describes, which storing the file handles would skip.
       */
      /*
       * The store is ATTEMPTED rather than predicted, and a refusal is not fatal.
       *
       * `canBeReopened` asked the same question at pick time with the same operation, so the two
       * agree, and this is the one that counts: a `DataCloneError` here means the browser will not
       * keep this handle, whatever was decided earlier. What must not happen is an uncaught
       * rejection taking down a publish whose torrent is otherwise finished and about to seed.
       */
      const stored = pick.reopenable
        ? await set(sourceKey(out.infoHash), pick.root).then(() => true).catch(() => false)
        : false
      /*
       * A HANDLE THAT CANNOT BE STORED CANNOT BE POSTED EITHER, so what crosses to the worker is the
       * `File` behind it.
       *
       * `postMessage` copies by the same structured clone IndexedDB stores by, so the property that
       * decides `reopenable` decides this too, and one flag answers both. A `File` clones and carries
       * its bytes, which is all the worker wants: it reads by file INDEX and never re-opens anything.
       * Sending the wrapper instead throws `DataCloneError` inside the post, and what the person sees
       * is a torrent that published cleanly and then never reaches a single per cent.
       *
       * Where the pick CAN be re-opened the native handles go over untouched, because a fresh
       * `getFile()` per read is worth having and a native handle clones.
       */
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
        /*
         * WHETHER THE PAGE COULD KEEP THE HANDLE, told to the worker in the same message.
         *
         * The entry the worker writes is `saveTo: 'source'`, which means "the bytes live outside
         * the origin and the page holds the way back to them". Without the handle that is a lie, and
         * a lie the list then cannot show: `use-torrents.ts` excludes a source entry from the live
         * rows, the ghosts and the starting rows alike, on the grounds that the waiting list will
         * carry it, and the waiting list drops it because there is no handle to offer access to. The
         * result is an entry that renders nowhere and cannot be removed.
         *
         * So the two halves are written together. See the ghost branch in `use-torrents.ts`.
         */
        reopenable: stored,
      })
      holdWhileStored()
      /*
       * `reopenable` is REPLACED by what the store actually did, not left at what the probe guessed.
       *
       * `canBeReopened` answers before any bytes are read, which is early enough to decide whether to
       * measure a copy and late enough to be right almost always. `stored` is the same question asked
       * by performing it, and where the two disagree the second one is the truth: a handle that
       * clones but that IndexedDB refuses leaves nothing to re-open, and the closing line reads this
       * field. Without it the screen would promise that the browser will ask for access again after a
       * reload, for an entry the worker was just told is a ghost.
       */
      setState((prev) => ({ ...prev, stage: 'done', built: out, plan: out.plan, reopenable: stored }))
    } catch (error) { fail(error) }
  }), [client])

  /**
   * Re-plan the pick under a different piece length, for the readout beside the selector.
   *
   * Cheap and synchronous: the walk is already done and `plan()` reads no disk, so the piece count
   * beside the control is the real one rather than an estimate computed a second way.
   */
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
 * Created torrents that are in the library but not in the engine, because their source is not
 * readable right now.
 *
 * This is the ordinary state after every reload, not a fault: a picker grant does not survive one,
 * and getting it back needs a user gesture. The worker deliberately does not add these on restore,
 * because adding one whose reads throw reaches libtorrent as a fatal disk error and shows up as a
 * red retrying row about a torrent where nothing is wrong except that nobody has clicked yet.
 *
 * Every open library asks for them, whichever tab runs the engine: that tab may show another page.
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
    /*
     * Planned in the format it was CREATED in, not in the default.
     *
     * The pads are part of the file list, so replanning a hybrid torrent as v1 produces a handle
     * array shorter than the one libtorrent indexes reads by, and every read past the first pad
     * would serve one file's bytes for another. Absent means v1, which is what every entry written
     * before the field existed is.
     */
    const built = plan({
      name: entry.name ?? root.name,
      files: read.files.map(({ path, size }) => ({ path, size })),
      single: read.single,
      format: entry.format ?? 'v1',
      // and at the SAME piece length, which is what fixes where the pads fall
      pieceLength: entry.pieceLength,
    })
    /*
     * The files have to be the SAME files, not merely present.
     *
     * Reads are served by index, so a file added to or removed from the folder since it was created
     * shifts every index after it and the torrent would serve one file's bytes for another. Nothing
     * would report an error; peers would simply reject every piece. Refusing to start is the honest
     * answer, and the row keeps saying it needs attention.
     */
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

  /*
   * THE SAME PREDICATE THE LIST USES, so the two can never disagree about one entry.
   *
   * The list leaves a created source out of every row on the grounds that this hook will carry
   * it, and this hook drops any entry it has no stored handle for. Those two rules met in the
   * middle for an entry with neither, and it rendered nowhere at all: `waitsForItsSource` is
   * where that is now decided, once, for both. Asking it here as well means an entry the list
   * has already given a ghost row cannot also turn up in the waiting panel. One with a row is in the
   * engine, handed over by this tab or another.
   */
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

  /**
   * Ask for one torrent's source back, from a click.
   *
   * ONE PER GESTURE, deliberately. `requestPermission` consumes the transient activation, so a loop
   * over several folders shows one prompt and then silently fails for the rest. A caller offering
   * this for many torrents has to offer many buttons, or walk them one press at a time.
   */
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
