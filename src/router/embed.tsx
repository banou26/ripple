import type { MediaPlayerLocalOptions, MediaPlayerSource } from '@banou/media-player'
import type { ReactNode } from 'react'
import type { LinkLanguages } from './embed-link'
import type { EmbedMode } from './file-selection'

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { css } from '@emotion/react'
import { defineMessage, useIntl } from 'react-intl'
import { useLocation, useNavigate } from 'react-router-dom'
import { Activity, ArrowDown, ArrowUp, Cast, Download, ExternalLink, Info, Shield, ShieldOff, Users } from 'lucide-react'
import { MediaPlayer } from '@banou/media-player'
import normalizerWorkletUrl from '@banou/media-player/volume-normalizer-worklet.js?no-inline&url'

import { EMPHASIS, PAGE_BG, TEXT, VIDEO_SCRIM, VIDEO_TEXT_SHADOW, WARN } from '../theme'
import { getHumanReadableByteString, getHumanReadableSpeed } from '../utils/bytes'
import { isFramed } from '../utils/framed'
import { isRightToLeft, latinDigits, readPickedLanguage } from '../i18n'
import { downloadedByteRanges, downloadedFileBytes } from '../torrent/downloaded-ranges'
import { magnetInfoHash } from '../torrent/magnet'
import { snapshotState } from '../torrent/use-torrents'
import { useReachable } from '../torrent/use-folder'
import { usePlayerTorrent } from '../torrent/use-player-torrent'
import { noPeersFound, noPeersLine } from '../torrent/no-peers'
import { unavailableFound, unavailableLine } from '../torrent/unavailable'
import { usePrepare } from '../torrent/use-prepare'
import { useEngineTransport, useReachability } from '../torrent/use-reachability'
import { useQuota } from '../torrent/use-quota'
import { vpnOffAvailable } from '../torrent/vpn-setting'
import { useGiveToRipple } from '../torrent/use-handover'
import { vpnLabels } from '../torrent/vpn-status'
import { QuotaOffer } from '../components/quota-offer'
import { TooltipDisplay } from '../components/tooltip-display'
import { VpnWarning, useVpnSwitch, wordRoom } from '../components/vpn-switch'
import { setPlayerSlot } from '../plugins/player-slot'
import DownloadPage from './download'
import { browserLanguage, embedPath, linkAnime, linkLanguages } from './embed-link'
import { tellPicked, useEmbedder } from './embedder'
import { parseFileSelection } from './file-selection'
import { decodeMagnetParam, encodeMagnetParam } from './magnet-codec'
import { normalizeVolumeSaved } from './normalize-volume'
import { OwnPlayer } from './own-player'
import { prefersBuiltInPlayer } from './player-choice'
import { keepPlayerVolume } from './player-volume'
import { useRemotePlayback } from './remote-playback'
import { usePlayingTitle } from './playing-title'
import { OFF, savedLanguages, startLanguages, type TrackLanguages } from './track-languages'
import { Route, getRoutePath, linkParams, linkPath } from './path'
import { onSettingApplied, setSetting } from '../torrent/settings-sync'
import { useRippleCadence } from '../cadence'
import { STATE_LABEL } from './torrent-format'

const playerStyle = css`
  &[data-widget] { position: relative; }
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: ${PAGE_BG};
`

