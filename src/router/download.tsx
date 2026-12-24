import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { css } from '@emotion/react'
import { useIntl } from 'react-intl'
import { Link } from 'react-router-dom'

import {
  BORDER,
  BORDER_INTERACTIVE,
  BORDER_STRONG,
  CONTROL_BG,
  CONTROL_HOVER_BG,
  DANGER,
  EMPHASIS,
  EMPHASIS_HOVER,
  FOCUS_RING,
  OK,
  PAGE_BG,
  SUNKEN_BG,
  SURFACE_BG,
  TEXT,
  TEXT_FAINT,
  TEXT_MUTED,
  TEXT_ON_LIGHT,
  WARN,
} from '../theme'
import { ArrowDown, Check, Download, File as FileIcon, Link2, Play, User } from 'lucide-react'

import type { TorrentSnapshot } from '../torrent/client'
import type { SaveEntry } from '../torrent/save-file'
import type { LinkLanguages } from './embed-link'
import type { FileSelection } from './file-selection'
import { holdsFile, jobDownloadedBytes } from '../torrent/downloaded-ranges'
import {
  DownloadUnavailableError,
  isSaveCancelled,
  saveTorrentEntriesAsZipToDisk,
  saveTorrentFileToDisk,
} from '../torrent/save-file'
import { useDownloadTorrent } from '../torrent/use-download-torrent'
import { noPeersFound, noPeersLine } from '../torrent/no-peers'
import { unavailableFound, unavailableLine } from '../torrent/unavailable'
import { useEngineTransport, useReachability } from '../torrent/use-reachability'
import { useQuota } from '../torrent/use-quota'
import { vpnOffAvailable } from '../torrent/vpn-setting'
import { getHumanReadableByteString, getHumanReadableSpeed, writePercent } from '../utils/bytes'
import { VpnSwitch } from '../components/vpn-switch'
import { canOfferWatch, pickVideoFile } from '../torrent/watch'
import { magnetInfoHash, magnetName, sameInfoHash } from '../torrent/magnet'
import { saveSyncedTorrentFile } from '../torrent/torrent-file-sync'
import { Blocks } from '../components/blocks'
import { hint } from '../components/hint'
import { useReachable } from '../torrent/use-folder'
import { useThumbnail, useThumbnailGeneration } from '../torrent/use-thumbnails'
import { useControlled } from '../utils/use-controlled'
import { embedPath } from './embed-link'
import { resolveSelection } from './file-selection'
import { FileGlyph } from './file-glyph'
import { Route, linkParams, linkPath } from './path'

// a brand, the same in every language
const WORDMARK = 'Ripple'

