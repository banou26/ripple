import type { Access, DriveFiles, SaveRefusal } from '@banou/drive'
import type { TorrentClient } from './client'
import type { Copies, DriveSelection, Receipt } from './drive-files'
import type { Torrent } from './types'

import { account } from '@fkn/lib'
import { get, update } from 'idb-keyval'

import { bounded } from './account-storage'
import { SYNC_ACCOUNT_ID_KEY } from './constants'
import { withDrive } from './drive-connection'
import { copyToDrive, driveSelection, neededRoom, remainingFiles } from './drive-files'
import { hasWebLocks } from './engine-protocol'
import { accountTag } from './synced-store'
import { onWaitingForWifi, waitingForWifi } from './wifi'
import { saveWork } from '../utils/page-work'

const KEY = 'ripple:drive'
const CHECK_AFTER = 60_000
type Book = { owner: string, automatic: boolean, copies: Record<string, Copies> }
type Problem = Exclude<SaveRefusal | Access['state'], 'allowed' | 'ask' | 'stopped'>
type Progress = { fraction?: number, automatic: boolean, elsewhere?: boolean }
type News =
  | { change: true }
  | { query: true }
  | { stop: string }
  | { hash: string, progress: Progress | undefined }
  | { problem: Problem }

type View = {
  book?: Book
  jobs: Record<string, Progress>
  problem?: Problem
  asking: boolean
}

const empty = (owner: string): Book => ({ owner, automatic: false, copies: {} })
const read = () => get<Book>(KEY)
const linkTo = async (drive: DriveFiles, id: string) => {
  const url = await bounded(drive.link(id), null).catch(() => null)
  return url?.startsWith('https://drive.fkn.app/files') ? url : undefined
}

const ownerNow = async () => {
  const who = await bounded(account.info(), undefined, 4_000)
  if (who === null) return null
  if (!who?.id) return undefined
  const library = localStorage.getItem(SYNC_ACCOUNT_ID_KEY)
  return library && library !== who.id ? undefined : accountTag(who.id)
}

const turn = <T>(signal: AbortSignal, run: () => Promise<T>) =>
  hasWebLocks() ? navigator.locks.request(KEY, { signal }, run) : run()