// Drawn here rather than through the player's `title`, which sits in a layer of its own and would run under the readouts: in
// one flex row the filename gives way to the numbers. Sized in the player's unit, since `rem` belongs to the embedding page,
// and styled on the row itself, since a Document Picture-in-Picture window takes the player out of the box around it.
//
// padding: longhands per breakpoint, as a shorthand in a media query is hoisted after the rule above it and drops the
// safe-area inset. The bottom one is the room the background's gradient needs to reach transparent.
// background: the only scrim here, since the player hangs its own on the `title` it is not given.
// --ripple-gap: with 12px gaps a 360px row cut "10.4 MB/s", and a 480px one cut Turkish's "10,4 MB/sn" (DejaVu Sans, 2026-11-03).
// .torrent-report: the status line wraps UNDER the readouts, as "Loading metadata…" alone is 121px in DejaVu Sans (2026-10-30).
// .player-links gap: 16px at least, since each link overhangs its glyph by 8px a side.
// .player-links .item.link: 40px is border-box under the player's reset, and the negative margin keeps the row from growing.
// .media-information > [data-tooltip-id]: TooltipDisplay's wrappers are the flex children, so shrink rules on .item do
// nothing. Every level needs its min-width, and 24px keeps a folded readout from shrinking under its own icon.
// upload-speed: from 360 to 412px it cut the peer count and both speeds, so it shows from 480px.
// .item.state and .item.count words: shown from 560px they cut both speeds in six languages (DejaVu Sans, 2026-11-15).
// .item.vpn word: from 768px "VPN Reconnecting" cut both speeds by 13px in English and 90px in Portuguese (2026-11-03).
const overlayStyle = css`
  position: absolute;
  top: 0;
  inset-inline: 0;
  padding-top: calc(calc(1.2 * var(--mp-unit)) + env(safe-area-inset-top, 0px));
  padding-bottom: calc(3.6 * var(--mp-unit));
  padding-left: calc(calc(1.6 * var(--mp-unit)) + env(safe-area-inset-left, 0px));
  padding-right: calc(calc(1.6 * var(--mp-unit)) + env(safe-area-inset-right, 0px));
  @media (min-width: 768px) {
    padding-top: calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-top, 0px));
    padding-bottom: calc(6 * var(--mp-unit));
    padding-left: calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-left, 0px));
    padding-right: calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-right, 0px));
  }

  display: flex;
  align-items: center;
  --ripple-gap: calc(0.8 * var(--mp-unit));
  @media (min-width: 560px) {
    --ripple-gap: calc(1.2 * var(--mp-unit));
  }
  gap: var(--ripple-gap);

  font-weight: 400;
  font-size: calc(1.2 * var(--mp-unit));
  line-height: calc(1.7 * var(--mp-unit));
  @media (min-width: 960px) {
    font-size: calc(1.4 * var(--mp-unit));
    line-height: calc(2 * var(--mp-unit));
  }
  text-shadow: 0 0 4px ${VIDEO_TEXT_SHADOW};
  color: ${TEXT};
  white-space: nowrap;

  background: ${VIDEO_SCRIM};

  .file-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;

    font-weight: 500;
    font-size: calc(1.6 * var(--mp-unit));
    line-height: calc(1.9 * var(--mp-unit));
    @media (min-width: 960px) {
      font-size: calc(1.8 * var(--mp-unit));
      line-height: calc(2.2 * var(--mp-unit));
    }
  }

  .downloaded {
    display: none;
    @media (min-width: 560px) {
      display: block;
    }
  }

  .loading-information :is(a, button) {
    pointer-events: auto;
    color: inherit;
  }

  .loading-information button {
    padding: 0;
    border: none;
    background: none;
    font: inherit;
    text-align: inherit;
    text-decoration: underline;

    &:focus-visible {
      outline: 2px solid ${TEXT};
      outline-offset: 2px;
    }
  }

  .loading-information {
    min-width: 0;
    white-space: normal;

    &.unavailable { color: ${WARN}; }
  }

  [data-tooltip-id='window-note'] {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 4px;

    &:focus-visible {
      outline: 2px solid ${TEXT};
      outline-offset: 2px;
    }

    svg {
      flex-shrink: 0;
    }
  }

  .torrent-report {
    min-width: 0;
    display: flex;
    flex-wrap: wrap-reverse;
    justify-content: flex-end;
    align-items: center;
    column-gap: var(--ripple-gap);
  }

  .player-links {
    flex: none;
    align-self: flex-start;
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: max(16px, calc(2.4 * var(--mp-unit, 8px)));

    .item.link {
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 40px;
      min-height: 40px;
      background: transparent;
      border: 0;
      font: inherit;
      color: inherit;
      text-decoration: none;
      cursor: pointer;

      padding: 8px;
      margin: -8px;
      border-radius: 4px;
      transition: background-color 120ms ease;

      &:hover,
      &:focus-visible {
        background-color: rgba(255, 255, 255, 0.16);
      }

      &:focus-visible {
        outline: 2px solid ${TEXT};
        outline-offset: 2px;
      }

      &[data-state='connecting'],
      &[data-state='connected'] {
        color: ${EMPHASIS};
      }
    }

    svg {
      flex-shrink: 0;
    }
  }

  .media-information {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: var(--ripple-gap);

    min-width: 0;

    > [data-tooltip-id] {
      min-width: 24px;
    }

    > [data-tooltip-id]:has(.item.link),
    > [data-tooltip-id]:has(button.item),
    > [data-tooltip-id]:has(.item.state),
    > [data-tooltip-id]:has(.item.count) {
      flex-shrink: 0;
    }

    > [data-tooltip-id='upload-speed'] {
      display: none;
      @media (min-width: 480px) {
        display: block;
      }
    }

    .item {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;

      span {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    }

    svg {
      flex-shrink: 0;
    }

    button.item {
      margin: -8px -4px;
      padding: 8px 4px;
      border: 0;
      border-radius: 4px;
      background: none;
      font: inherit;
      color: inherit;
      text-align: start;
      text-shadow: inherit;
      cursor: pointer;
      transition: background-color 120ms ease;

      &:hover,
      &:focus-visible {
        background-color: rgba(255, 255, 255, 0.16);
      }

      &:focus-visible {
        outline: 2px solid ${TEXT};
        outline-offset: 2px;
      }

      &[data-state='connecting'],
      &[data-state='connected'] {
        color: ${EMPHASIS};
      }
    }

    .item.vpn[data-state='unreachable'],
    .item.vpn[data-state='healing'] {
      color: ${WARN};
    }

    .item.state span,
    .item.count .word {
      display: none;
      @media (min-width: 768px) {
        display: inline;
      }
    }
    .item.count .number {
      @media (min-width: 768px) {
        display: none;
      }
    }
    .item.vpn span {
      display: none;
      @media (min-width: 960px) {
        display: inline-grid;
      }
      ${wordRoom}
    }
  }
`