// `header` padding-top: VpnSwitch has a margin-top of -3px in it, so 3px go on top of the cover's height.
// `.cta:disabled`: 0.55 keeps the label at 5.8:1, and the button is disabled for the whole of the metadata phase.
// `.glyph.poster` align-content: without `normal` the row shrinks to the picture's own height, which 100% then means.
// `.file input` accent-color: left out, a checked box takes the platform's accent, usually blue.
const style = css`
  height: 100%;
  overflow: auto;
  display: flex;
  flex-direction: column;
  background: ${PAGE_BG};
  color: ${TEXT};
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;

  a { text-decoration: none; }

  button {
    font-family: inherit;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, transform 120ms ease, box-shadow 120ms ease;
    &:active { transform: scale(0.98); }
    &:disabled { cursor: default; }
  }

  > header {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px 18px;
    padding: 10px 18px;
    background: ${SURFACE_BG};
    border-bottom: 1px solid ${BORDER};
  }

  .wordmark {
    font-size: 1.2rem;
    font-weight: 900;
    letter-spacing: 0.06em;
    color: ${TEXT};
    transition: opacity 120ms ease;

    &:hover { opacity: 0.75; }
  }

  > main {
    flex: 1;
    display: flex;
    padding: 24px 16px;
  }

  .card {
    width: 100%;
    max-width: 560px;
    margin: auto;
    padding: 26px 24px;
    border-radius: 8px;
    background: ${SURFACE_BG};
    border: 1px solid ${BORDER};
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .subject {
    display: flex;
    align-items: flex-start;
    gap: 14px;

    .glyph {
      flex: none;
      width: 44px;
      height: 44px;
      display: grid;
      place-items: center;
      border-radius: 6px;
      border: 1px solid ${BORDER};
      background: ${CONTROL_BG};
      color: ${TEXT};
      align-content: center;
      gap: 2px;

      svg { width: 22px; height: 22px; }
      .ext { font-size: 10px; font-weight: 600; line-height: 1; }
    }

    .glyph.poster {
      overflow: hidden;
      padding: 0;
      align-content: normal;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
    }

    .about {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .name {
      font-size: 1.05rem;
      font-weight: 600;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }

    .meta {
      color: ${TEXT_FAINT};
      font-size: 0.85rem;
      font-variant-numeric: tabular-nums;
    }
  }

  .cta {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    padding: 14px 20px;
    border: none;
    border-radius: 6px;
    background: ${EMPHASIS};
    color: ${TEXT_ON_LIGHT};
    font-size: 1rem;
    font-weight: 800;
    overflow-wrap: anywhere;

    span { min-width: 0; }
    svg { width: 18px; height: 18px; flex: none; }

    &:hover:not(:disabled) {
      background: ${EMPHASIS_HOVER};
      color: ${TEXT_ON_LIGHT};
    }

    &:disabled { opacity: 0.55; }
  }

  .watch {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    padding: 11px 20px;
    border: 1px solid ${BORDER_STRONG};
    border-radius: 6px;
    background: ${CONTROL_BG};
    color: ${TEXT};
    font-size: 0.9rem;
    font-weight: 700;
    text-decoration: none;
    text-align: center;
    overflow-wrap: anywhere;

    span { min-width: 0; }
    svg { width: 17px; height: 17px; flex: none; }

    &:hover { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_INTERACTIVE}; }
    &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 2px; }
  }

  .share {
    display: flex;
    gap: 8px;

    button {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 9px 12px;
      border: 1px solid ${BORDER};
      border-radius: 6px;
      background: ${CONTROL_BG};
      color: ${TEXT};
      font-size: 0.8rem;
      font-weight: 700;

      svg { width: 15px; height: 15px; flex: none; }
      span { text-align: center; }

      &:hover:not(:disabled) { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
      &:focus-visible { outline: 2px solid ${FOCUS_RING}; outline-offset: 2px; }
      &:disabled { opacity: 0.55; }
    }
  }

  .cancel, .allow {
    align-self: center;
    border: 1px solid ${BORDER};
    border-radius: 4px;
    background: ${CONTROL_BG};
    color: ${TEXT};
    padding: 6px 16px;
    font-size: 0.8rem;
    font-weight: 700;

    &:hover { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
  }

  .progress {
    display: flex;
    flex-direction: column;
    gap: 8px;

    .bar {
      height: 6px;
      border-radius: 2px;
      background: ${SUNKEN_BG};
      overflow: hidden;

      .fill {
        height: 100%;
        border-radius: 2px;
        background: ${EMPHASIS};
        transition: width 300ms ease;
      }
    }

    .line {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      font-variant-numeric: tabular-nums;
    }
  }

  .swarm {
    display: flex;
    gap: 18px;
    color: ${TEXT_FAINT};
    font-size: 0.8rem;
    font-variant-numeric: tabular-nums;

    /* side by side from the middle outwards, or both would move at each figure, twice a second */
    .item { flex: 1; display: flex; align-items: center; gap: 5px; }
    .item:first-of-type { justify-content: flex-end; }
    svg { width: 14px; height: 14px; }
  }

  .note {
    color: ${TEXT_FAINT};
    font-size: 0.8rem;
    line-height: 1.6;
    text-align: center;

    a { color: ${TEXT}; text-decoration: underline; }
  }

  .failure {
    color: ${DANGER};
    font-size: 0.85rem;
    line-height: 1.6;
    text-align: center;
    overflow-wrap: anywhere;
  }

  .warning {
    color: ${WARN};
    font-size: 0.85rem;
    line-height: 1.6;
    text-align: center;
    overflow-wrap: anywhere;
  }

  .done {
    color: ${OK};
    font-size: 0.85rem;
    font-weight: 600;
    text-align: center;
  }

  .files {
    border-top: 1px solid ${BORDER};
    padding-top: 4px;

    summary {
      cursor: pointer;
      color: ${TEXT_MUTED};
      font-size: 0.8rem;
      user-select: none;
      padding: 8px 0;
      transition: color 120ms ease;
      &:hover { color: ${TEXT}; }
    }

    .bulk {
      display: flex;
      align-items: center;
      gap: 8px;
      padding-bottom: 8px;

      button {
        border: 1px solid ${BORDER};
        border-radius: 4px;
        background: ${CONTROL_BG};
        color: ${TEXT};
        padding: 3px 10px;
        font-size: 0.75rem;

        &:hover:not(:disabled) { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
        &:disabled { opacity: 0.5; }
      }
    }

    .list {
      max-height: 220px;
      overflow-y: auto;
      padding-inline-end: 8px;
    }

    .file {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 12px;
      padding: 7px 0;
      border-top: 1px solid ${BORDER};
      font-size: 0.8rem;

      .pick {
        flex: 1;
        display: flex;
        align-items: center;
        gap: 10px;
        cursor: pointer;
      }

      input {
        accent-color: ${EMPHASIS};
        flex: none;
        margin: 0;
      }

      .name {
        flex: 1;
        min-width: 80px;
        overflow-wrap: anywhere;
        color: ${TEXT_MUTED};
      }

      &.off .name { color: ${TEXT_FAINT}; text-decoration: line-through; }

      .tail {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        align-items: center;
        gap: 4px 12px;
        margin-inline-start: auto;
      }

      .size {
        flex: none;
        color: ${TEXT_FAINT};
        font-variant-numeric: tabular-nums;
      }

      .mark {
        flex: none;
        display: flex;
        align-items: center;
        gap: 4px;
        font-size: 0.72rem;
        font-weight: 700;
        color: ${TEXT_FAINT};

        svg { width: 12px; height: 12px; }
      }

      .mark.saved { color: ${OK}; }

      button {
        flex: none;
        border: 1px solid ${BORDER};
        border-radius: 4px;
        background: ${CONTROL_BG};
        color: ${TEXT};
        padding: 4px 12px;
        font-size: 0.75rem;

        &:hover:not(:disabled) { background: ${CONTROL_HOVER_BG}; border-color: ${BORDER_STRONG}; }
        &:disabled { opacity: 0.5; }
      }
    }
  }
`