export const createDriveBackup = () => {
  const listeners = new Set<() => void>()
  const active = new Map<string, AbortController>()
  const expire = new Map<string, ReturnType<typeof setTimeout>>()
  const sessions = new Map<AbortController, string | null | undefined>()
  let view: View = { jobs: {}, asking: false }
  let channel: BroadcastChannel | undefined
  let checked = 0
  let generation = 0
  let revision = 0
  let retryAt = 0
  let checking = false

  const set = (patch: Partial<View>) => {
    view = { ...view, ...patch }
    for (const listener of listeners) listener()
  }
  const send = (message: News) => channel?.postMessage(message)
  const report = (problem: Problem) => {
    set({ problem })
    send({ problem })
    retryAt = Date.now() + CHECK_AFTER
  }
  const progress = (hash: string, value?: Progress, remote = false) => {
    clearTimeout(expire.get(hash))
    expire.delete(hash)
    if (remote && value) {
      // A tab closed in mid-copy never sends its last message.
      expire.set(hash, setTimeout(() => progress(hash, undefined, true), 2 * CHECK_AFTER))
    }
    const jobs = { ...view.jobs }
    if (value) jobs[hash] = remote ? { ...value, elsewhere: true } : value
    else delete jobs[hash]
    set({ jobs })
    if (!remote) send({ hash, progress: value })
  }

  const write = async (owner: string, change: (book: Book) => void) => {
    const version = generation
    let next: Book | undefined
    await update<Book>(KEY, (stored) => {
      if (version !== generation) throw new DOMException('Account changed', 'AbortError')
      next = stored?.owner === owner ? stored : empty(owner)
      change(next)
      return next
    })
    if (generation === version) {
      revision++
      set({ book: next })
      send({ change: true })
    }
  }

  const load = async () => {
    const version = ++revision
    const book = await read()
    const saving = [...sessions].filter(([, owner]) => owner)
    const current = book || saving.length ? await ownerNow() : null
    if (version !== revision) return
    for (const [session, owner] of saving) if (current !== owner) session.abort()
    set({ book: book?.owner === current ? book : undefined })
  }

  const verify = async (drive: DriveFiles, book: Book, signal: AbortSignal) => {
    const ids = new Set<string>()
    for (const copies of Object.values(book.copies)) {
      for (const entry of Object.values(copies)) {
        if (!entry) continue
        ids.add(entry.id)
        if (entry.folder) ids.add(entry.folder)
      }
    }
    if (!ids.size) return
    const present = await drive.saved([...ids])
    signal.throwIfAborted()
    if (!present) return
    const missing = new Set([...ids].filter((id) => present[id] === 'gone' || present[id] === 'trash'))
    if (!missing.size) return
    await write(book.owner, (current) => {
      for (const copies of Object.values(current.copies)) {
        for (const [index, entry] of Object.entries(copies)) {
          if (!entry) continue
          if (missing.has(entry.id)) copies[+index] = null
          // A file moved out of a deleted folder keeps its own link.
          else if (entry.folder && missing.has(entry.folder)) copies[+index] = { id: entry.id, href: entry.href, folder: null }
        }
      }
    })
  }

  const refresh = async () => {
    if (checking || active.size || view.asking || Date.now() - checked < CHECK_AFTER) return
    checking = true
    const session = new AbortController()
    sessions.set(session, undefined)
    try {
      await load()
      const { book } = view
      if (!book || session.signal.aborted) return
      checked = Date.now()
      await withDrive(false, session.signal, async (link) => {
        if (link?.access.state === 'allowed') await verify(link.drive, book, session.signal)
        else if (book.automatic && (!link || link.access.state === 'ask')) await disable(book.owner, 'not-allowed')
      })
    } catch { /* No answer does not mean the files were removed. */ }
    finally { sessions.delete(session); checking = false }
  }

  const stop = (hash: string) => {
    active.get(hash)?.abort()
    send({ stop: hash })
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    if (listeners.size === 1) {
      channel = new BroadcastChannel(KEY)
      const share = () => {
        for (const hash of active.keys()) send({ hash, progress: view.jobs[hash] })
      }
      channel.onmessage = ({ data }: MessageEvent<News>) => {
        if ('query' in data) share()
        else if ('stop' in data) active.get(data.stop)?.abort()
        else if ('change' in data) void load().catch(() => {})
        else if ('problem' in data) set({ problem: data.problem })
        else if (!active.has(data.hash)) progress(data.hash, data.progress, true)
      }
      send({ query: true })
      const announce = setInterval(share, CHECK_AFTER / 2)
      const switched = () => {
        generation++
        revision++
        checked = 0
        for (const [session, owner] of sessions) {
          // An explicit save can sign in once inside Drive's question, before it has access to any file.
          if (owner === null) sessions.set(session, undefined)
          else session.abort()
        }
        set({ book: undefined, problem: undefined })
      }
      const change = account.onChange((event) => {
        if (event.switched) switched()
        // Signing out of this app alone also invalidates the links on screen.
        void load().catch(() => {})
      }).catch(() => undefined)
      const focus = () => { void refresh() }
      window.addEventListener('focus', focus)
      const timer = setInterval(focus, 5 * CHECK_AFTER)
      focus()
      unsubscribe = () => {
        clearInterval(announce)
        for (const timer of expire.values()) clearTimeout(timer)
        expire.clear()
        clearInterval(timer)
        window.removeEventListener('focus', focus)
        void change.then((off) => off?.())
        channel?.close()
        channel = undefined
      }
    }
    return () => {
      listeners.delete(listener)
      if (!listeners.size) unsubscribe()
    }
  }
  let unsubscribe = () => {}

  const disable = async (owner: string, reason: 'not-allowed' | 'full') => {
    await write(owner, (current) => { current.automatic = false })
    report(reason)
  }

  const transfer = async (
    client: TorrentClient, drive: DriveFiles, book: Book, selection: DriveSelection,
    automatic: boolean, signal: AbortSignal, cancel: AbortSignal,
  ) => {
    const { hash, files } = selection
    const folders = new Map<string, Promise<string | undefined>>()
    const remember = async (index: number, receipt: Receipt) => {
      const { id, folder } = receipt
      if (folder && !folders.has(folder)) folders.set(folder, linkTo(drive, folder))
      const href = await linkTo(drive, id)
      const folderHref = folder ? await folders.get(folder) : undefined
      if (signal.aborted && !cancel.aborted) return
      await write(book.owner, (current) => {
        const copies = current.copies[hash] ??= {}
        copies[index] = { ...receipt, href, folderHref }
      })
    }
    // A file can be stored even if Drive was unreachable when we asked for its link.
    if (!files.length) {
      for (const [index, copy] of Object.entries(book.copies[hash] ?? {})) {
        if (copy && (!copy.href || (copy.folder && !copy.folderHref))) await remember(+index, copy)
      }
      return
    }
    progress(hash, { fraction: 0, automatic })
    return copyToDrive({
      client, drive, selection, signal: AbortSignal.any([signal, cancel]), remember,
      progress: (fraction) => progress(hash, { fraction, automatic }),
    })
  }

  const run = async (client: TorrentClient | undefined, selections: DriveSelection[], automatic: boolean) => {
    const jobs = [...new Map(selections.filter(({ hash }) => !view.jobs[hash]).map((job) => [job.hash, job])).values()]
    if (client && !jobs.length) return
    const pending = new Map<string, AbortController>()
    const finish = (hash: string) => {
      if (active.get(hash) !== pending.get(hash)) return
      pending.delete(hash)
      active.delete(hash)
      progress(hash)
    }
    const session = new AbortController()
    sessions.set(session, undefined)
    const { signal } = session
    const offWifi = automatic ? onWaitingForWifi((waiting) => { if (waiting) session.abort() }) : undefined
    set({ problem: undefined, asking: !client || view.asking })
    for (const { hash } of jobs) {
      const controller = new AbortController()
      active.set(hash, controller)
      pending.set(hash, controller)
      controller.signal.addEventListener('abort', () => {
        if ([...pending.values()].every((job) => job.signal.aborted)) session.abort()
      }, { once: true })
      progress(hash, { automatic })
    }

    const start = async () => {
      const previous = await ownerNow()
      if (previous === undefined) { report('unavailable'); return }
      if (automatic && (!previous || previous !== view.book?.owner || !client?.owns() || waitingForWifi())) {
        retryAt = Date.now() + CHECK_AFTER
        return
      }
      signal.throwIfAborted()
      sessions.set(session, previous)
      await withDrive(!automatic, signal, async (connection) => {
        if (!connection || connection.access.state === 'ask') {
          if (automatic && previous) await disable(previous, 'not-allowed')
          return
        }
        if (connection.access.state !== 'allowed') { report(connection.access.state); return }
        const { drive, access } = connection
        const owner = await ownerNow()
        signal.throwIfAborted()
        if (!owner || (previous && owner !== previous)) { report(owner === null ? 'signed-out' : 'unavailable'); return }
        sessions.set(session, owner)
        if (!client) {
          if (access.room === 0) { report('full'); return }
          await write(owner, (book) => { book.automatic = true })
          retryAt = 0
          return
        }

        // Re-read under the lock. Another tab may have saved these files while this one waited.
        const saved = await read()
        const book = saved?.owner === owner ? saved : empty(owner)
        if (automatic && !book.automatic) return
        const take = jobs.filter(({ hash }) => !pending.get(hash)?.signal.aborted)
          .map((job) => remainingFiles(job, book.copies[job.hash], automatic))
        if (access.room !== undefined && neededRoom(take) > access.room) return disable(owner, 'full')
        for (const selection of take) {
          const { hash } = selection
          const cancel = pending.get(hash)?.signal
          if (!cancel || cancel.aborted) continue
          if (await ownerNow() !== owner) { report('signed-out'); return }
          signal.throwIfAborted()
          const refused = await transfer(client, drive, book, selection, automatic, signal, cancel)
          if (!refused) finish(hash)
          else if (refused === 'full' || refused === 'not-allowed') return disable(owner, refused)
          else if (refused !== 'stopped') { report(refused); return }
        }
      })
    }

    try {
      await saveWork(() => turn(signal, start))
    } catch {
      if (!signal.aborted) report('unavailable')
    } finally {
      offWifi?.()
      session.abort()
      sessions.delete(session)
      for (const { hash, files } of jobs) {
        if (!pending.has(hash)) continue
        const cancelled = pending.get(hash)?.signal.aborted
        if (cancelled && view.book?.automatic) {
          await write(view.book.owner, (book) => {
            const copies = book.copies[hash] ??= {}
            for (const { index } of files) copies[index] ??= null
          }).catch(() => {})
        }
        finish(hash)
      }
      if (!client) set({ asking: false })
    }
  }

  const toggle = async () => {
    if (view.asking) return
    if (!view.book?.automatic) return run(undefined, [], false)
    for (const [hash, job] of Object.entries(view.jobs)) if (job.automatic) stop(hash)
    await write(view.book.owner, (book) => { book.automatic = false }).catch(() => report('unavailable'))
  }

  const automatic = (client: TorrentClient, torrents: Torrent[]) => {
    const { book } = view
    if (!book?.automatic || checking || !client.owns() || Object.keys(view.jobs).length || Date.now() < retryAt || waitingForWifi()) return
    for (const t of torrents) {
      const copies = t.infoHash && book.copies[t.infoHash]
      if (copies && t.files?.every((file) => file.pad || copies[file.index] !== undefined)) continue
      const selection = driveSelection(t)
      if (selection && remainingFiles(selection, book.copies[selection.hash], true).files.length) {
        void run(client, [selection], true)
        return
      }
    }
  }

  return {
    current: () => view, subscribe, toggle, stop, automatic,
    clear: () => set({ problem: undefined }),
    save: (client: TorrentClient, selections: DriveSelection[]) => run(client, selections, false),
  }
}

export const driveBackup = createDriveBackup()