// Shown only in a frame: at the top level the page is already Ripple's
const WINDOW_NOTE = defineMessage({
  id: 'Too big to download ahead here, so it streams as you watch. In Ripple (header link), with more room allowed, it can download in full, without next episode, tracking or watch together.',
  defaultMessage: 'Too big to download ahead here, so it streams as you watch. In Ripple (header link), with more room allowed, it can download in full, without next episode, tracking or watch together.',
})

const useLinkParams = () => {
  const { search, hash } = useLocation()
  return useMemo(() => linkParams({ search, hash }), [search, hash])
}

const LocalPlayer = ({ anime, ...options }: MediaPlayerLocalOptions & { anime?: boolean, children: ReactNode }) => {
  const videoLayer = useRippleCadence(anime)
  return <MediaPlayer {...options} videoLayer={videoLayer}/>
}

const Player = ({ linked }: { linked: LinkLanguages }) => {
  const intl = useIntl()
  const params = useLinkParams()
  const _fileIndex = params.get('fileIndex')
  const magnet = useMemo(() => decodeMagnetParam(params), [params])
  const anime = useMemo(() => linkAnime(params), [params])
  const [local, setLocal] = useState(() => prefersBuiltInPlayer())
  // parsed as /download parses it, so the two routes agree on what a link names
  const named = useMemo(() => {
    const selection = parseFileSelection(null, _fileIndex)
    return selection.kind === 'single' ? selection.index : undefined
  }, [_fileIndex])
  const { snapshot, engineError, storageFull, unreadable, removed, fileIndex, read, readQuiet } = usePlayerTorrent(magnet, named)
  const navigate = useNavigate()
  const prepare = usePrepare()
  useEmbedder((ask) => {
    if (ask.ripple === 'prepare') return prepare({ magnet: ask.magnet, fileIndex: ask.fileIndex })
    const path = embedPath({
      magnet: ask.magnet,
      mode: 'watch',
      fileIndex: ask.fileIndex,
      ...ask.anime === undefined ? {} : { anime: ask.anime },
      ...linked,
    })
    if (!path) return
    // the player claims it now, or something else is played
    prepare(undefined)
    void navigate(path, { replace: true })
  })
  const played = `${magnet}#${named ?? ''}`
  const [normalizeVolume, setNormalizeVolume] = useState(() => normalizeVolumeSaved((k) => localStorage.getItem(k)))
  const chooseNormalizeVolume = (on: boolean) => {
    setNormalizeVolume(on)
    void setSetting('normalizeVolume', on)
  }
  const [languages, setLanguages] = useState(() => startLanguages(linked, savedLanguages((k) => localStorage.getItem(k))))
  useEffect(() => {
    if (!local) return
    const offNorm = onSettingApplied('normalizeVolume', setNormalizeVolume)
    const syncLangs = () => setLanguages((current) => ({
      ...startLanguages(linked, savedLanguages((k) => localStorage.getItem(k))),
      ...(current.alwaysSubtitles !== undefined ? { alwaysSubtitles: current.alwaysSubtitles } : {}),
    }))
    const offAudio = onSettingApplied('audioLanguage', syncLangs)
    const offSub = onSettingApplied('subtitleLanguage', syncLangs)
    return () => { offNorm(); offAudio(); offSub() }
  }, [linked, local])
  const chooseLanguage = (picked: TrackLanguages) => {
    setLanguages((current) => ({ ...current, ...picked }))
    if (picked.audio !== undefined) void setSetting('audioLanguage', picked.audio || null)
    if (picked.subtitles !== undefined) void setSetting('subtitleLanguage', picked.subtitles === null ? OFF : picked.subtitles)
    tellPicked(picked)
  }
  // The player writes its volume onto its <video>, which local mode renders on the first commit. Kept rather than looked up
  // again: a Document Picture-in-Picture window takes the node out of the box.
  const box = useRef<HTMLDivElement>(null)
  const video = useRef<Pick<HTMLMediaElement, 'currentTime'> | null>(null)
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null)
  const setClock = useCallback((media: Pick<HTMLMediaElement, 'currentTime'> | null) => { video.current = media }, [])
  useEffect(() => {
    if (!local) {
      setVideoElement(null)
      return
    }
    const element = box.current?.querySelector('video')
    if (!element) {
      setVideoElement(null)
      return
    }
    video.current = element
    setVideoElement(element)
    const release = keepPlayerVolume(element)
    return () => { release(); video.current = null; setVideoElement(null) }
  }, [local, played])
  const remote = useRemotePlayback(local ? videoElement : null)
  const transport = useEngineTransport()
  const vpn = useVpnSwitch(useReachability(), transport, useQuota(vpnOffAvailable()))
  const vpnAnchor = useId()

  const selectedFile = snapshot?.files?.files[fileIndex]
  const fileSize = selectedFile?.size
  const { reachable, ask } = useReachable(snapshot, selectedFile ? [{ ...selectedFile, index: fileIndex }] : [])
  const fileName = selectedFile?.path.split('/').pop() || undefined
  usePlayingTitle(fileName)

  const origin = useMemo(() => new URL(window.location.toString()).origin, [])
  const publicPath = useMemo(() => new URL(import.meta.env.DEV ? '/build/' : '/', origin).toString(), [origin])

  const libavWorkerUrl = useMemo(
    () => new URL(`${import.meta.env.DEV ? '/build' : ''}/libav-worker.js`, origin).toString(),
    [origin]
  )

  // jassub 2's worker is an ES module, built into build/jassub by vite.jassub.config.ts
  const jassubBase = useMemo(
    () => new URL(`${import.meta.env.DEV ? '/build' : ''}/jassub/`, origin).toString(),
    [origin]
  )
  const jassubWorkerUrl = useMemo(() => new URL('worker.js', jassubBase).toString(), [jassubBase])
  const jassubWasmUrl = useMemo(() => new URL('jassub-worker-modern.wasm', jassubBase).toString(), [jassubBase])
  const jassubWasmWorkerUrl = useMemo(() => new URL('jassub-worker-modern.js', jassubBase).toString(), [jassubBase])
  // jassub 2 picks the modern build only with relaxed SIMD, and from 2.5.35 only with more than 2 GB of memory, so current
  // browsers and phones fall back to this one too
  const jassubLegacyWasmUrl = useMemo(() => new URL('jassub-worker.wasm', jassubBase).toString(), [jassubBase])
  const jassubLegacyWasmWorkerUrl = useMemo(() => new URL('jassub-worker.js', jassubBase).toString(), [jassubBase])
  const defaultFontUrl = useMemo(() => new URL('default.woff2', jassubBase).toString(), [jassubBase])
  const cjkFontUrl = useMemo(() => new URL('noto-sans-jp.otf', jassubBase).toString(), [jassubBase])

  const st = snapshot?.status
  const info = {
    peers: st?.numPeers ?? 0,
    downloadSpeed: snapshot?.displayDownloadRate ?? 0,
    uploadSpeed: st?.uploadRate ?? 0,
  }
  // the whole swarm per the trackers, never fewer than are connected: a tracker that does not carry the hash answers 0 and 0
  const swarm = st && st.swarmSeeds >= 0 && st.swarmPeers >= 0
    ? { seeders: Math.max(st.swarmSeeds, st.numSeeds), leechers: Math.max(st.swarmPeers, st.numPeers - st.numSeeds) }
    : null
  const downloads = snapshot?.swarmDownloads ?? -1

  const hasMetadata = Boolean(snapshot?.files)
  const downloaded = useMemo(() => downloadedFileBytes(snapshot, fileIndex), [snapshot, fileIndex])
  const fileHeld = Boolean(fileSize && fileSize > 0 && downloaded >= fileSize)
  const tooBig = storageFull && isFramed()
  const showUnavailable = !unreadable && !engineError && !tooBig && !storageFull && !noPeersFound(snapshot) && !fileHeld && unavailableFound(snapshot)
  // Opened as a tab of its own it is first party, with Ripple's storage rather than the separate 10 GiB Firefox gives a frame
  // inside another site's page
  const watchHref = useMemo(() => {
    const link = new URLSearchParams(params)
    if (selectedFile) link.set('fileIndex', String(fileIndex))
    return new URL(linkPath(Route.WATCH, link), origin).toString()
  }, [params, origin, selectedFile, fileIndex])

  // Why there is nothing to watch, or null. A full origin outranks the metadata line: the file cannot finish, so playback
  // would stop with no explanation. Ripple reclaims what it can first, so the space is held by torrents the person added, or,
  // in a frame, the file is too big for its storage.
  const status = (unreadable ? intl.formatMessage({ id: 'That is not a valid magnet link', defaultMessage: 'That is not a valid magnet link' }) : null)
    ?? engineError
    ?? (removed ? intl.formatMessage({ id: 'Torrent removed', defaultMessage: 'Torrent removed' }) : null)
    ?? (ask
      ? (
        <>
          {intl.formatMessage({ id: 'Waiting for access to {folder}', defaultMessage: 'Waiting for access to {folder}' }, { folder: ask.name })}{' '}
          {/* Space presses it, and must not also reach the player, which pauses on it */}
          <button type="button" onClick={ask.allow} onKeyDown={(event) => { if (event.key === ' ') event.stopPropagation() }}>
            {intl.formatMessage({ id: 'Allow {name}', defaultMessage: 'Allow {name}' }, { name: ask.name })}
          </button>
        </>
      )
      : null)
    ?? (tooBig
      ? intl.formatMessage({
        id: 'Too big for this browser\'s storage here. <link>Open it in Ripple</link> to play it.',
        defaultMessage: 'Too big for this browser\'s storage here. <link>Open it in Ripple</link> to play it.',
      }, { link: (text) => <a href={watchHref} target="_blank" rel="noopener noreferrer">{text}</a> })
      : null)
    ?? (storageFull
      ? intl.formatMessage({ id: 'Out of storage space. Remove a download in Ripple to free room.', defaultMessage: 'Out of storage space. Remove a download in Ripple to free room.' })
      : null)
    // before the loading line: a magnet nobody serves would otherwise read as loading for good
    ?? (noPeersFound(snapshot) ? noPeersLine(transport) : null)
    ?? (showUnavailable ? unavailableLine() : null)
    ?? (hasMetadata ? null : intl.formatMessage({ id: 'Loading metadata…', defaultMessage: 'Loading metadata…' }))
    ?? (snapshot?.windowed && isFramed()
      ? (
        <TooltipDisplay
          id="window-note"
          tooltipPlace="bottom-end"
          description={intl.formatMessage(WINDOW_NOTE)}
          text={<><Info /><span>{intl.formatMessage({ id: 'Streams as you watch', defaultMessage: 'Streams as you watch' })}</span></>}
          toolTipText={<span>{intl.formatMessage(WINDOW_NOTE)}</span>}
        />
      )
      : null)
  // Byte spans, not fractions: the player maps them onto the timeline through the keyframe index
  const downloadedRanges = useMemo(
    () => downloadedByteRanges(snapshot, fileIndex)
      .map(([startByteOffset, endByteOffset]) => ({ startByteOffset, endByteOffset })),
    [snapshot, fileIndex],
  )

  // None while `status` says what it waits for, so the player does not spin under it. Typed as the union, since an inline
  // conditional spread widens to neither arm.
  const source: MediaPlayerSource = fileSize && !tooBig && reachable ? { read, size: fileSize } : {}

  const stateLabel = snapshot ? intl.formatMessage(STATE_LABEL[snapshotState(snapshot)]) : null

  // The links out are absolute, since a bare path read by an embedder's page resolves against ITS origin. They name the
  // torrent by info hash: a row id is a libtorrent handle, which names another torrent in the next engine.
  const infoHash = useMemo(() => (magnet ? magnetInfoHash(magnet) : null), [magnet])
  useGiveToRipple(infoHash)
  const [pluginOverlay, setPluginOverlay] = useState<HTMLDivElement | null>(null)
  const [pluginBox, setPluginBox] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    setPlayerSlot({
      overlay: pluginOverlay,
      box: pluginBox,
      infoHash: unreadable ? null : infoHash,
      file: fileIndex,
      time: () => {
        const t = video.current?.currentTime
        return typeof t === 'number' && Number.isFinite(t) ? t : 0
      },
    })
    return () => setPlayerSlot(null)
  }, [pluginOverlay, pluginBox, infoHash, unreadable, fileIndex])
  const libraryHref = useMemo(
    () => (magnet && infoHash && !unreadable
      ? new URL(getRoutePath(Route.HOME, { torrent: infoHash, magnet: encodeMagnetParam(magnet) }), origin).toString()
      : null),
    [magnet, infoHash, unreadable, origin],
  )

  // This URL under the other path rather than `embedPath`, whose download mode drops `fileIndex` and needs a file count this
  // page may not have yet. The playing file is written in, so a link that named none downloads what the button names.
  const downloadHref = useMemo(() => {
    if (!magnet || unreadable) return null
    const link = new URLSearchParams(params)
    // /download reads it before `fileIndex`
    link.delete('files')
    if (selectedFile) link.set('fileIndex', String(fileIndex))
    return new URL(linkPath(Route.DOWNLOAD, link), origin).toString()
  }, [magnet, unreadable, params, origin, selectedFile, fileIndex])

  const openInRipple = intl.formatMessage({ id: 'Open this torrent in Ripple', defaultMessage: 'Open this torrent in Ripple' })
  const castLabel = remote.state === 'connected'
    ? intl.formatMessage({ id: 'Casting', defaultMessage: 'Casting' })
    : remote.state === 'connecting'
      ? intl.formatMessage({ id: 'Connecting…', defaultMessage: 'Connecting…' })
      : intl.formatMessage({ id: 'Cast', defaultMessage: 'Cast' })
  const downloadLabel = fileName
    ? intl.formatMessage({ id: 'Download {name}#a file', defaultMessage: 'Download {name}', description: 'a file' }, { name: fileName })
    : intl.formatMessage({ id: 'Download this torrent', defaultMessage: 'Download this torrent' })

  const vpnName = intl.formatMessage({ id: 'VPN', defaultMessage: 'VPN' })
  const vpnWord = (state: string) => intl.formatMessage({ id: 'VPN {state}', defaultMessage: 'VPN {state}' }, { state })
  const vpnChip = vpn.status
    ? intl.formatMessage({ id: 'VPN: {state}', defaultMessage: 'VPN: {state}' }, { state: vpn.status.label })
    : vpnName
  const vpnItem = (
    <>
      {vpn.on ? <Shield /> : <ShieldOff />}
      <span data-room={vpnLabels().map(vpnWord).join('\n')}>{vpn.status ? vpnWord(vpn.status.label) : vpnName}</span>
    </>
  )

  // the player stays left to right, as time runs in every language, and what ripple draws in it follows the page
  const dir = isRightToLeft(intl.locale) ? 'rtl' : 'ltr'
  const overlay = (
    <div css={overlayStyle} className="ripple-overlay-content" dir={dir}>
      {/* rendered empty too: it takes the width the rest of the row leaves */}
      <div className="file-name" dir="auto">{fileName}</div>
      <div className="player-links">
        <div ref={setPluginOverlay} style={{ display: 'contents' }}/>
        {(remote.available || remote.state !== 'disconnected') && (
          <TooltipDisplay
            id="remote-playback"
            tooltipPlace="bottom-end"
            text={
              <button
                type="button"
                className="item link"
                data-testid="remote-playback"
                data-state={remote.state}
                aria-pressed={remote.state !== 'disconnected'}
                aria-label={castLabel}
                onClick={() => void remote.prompt()}
                onKeyDown={(event) => { if (event.key === ' ') event.stopPropagation() }}
              >
                <Cast />
              </button>
            }
            toolTipText={<span>{castLabel}</span>}
          />
        )}
        {libraryHref && (
          <TooltipDisplay
            id="open-in-ripple"
            tooltipPlace="bottom-end"
            text={
              <a
                className="item link"
                href={libraryHref}
                target="_blank"
                // the tab takes what this player downloaded through its opener (use-handover.ts)
                rel="opener"
                data-testid="open-in-ripple"
                /* react-tooltip never wires aria-describedby, so a glyph alone has no name for a screen reader */
                aria-label={openInRipple}
              >
                <ExternalLink />
              </a>
            }
            toolTipText={<span>{openInRipple}</span>}
          />
        )}
        {downloadHref && (
          <TooltipDisplay
            id="open-download-page"
            tooltipPlace="bottom-end"
            text={
              <a
                className="item link"
                href={downloadHref}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="open-download-page"
                aria-label={downloadLabel}
              >
                <Download />
              </a>
            }
            toolTipText={<span>{downloadLabel}</span>}
          />
        )}
      </div>
      <div className="torrent-report">
        {/* an engine failure replaces the counter, since nothing will arrive after it */}
        {status
          ? <div className={showUnavailable ? 'loading-information unavailable' : 'loading-information'} role={showUnavailable ? 'status' : undefined}>{status}</div>
          : (
            <div className="downloaded">
              {intl.formatMessage({ id: 'Downloaded {size}', defaultMessage: 'Downloaded {size}' }, { size: getHumanReadableByteString(downloaded) })}
            </div>
          )}
        <div className="media-information" data-testid="media-information">
          {stateLabel && (
            <TooltipDisplay
              id="torrent-state"
              tooltipPlace="bottom-end"
              text={<div className="item state" data-testid="torrent-state"><Activity /><span>{stateLabel}</span></div>}
              toolTipText={<span>{intl.formatMessage({ id: 'Torrent: {state}', defaultMessage: 'Torrent: {state}' }, { state: stateLabel })}</span>}
            />
          )}
          {(vpn.available || vpn.status) && (
            <TooltipDisplay
              id="vpn"
              /* the row is at the TOP of the picture: a chip placed above it is flipped to the side by floating-ui, 150 to
                 220px away from its item */
              tooltipPlace="bottom-end"
              // the offer hangs where this chip would
              disabled={!!vpn.offer}
              text={vpn.available
                ? (
                  <button
                    type="button"
                    role="switch"
                    id={vpnAnchor}
                    aria-checked={vpn.on}
                    /* the word is folded on a narrow player, and a glyph alone names nothing */
                    aria-label={vpnChip}
                    className="item vpn"
                    data-state={vpn.status?.state}
                    onClick={vpn.press}
                    /* Space presses it, and must not also reach the player, which pauses on it */
                    onKeyDown={(event) => { if (event.key === ' ') event.stopPropagation() }}
                  >
                    {vpnItem}
                  </button>
                )
                : <div className="item vpn" data-state={vpn.status?.state}>{vpnItem}</div>}
              toolTipText={<span>{vpnChip}</span>}
            />
          )}
          {vpn.offer && <QuotaOffer inPlayer anchor={vpnAnchor} onAnswer={vpn.offer}/>}
          <TooltipDisplay
            id="peers"
            tooltipPlace="bottom-end"
            text={(
              <div className="item count" data-testid="peers">
                <Users />
                <span className="number">{info.peers}</span>
                <span className="word">
                  {intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count: info.peers })}
                </span>
              </div>
            )}
            toolTipText={(
              <span>
                {intl.formatMessage({ id: 'Connected peers: {count}', defaultMessage: 'Connected peers: {count}' }, { count: info.peers })}
                {swarm && <><br />{[
                  intl.formatMessage({ id: 'Seeders: {count}', defaultMessage: 'Seeders: {count}' }, { count: swarm.seeders }),
                  intl.formatMessage({ id: 'Leechers: {count}', defaultMessage: 'Leechers: {count}' }, { count: swarm.leechers }),
                  ...downloads >= 0 ? [intl.formatMessage({ id: 'Downloads: {count}', defaultMessage: 'Downloads: {count}' }, { count: downloads })] : [],
                ].map((fact, i, facts) => (i < facts.length - 1 ? `${fact} ·` : fact)).map((fact) => (
                  // each count unbroken with its words and its dot, so a line breaks only at the space before the next
                  <Fragment key={fact}> <span style={{ whiteSpace: 'nowrap' }}>{fact}</span></Fragment>
                ))}</>}
              </span>
            )}
          />
          <TooltipDisplay
            id="download-speed"
            tooltipPlace="bottom-end"
            text={<div className="item"><ArrowDown /><span>{getHumanReadableSpeed(info.downloadSpeed, true)}</span></div>}
            toolTipText={(
              <span>
                {intl.formatMessage({ id: 'Download speed: {speed}', defaultMessage: 'Download speed: {speed}' }, { speed: getHumanReadableSpeed(info.downloadSpeed) })}
              </span>
            )}
          />
          <TooltipDisplay
            id="upload-speed"
            tooltipPlace="bottom-end"
            text={<div className="item"><ArrowUp /><span>{getHumanReadableSpeed(info.uploadSpeed, true)}</span></div>}
            toolTipText={(
              <span>
                {intl.formatMessage({ id: 'Upload speed: {speed}', defaultMessage: 'Upload speed: {speed}' }, { speed: getHumanReadableSpeed(info.uploadSpeed) })}
              </span>
            )}
          />
        </div>
      </div>
    </div>
  )

  const playerLanguage = linked.language ?? readPickedLanguage() ?? browserLanguage()
  const shared = {
    ...source,
    autoplay: true,
    normalizeVolume,
    preferredAudioLanguage: languages.audio,
    preferredSubtitleLanguage: languages.subtitles,
    alwaysShowSubtitles: languages.alwaysSubtitles,
    language: playerLanguage && latinDigits(playerLanguage),
    downloadedRanges,
    // Previews and volume analysis must never move the torrent's urgent read window.
    thumbnailRead: source.read ? readQuiet : undefined,
  }
  const panels = (
    <>
      {vpn.answer && <div dir={dir} style={{ display: 'contents' }}><VpnWarning inline onAnswer={vpn.answer}/></div>}
      <div dir={dir} ref={setPluginBox} style={{ display: 'contents' }}/>
    </>
  )
  return (
    <main css={playerStyle} ref={box} dir="ltr" data-widget={local ? undefined : ''} data-anime={anime === undefined ? undefined : anime ? '1' : '0'}>
      {local ? (
        <LocalPlayer
          key={played}
          {...shared}
          anime={anime}
          expose
          publicPath={publicPath}
          libavWorkerUrl={libavWorkerUrl}
          jassubWorkerUrl={jassubWorkerUrl}
          jassubWasmUrl={jassubWasmUrl}
          jassubWasmWorkerUrl={jassubWasmWorkerUrl}
          jassubLegacyWasmUrl={jassubLegacyWasmUrl}
          jassubLegacyWasmWorkerUrl={jassubLegacyWasmWorkerUrl}
          defaultFontUrl={defaultFontUrl}
          cjkFontUrl={cjkFontUrl}
          normalizerWorkletUrl={normalizerWorkletUrl}
          onNormalizeVolumeChange={chooseNormalizeVolume}
          onPreferredAudioLanguageChange={(audio) => chooseLanguage({ audio })}
          onPreferredSubtitleLanguageChange={(subtitles) => chooseLanguage({ subtitles })}
          onAlwaysShowSubtitlesChange={(alwaysSubtitles) => chooseLanguage({ alwaysSubtitles })}
          overlay={overlay}
        >
          {panels}
        </LocalPlayer>
      ) : (
        <OwnPlayer
          stage={box}
          setClock={setClock}
          identity={played}
          options={{ ...shared, anime }}
          overlay={overlay}
          keepVisible={!!(ask || vpn.offer || vpn.answer || engineError || storageFull || removed || unreadable)}
          fallback={() => setLocal(true)}
        >
          {panels}
        </OwnPlayer>
      )}
    </main>
  )
}

// Two components rather than two branches of one, so the download page never registers a playback viewer and its read window
const Embed = ({ mode = 'watch' }: { mode?: EmbedMode } = {}) => {
  const params = useLinkParams()
  const magnet = useMemo(() => decodeMagnetParam(params), [params])
  const linked = useMemo(() => linkLanguages(params), [params])
  const selection = useMemo(
    () => parseFileSelection(params.get('files'), params.get('fileIndex')),
    [params],
  )

  // keyed on its link: two links that differ after the `#` are one document, and the second must not keep the first's
  // ticks, saved files or running save
  const link = params.toString()
  if (mode === 'download') return <DownloadPage key={link} link={link} magnet={magnet} selection={selection} linked={linked} />
  return <Player linked={linked} />
}

export default Embed