/** How long a link opened as its own page waits, once its files are in, before it starts the save itself. */
const START_BY_ITSELF_MS = 2_000
/** Per link, not per mount: going to the library and back mounts the page again, on the same link. */
const startedLinks = new Set<string>()
/**
 * The links whose save ended in this tab, saved, cancelled or failed: an update reloads an open page and a browser
 * restores its tabs, and neither may save the same film again. A save cut off that way is not among them.
 */
const ENDED_SAVES_KEY = 'ripple:ended-saves'
const endedSaves = (): string[] => {
  try { return JSON.parse(sessionStorage.getItem(ENDED_SAVES_KEY) ?? '[]') as string[] } catch { return [] }
}
const saveEnded = (link: string) => {
  try { sessionStorage.setItem(ENDED_SAVES_KEY, JSON.stringify([...new Set([...endedSaves(), link])])) } catch { /* blocked or full */ }
}

const framedByAnotherOrigin = (): boolean => {
  if (typeof window === 'undefined') return false
  const top = window.top
  if (!top || top === window.self) return false
  try {
    void top.location.origin
    return false
  } catch {
    return true
  }
}

/** `total` is the job's own size, not the selection's: one file of a pack would otherwise report against the whole pack. */
type Job = {
  fraction: number
  label: string
  total: number
  indices: number[]
} | null

type Props = {
  magnet: string | undefined
  selection: FileSelection
  linked: LinkLanguages
  link: string
}

const allChosenHeld = (snap: TorrentSnapshot | null, chosen: readonly { index: number }[]): boolean =>
  chosen.length > 0 && chosen.every((entry) => holdsFile(snap, entry.index))

const DownloadPage = ({ magnet, selection, linked, link }: Props) => {
  const intl = useIntl()
  const { client, snapshot, handle, viewer, claim, release, engineError, storageFull, unreadable, removed } = useDownloadTorrent(magnet)
  const reachable = useReachability()
  const transport = useEngineTransport()
  const quota = useQuota(vpnOffAvailable())

  const [job, setJob] = useState<Job>(null)
  const [failure, setFailure] = useState<string | null>(null)
  /** A file's name, or how many files went into the zip. */
  const [finished, setFinished] = useState<string | number | null>(null)
  const [saved, setSaved] = useState<ReadonlySet<number>>(() => new Set())
  const abortRef = useRef<AbortController | null>(null)
  // An export aborted on unmount settles a turn later, when the hook has already handed every claim back: a claim made then
  // would leave a viewer nothing removes, and a torrent the storage budget can never evict
  const mounted = useRef(true)

  const files = snapshot?.files?.files
  const indices = useMemo(() => resolveSelection(selection, files?.length ?? 0), [selection, files?.length])

  // Pad files are zeroes a v2 or hybrid torrent inserts to put the next file on a piece boundary, so they are never offered.
  // Every entry keeps the ENGINE's own index.
  const offered: SaveEntry[] = useMemo(
    () => (files
      ? indices
        .filter((index) => !files[index]!.pad)
        .map((index) => ({ index, path: files[index]!.path, size: files[index]!.size }))
      : []),
    [files, indices],
  )

  // Null for all of them: the file list arrives from the swarm after this state is made, so a filled set would stay empty
  const [picked, setPicked] = useState<ReadonlySet<number> | null>(null)

  const entries: SaveEntry[] = useMemo(
    () => (picked ? offered.filter((entry) => picked.has(entry.index)) : offered),
    [offered, picked],
  )

  const { reachable: filesReachable, ask } = useReachable(snapshot, entries)

  const isPicked = (index: number) => !picked || picked.has(index)

  // `entries` is rebuilt on every engine broadcast, once or twice a second. This changes only when the selection does.
  const chosenKey = entries.map((entry) => entry.index).join(',')
  const chosenIndices = useMemo(() => (chosenKey ? chosenKey.split(',').map(Number) : []), [chosenKey])
  // read from a click handler and from a job that outlives it, where the closure's copy is stale
  const chosenRef = useRef<number[]>(chosenIndices)
  chosenRef.current = chosenIndices

  // In ENGINE file indices, never positions in this list, which leaves out pads and what the link did not name: a position
  // would save the wrong episodes under the right names
  const toggle = useCallback((index: number) => {
    setPicked((was) => {
      const next = new Set(was ?? offered.map((entry) => entry.index))
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [offered])
  // null rather than a filled set, so a torrent that gains a file keeps meaning "all"
  const pickAll = useCallback(() => setPicked(null), [])
  const pickNone = useCallback(() => setPicked(new Set<number>()), [])
  const totalBytes = entries.reduce((n, e) => n + e.size, 0)

  // `||` rather than `??`: a path of "" or "/x" splits to an empty string, which would head the card with nothing
  const torrentName = useMemo(() => {
    const fromMagnet = magnet ? magnetName(magnet) : undefined
    const fromFiles = files?.[0]?.path.split('/')[0]
    return fromMagnet || fromFiles || intl.formatMessage({ id: 'this torrent', defaultMessage: 'this torrent' })
  }, [magnet, files, intl])

  const single = entries.length === 1 ? entries[0]! : null
  // From the link and not the ticks, so the card's heading does not change as boxes are ticked
  const subject = offered.length === 1 ? offered[0]! : null

  const infoHash = useMemo(() => (magnet ? magnetInfoHash(magnet) ?? undefined : undefined), [magnet])

  /*
   * `ephemeral` tells this page's own cache entry from a torrent the person put in their library. A plan rewrites the
   * entry's file selection, and nothing in the app shows or restores it, so only the page's own entry is ever planned.
   * `firstLast` is sent back unchanged, since whatever a plan leaves out is cleared.
   */
  const [known, setKnown] = useState<{ ephemeral: boolean, firstLast: boolean } | null>(null)
  useEffect(() => {
    if (!infoHash) return
    return client.onList((list) => {
      const found = list.find((persisted) => sameInfoHash(persisted.infoHash, infoHash))
      const next = found ? { ephemeral: found.ephemeral === true, firstLast: found.firstLast === true } : null
      setKnown((was) => (
        was && next && was.ephemeral === next.ephemeral && was.firstLast === next.firstLast ? was : next
      ))
    })
  }, [client, infoHash])

  // Through a ref, since a job outlives the render that started it: a torrent the person adds to their library while an
  // export runs must not be narrowed by the plan written at its end
  const knownRef = useRef(known)
  knownRef.current = known
  const snapshotRef = useRef(snapshot)
  useEffect(() => { snapshotRef.current = snapshot })

  const contentCount = files ? files.reduce((n, file) => n + (file.pad ? 0 : 1), 0) : 0

  /*
   * What the torrent is left wanting once nothing claims bytes. While an export runs, its claim rewrites the whole priority
   * map on every chunk, so a plan cannot narrow it. Not sent on every tick of a checkbox: a plan is also a write to the
   * shared library entry, and through that an upload of the library to the account.
   */
  const plan = useCallback((also: number[] = []) => {
    const owned = knownRef.current
    if (handle == null || !contentCount || !owned?.ephemeral) return
    const wanted = [...new Set([...chosenRef.current, ...also])].sort((a, b) => a - b)
    // libtorrent accepts an empty plan and stops the torrent dead, reporting it as finished at 0 per cent
    if (!wanted.length) return
    client.setPlan(handle, {
      // absent means "no selection", which holds for a file the torrent gains later
      wanted: wanted.length >= contentCount ? undefined : wanted,
      firstLast: owned.firstLast,
    })
  }, [client, handle, contentCount])

  /*
   * Only the files this link asked for may supply the picture: `pickThumbnailSource` prefers a cover image over a video, and
   * one that is never fetched would be considered again on every state tick. Generating reads only bytes already on the
   * device, so mounting this starts no transfer, and a fresh embed usually keeps the glyph: a video needs 512 KiB of
   * contiguous head with a header libav can read, which a file whose moov sits at the end does not have.
   */
  const eligible = useMemo(() => {
    const wanted = new Set(chosenIndices)
    return (index: number) => wanted.has(index)
  }, [chosenIndices])

  useThumbnailGeneration(client, infoHash, eligible)
  const poster = useThumbnail(infoHash)

  const [share, setShare] = useState<string | null>(null)
  const [savingTorrent, setSavingTorrent] = useState(false)
  const shareTimer = useRef<number | undefined>(undefined)
  const say = useCallback((message: string) => {
    setShare(message)
    window.clearTimeout(shareTimer.current)
    shareTimer.current = window.setTimeout(() => setShare(null), 4_000)
  }, [])
  useEffect(() => () => window.clearTimeout(shareTimer.current), [])

  const copyMagnet = useCallback(() => {
    if (!magnet) return
    // a cross-origin frame can be refused the clipboard outright
    navigator.clipboard.writeText(magnet)
      .then(() => say(intl.formatMessage({ id: 'Magnet copied', defaultMessage: 'Magnet copied' })))
      .catch(() => say(intl.formatMessage({ id: 'Could not copy the magnet', defaultMessage: 'Could not copy the magnet' })))
  }, [magnet, say, intl])

  // The kept .torrent, else the account's, else one rebuilt from the resume blob, the only place libtorrent writes the info
  // dictionary to (`save_info_dict`). None of it touches torrent storage.
  const onSaveTorrentFile = useCallback(() => {
    if (!magnet || !infoHash || savingTorrent) return
    setSavingTorrent(true)
    void saveSyncedTorrentFile({ infoHash, magnet, name: torrentName, flush: () => client.flushResume() })
      .then((result) => say(
        result === 'saved' ? intl.formatMessage({ id: 'Saved the .torrent', defaultMessage: 'Saved the .torrent' })
          : result === 'no-metadata' ? intl.formatMessage({ id: 'The metadata has not arrived yet', defaultMessage: 'The metadata has not arrived yet' })
            : intl.formatMessage({ id: 'The .torrent could not be built', defaultMessage: 'The .torrent could not be built' }),
      ))
      .finally(() => setSavingTorrent(false))
  }, [magnet, infoHash, savingTorrent, client, torrentName, say, intl])

  /*
   * Among the files the LINK named, not the ticked ones: a box unticked to keep a file out of an archive should not take away
   * the way to play it. `pickVideoFile` gives a position in the array it is handed, not an engine index.
   */
  const watchable = useMemo(() => {
    if (!files || !offered.length) return null
    const named = offered.map((entry) => ({ name: entry.path, size: entry.size }))
    if (!canOfferWatch(named)) return null
    const chosen = offered[pickVideoFile(named)]
    return chosen ?? null
  }, [files, offered])

  const watchHere = useMemo(() => {
    if (!magnet || !watchable) return null
    return embedPath({ magnet, mode: 'watch', fileIndex: watchable.index, ...linked })
  }, [magnet, watchable, linked])

  const leaf = (path: string) => path.split('/').pop() || path
  const watchLabel = watchable && offered.length > 1
    ? intl.formatMessage({ id: 'Watch {name}#a file', defaultMessage: 'Watch {name}', description: 'a file' }, { name: leaf(watchable.path) })
    : intl.formatMessage({ id: 'Watch', defaultMessage: 'Watch' })

  const subjectName = subject ? leaf(subject.path) : torrentName
  const framed = useMemo(framedByAnotherOrigin, [])
  const openHere = typeof window === 'undefined'
    ? null
    : window.location.origin + linkPath(Route.DOWNLOAD, linkParams(window.location))

  const start = useCallback((chosen: SaveEntry[], label: string, streamOnly = false) => {
    // Straight from the click, with nothing awaited before it: the service worker handshake and the save picker both spend
    // the gesture's transient activation, and an await here loses it
    if (handle == null || !chosen.length || abortRef.current) return
    // a torrent paused in the library refuses reads for bytes not on disk
    if (snapshotRef.current?.userPaused && !allChosenHeld(snapshotRef.current, chosen)) {
      client.resume(handle)
    }
    // The claim starts the transfer now: the first read is behind a sink handshake that can take seconds. The plan goes first,
    // for what is left wanted if this page closes halfway, and names this job's files too, since a row's own button can
    // take a file nobody ticked.
    plan(chosen.map((file) => file.index))
    claim(chosen.map((file) => file.index))
    const controller = new AbortController()
    abortRef.current = controller
    setFailure(null)
    setFinished(null)
    setJob({ fraction: 0, label, total: chosen.reduce((n, e) => n + e.size, 0), indices: chosen.map((e) => e.index) })

    const options = { viewer, signal: controller.signal, streamOnly }
    const onProgress = (fraction: number) => setJob((j) => (j ? { ...j, fraction } : j))
    const only = chosen.length === 1 ? chosen[0]! : null

    const run = only
      ? saveTorrentFileToDisk(client, handle, only.index, only.path, only.size, onProgress, options)
      : saveTorrentEntriesAsZipToDisk(client, handle, torrentName, chosen, onProgress, options)

    run
      .then(() => {
        setFinished(only ? leaf(only.path) : chosen.length)
        setSaved((was) => new Set([...was, ...chosen.map((file) => file.index)]))
      })
      .catch((error: unknown) => {
        if (isSaveCancelled(error)) return
        const reason = (error as Error)?.message
        setFailure(
          error instanceof DownloadUnavailableError
            ? error.message
            : reason == null
              ? intl.formatMessage({ id: 'The download stopped: unknown error', defaultMessage: 'The download stopped: unknown error' })
              : intl.formatMessage({ id: 'The download stopped: {reason}', defaultMessage: 'The download stopped: {reason}' }, { reason }),
        )
      })
      .finally(() => {
        abortRef.current = null
        saveEnded(link)
        setJob(null)
        if (!mounted.current) return
        // A claim outlives the export that made it: without the release a CANCELLED download goes on into browser storage until
        // the tab closes, and the engine never writes the plan. The plan is sent again since the ticks may have moved.
        plan()
        release()
      })
  }, [client, handle, viewer, claim, release, plan, torrentName, intl, link])

  const cancel = () => abortRef.current?.abort(Object.assign(new Error('cancelled'), { name: 'AbortError' }))

  // An ephemeral torrent with no viewers is paused, so an export left running after unmount would wait for ever on its reads
  useEffect(() => () => { mounted.current = false; cancel() }, [])

  // The handle is a session-local number that the next session gives to another torrent, so an export that went on reading
  // across a reset would take that torrent's bytes
  useEffect(() => client.onEngineReset(() => {
    if (!abortRef.current) return
    cancel()
    setFailure(intl.formatMessage({ id: 'The download stopped. Start it again.', defaultMessage: 'The download stopped. Start it again.' }))
  }), [client, intl])

  const status = (unreadable ? intl.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) : null)
    ?? engineError
    // a save the removal cut off says so itself
    ?? (removed && !failure ? intl.formatMessage({ id: 'Torrent removed', defaultMessage: 'Torrent removed' }) : null)
    ?? (storageFull
      ? intl.formatMessage({ id: 'Out of storage space. Remove a download in Ripple to free room.', defaultMessage: 'Out of storage space. Remove a download in Ripple to free room.' })
      : null)

  const peers = snapshot?.status?.numPeers ?? 0
  const rate = snapshot?.displayDownloadRate ?? 0

  const busy = job !== null
  const inJob = useMemo(() => new Set(job?.indices), [job?.indices])
  const doneBytes = job ? jobDownloadedBytes(snapshot, job.indices, job.fraction * job.total, job.total) : 0
  const progress = job
    ? (job.total > 0 ? Math.min(1, doneBytes / job.total) : job.fraction)
    : 0
  const percent = Math.floor(progress * 100 + 1e-9)
  const ready = Boolean(files) && entries.length > 0 && handle != null && filesReachable
  // Not `ready`, so a row's button works with every box unticked
  const listReady = Boolean(files) && handle != null && filesReachable
  const downloading = intl.formatMessage({ id: 'Downloading', defaultMessage: 'Downloading' })

  /*
   * A link opened as its own page starts the save itself, when the service worker can hand it to the browser's downloads:
   * the picker and the in-memory save need a click. Once per link, in this document (`startedLinks`) and in this tab once
   * it ended (`endedSaves`). The entries are read through a ref: every engine broadcast rebuilds them, and as a dependency
   * they would restart the wait each time.
   */
  const ownPage = typeof window !== 'undefined' && window.top === window.self
  const controlled = useControlled()
  const entriesRef = useRef(entries)
  useEffect(() => { entriesRef.current = entries })
  useEffect(() => {
    if (busy) startedLinks.add(link)
    if (!ready || !ownPage || !controlled || startedLinks.has(link) || endedSaves().includes(link)) return
    const timer = window.setTimeout(() => {
      startedLinks.add(link)
      start(entriesRef.current, downloading, true)
    }, START_BY_ITSELF_MS)
    return () => window.clearTimeout(timer)
  }, [busy, ready, ownPage, controlled, start, downloading, link])

  const label = unreadable || removed
    ? intl.formatMessage({ id: 'Nothing to download', defaultMessage: 'Nothing to download' })
    : !files
      ? intl.formatMessage({ id: 'Loading torrent…', defaultMessage: 'Loading torrent…' })
      : busy
        ? job.label
        : offered.length === 0
          ? intl.formatMessage({ id: 'No matching files', defaultMessage: 'No matching files' })
          : entries.length === 0
            ? intl.formatMessage({ id: 'Select at least one file', defaultMessage: 'Select at least one file' })
            : single
              ? intl.formatMessage({ id: 'Download#verb', defaultMessage: 'Download', description: 'verb' })
              : intl.formatMessage({
                id: '{count, plural, one {Download {count} file as .zip} other {Download {count} files as .zip}}',
                defaultMessage: '{count, plural, one {Download {count} file as .zip} other {Download {count} files as .zip}}',
              }, { count: entries.length })

  const activeTarget = job ? job.indices.map((index) => ({ index })) : entries
  const unavailable = !status && !failure && finished === null && activeTarget.length > 0 && !allChosenHeld(snapshot, activeTarget) && unavailableFound(snapshot)

  return (
    <div css={style}>
      <header>
        {/* framed, in a new tab: in place, the whole library would replace the card inside the embedder's layout */}
        <Link className="wordmark" to="/" target={framed ? '_blank' : undefined} rel={framed ? 'noreferrer' : undefined}>
          {WORDMARK}
        </Link>
        <VpnSwitch reachable={reachable} transport={transport} quota={quota}/>
      </header>

      <main>
        <div className="card">
          <div className="subject">
            <div className={'glyph' + (poster ? ' poster' : '')}>
              {poster
                ? <img src={poster} alt="" />
                : <FileGlyph name={torrentName} files={files && offered.map((entry) => ({ name: entry.path }))}/>}
            </div>
            <div className="about">
              <div className="name" dir="auto">{subjectName}</div>
              {/* two empty cases: the link names files this torrent does not have, or nothing is ticked here */}
              <div className="meta">
                {offered.length === 0
                  ? files
                    ? intl.formatMessage({ id: 'None of the requested files are in this torrent', defaultMessage: 'None of the requested files are in this torrent' })
                    : unreadable ? null : intl.formatMessage({ id: 'Reading the torrent from the network', defaultMessage: 'Reading the torrent from the network' })
                  : entries.length === 0
                    ? intl.formatMessage({ id: 'Nothing selected', defaultMessage: 'Nothing selected' })
                    : single
                      ? getHumanReadableByteString(totalBytes)
                      : intl.formatMessage({
                        id: '{count, plural, one {{size} · {count} file} other {{size} · {count} files}}',
                        defaultMessage: '{count, plural, one {{size} · {count} file} other {{size} · {count} files}}',
                      }, { size: getHumanReadableByteString(totalBytes), count: entries.length })}
              </div>
            </div>
          </div>

          <button className="cta" onClick={() => start(entries, downloading)} disabled={!ready || busy}>
            {!busy && <Download />}
            <span>{label}</span>
          </button>

          {/* not during a download, where the two would compete for the same bytes */}
          {watchHere && !busy && (
            <Link className="watch" to={watchHere}>
              <Play />
              <span>{watchLabel}</span>
            </Link>
          )}

          {/* before the metadata too: copying a link never needs the swarm */}
          {!unreadable && (
            <div className="share">
              <button type="button" onClick={copyMagnet} {...hint(intl.formatMessage({ id: 'Copy this torrent\'s magnet link', defaultMessage: 'Copy this torrent\'s magnet link' }))}>
                <Link2 />
                <span>{intl.formatMessage({ id: 'Copy magnet', defaultMessage: 'Copy magnet' })}</span>
              </button>
              <button
                type="button"
                onClick={onSaveTorrentFile}
                disabled={savingTorrent || !infoHash}
                {...hint(intl.formatMessage({ id: 'Save the .torrent file for this torrent', defaultMessage: 'Save the .torrent file for this torrent' }))}
              >
                <FileIcon />
                <span>
                  {savingTorrent
                    ? intl.formatMessage({ id: 'Building…', defaultMessage: 'Building…' })
                    : intl.formatMessage({ id: 'Save .torrent', defaultMessage: 'Save .torrent' })}
                </span>
              </button>
            </div>
          )}
          {share && <div className="note" data-testid="share-note">{share}</div>}

          {busy && (
            <div className="progress">
              <div className="bar"><div className="fill" style={{ width: `${percent}%` }} /></div>
              <div className="line">
                <span>{writePercent(percent / 100)}</span>
                <span>
                  {intl.formatMessage({ id: '{done} of {total}', defaultMessage: '{done} of {total}' }, {
                    done: getHumanReadableByteString(doneBytes),
                    total: getHumanReadableByteString(job.total),
                  })}
                </span>
              </div>
            </div>
          )}

          {busy && <button className="cancel" onClick={cancel}>{intl.formatMessage({ id: 'Cancel', defaultMessage: 'Cancel' })}</button>}

          {status && <div className="failure">{status}</div>}
          {!status && ask && (
            <>
              <div className="warning" role="status">{intl.formatMessage({ id: 'Waiting for access to {folder}', defaultMessage: 'Waiting for access to {folder}' }, { folder: ask.name })}</div>
              <button className="allow" type="button" onClick={ask.allow}>{intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name: ask.name })}</button>
            </>
          )}
          {failure && <div className="failure">{failure}</div>}
          {unavailable && <div className="warning" role="status">{unavailableLine()}</div>}
          {!status && !unavailable && noPeersFound(snapshot) && <div className="note" role="status">{noPeersLine(transport)}</div>}
          {finished !== null && (
            <div className="done">
              {typeof finished === 'string'
                ? intl.formatMessage({ id: 'Saved {name}', defaultMessage: 'Saved {name}' }, { name: finished })
                : intl.formatMessage({
                  id: '{count, plural, one {Saved {count} file} other {Saved {count} files}}',
                  defaultMessage: '{count, plural, one {Saved {count} file} other {Saved {count} files}}',
                }, { count: finished })}
            </div>
          )}

          {/* only while a job runs: "0 peers, 0 B/s" under a button nobody pressed reads as a broken page */}
          {busy && !status && (
            <div className="swarm" data-testid="swarm">
              <span className="item">
                <User />
                {intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count: peers })}
              </span>
              <span className="item"><ArrowDown />{getHumanReadableSpeed(rate, true)}</span>
            </div>
          )}

          {/* open, so the choice the page asks for is not hidden behind its summary */}
          {offered.length > 1 && (
            <details className="files" open>
              <summary>
                {entries.length === offered.length
                  ? intl.formatMessage({ id: '{count, plural, one {{count} file} other {{count} files}}', defaultMessage: '{count, plural, one {{count} file} other {{count} files}}' }, { count: offered.length })
                  : intl.formatMessage({
                    id: '{count, plural, one {{picked} of {count} files} other {{picked} of {count} files}}',
                    defaultMessage: '{count, plural, one {{picked} of {count} files} other {{picked} of {count} files}}',
                  }, { picked: entries.length, count: offered.length })}
              </summary>
              <div className="bulk">
                <button type="button" onClick={pickAll} disabled={entries.length === offered.length}>
                  {intl.formatMessage({ id: 'Select all', defaultMessage: 'Select all' })}
                </button>
                <button type="button" onClick={pickNone} disabled={entries.length === 0}>
                  {intl.formatMessage({ id: 'Select none', defaultMessage: 'Select none' })}
                </button>
              </div>
              <div className="list">
                <Blocks items={offered}>{(file) => {
                  const on = isPicked(file.index)
                  const running = inJob.has(file.index)
                  return (
                    <div className={on ? 'file' : 'file off'} key={file.index}>
                      {/* the row's Download button stays outside the label, or pressing it would toggle the tick as well */}
                      <label className="pick">
                        <input type="checkbox" checked={on} onChange={() => toggle(file.index)}/>
                        <span className="name" dir="auto">{leaf(file.path)}</span>
                      </label>
                      <span className="tail">
                        <span className="size">{getHumanReadableByteString(file.size)}</span>
                        {running
                          ? <span className="mark">{intl.formatMessage({ id: 'Downloading', defaultMessage: 'Downloading' })}</span>
                          : saved.has(file.index) && <span className="mark saved"><Check/>{intl.formatMessage({ id: 'Saved', defaultMessage: 'Saved' })}</span>}
                        {/* One at a time: two exports share this page's single claim, and would re-anchor it away from each
                            other on every chunk. The visible word stays in the accessible name, so "click Download" reaches it by voice. */}
                        <button
                          aria-label={intl.formatMessage({ id: 'Download {name}#a file', defaultMessage: 'Download {name}', description: 'a file' }, { name: leaf(file.path) })}
                          onClick={() => start([file], intl.formatMessage({ id: 'Downloading {name}', defaultMessage: 'Downloading {name}' }, { name: leaf(file.path) }))}
                          disabled={!listReady || busy}
                        >
                          {intl.formatMessage({ id: 'Download#verb', defaultMessage: 'Download', description: 'verb' })}
                        </button>
                      </span>
                    </div>
                  )
                }}</Blocks>
              </div>
            </details>
          )}

          {/* A framed page cannot know whether its embedder granted `allow-downloads`, and a refusal is silent: no event fires and
              nothing throws. So the way out is always offered. */}
          {framed && openHere && !unreadable && (
            <div className="note">
              {intl.formatMessage({ id: 'Download not starting? <link>Open this page in Ripple</link>.', defaultMessage: 'Download not starting? <link>Open this page in Ripple</link>.' }, {
                link: (text) => <a href={openHere} target="_blank" rel="noreferrer">{text}</a>,
              })}
            </div>
          )}
        </div>
      </main>
    </div>
  )
}

export default DownloadPage
