import type { MediaPlayerSource } from '@banou/media-player'
import type { LinkLanguages } from './embed-link'
import type { EmbedMode } from './file-selection'

import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'
import { css } from '@emotion/react'
import { defineMessage, useIntl } from 'react-intl'
import { useLocation, useNavigate } from 'react-router-dom'
import { Activity, ArrowDown, ArrowUp, Download, ExternalLink, Info, Shield, ShieldOff, Users } from 'lucide-react'
import { MediaPlayer } from '@banou/media-player'
import normalizerWorkletUrl from '@banou/media-player/volume-normalizer-worklet.js?no-inline&url'

import { PAGE_BG, TEXT, VIDEO_SCRIM, VIDEO_TEXT_SHADOW, WARN } from '../theme'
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
import { keepPlayerVolume } from './player-volume'
import { usePlayingTitle } from './playing-title'
import { OFF, savedLanguages, startLanguages, type TrackLanguages } from './track-languages'
import { Route, getRoutePath, linkParams, linkPath } from './path'
import { onSettingApplied, setSetting } from '../torrent/settings-sync'
import { useRippleCadence } from '../cadence'
import { STATE_LABEL } from './torrent-format'

const playerStyle = css`
  height: 100%;
  width: 100%;
  overflow: hidden;
  /* The player covers this box completely: its own root is opaque and sized 100% by 100%, as is the
     chrome inside it, so the letterbox bars and the frame before the first decode are made of the
     PLAYER's black and not of this rule. This is only the backstop underneath, which is why it can
     be the page grey rather than the black it used to be: nothing here is normally on screen, and
     no colour is allowed to live outside the palette. */
  background: ${PAGE_BG};
`

/**
 * The whole top row, drawn by this app rather than by the player.
 *
 * The player will render a `title` of its own across the full width, and on a phone that is the
 * problem: the filename ellipsizes against the WHOLE width and then runs underneath the readout
 * painted on top of it, because the two sit in separate layers and neither can see the other. One
 * flex row is the only arrangement where the filename can give way to the numbers, so this app owns
 * both and passes the player no title at all.
 *
 * An overlay item is handed a layer covering the whole picture, so this is ordinary positioning
 * against the video, sized against the player's own unit rather than `rem`, which is root relative
 * and belongs to whatever page is embedding this.
 *
 * On the row itself rather than on the box around the player: a Document Picture-in-Picture window takes
 * the player out of that box, where a rule written against the box no longer reaches it.
 */
const overlayStyle = css`
  position: absolute;
  top: 0;
  inset-inline: 0;
  /* longhands per breakpoint: a shorthand inside a media query is hoisted after the rule above it
     and would silently drop the safe-area inset, which clears a notch in fullscreen */
  padding-top: max(calc(calc(1.2 * var(--mp-unit)) + env(safe-area-inset-top, 0px)), var(--fkn-cover-height, 0px));
  /* deeper than the top, and it is not spacing: it is the room the gradient below needs to reach
     transparent. The row's content is centred between the two, so this also keeps the text up in
     the dark end of the fade where it is protected. */
  padding-bottom: calc(3.6 * var(--mp-unit));
  padding-left: calc(calc(1.6 * var(--mp-unit)) + env(safe-area-inset-left, 0px));
  padding-right: calc(calc(1.6 * var(--mp-unit)) + env(safe-area-inset-right, 0px));
  @media (min-width: 768px) {
    padding-top: max(calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-top, 0px)), var(--fkn-cover-height, 0px));
    padding-bottom: calc(6 * var(--mp-unit));
    padding-left: calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-left, 0px));
    padding-right: calc(calc(2.4 * var(--mp-unit)) + env(safe-area-inset-right, 0px));
  }

  display: flex;
  align-items: center;
  /* the one spacing of this row and of the readouts in it, tighter on a phone: with 12px gaps a
     360px row holding both links and four readouts cut an ordinary "10.4 MB/s", and a 480px one,
     where the upload speed joins them, cut Turkish's "10,4 MB/sn" in DejaVu Sans (2026-11-03) */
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

  /**
   * The wash under this row, and the only one there is.
   *
   * The player draws a scrim of its own at the top, but it hangs off the \`title\` element, and
   * this app deliberately passes no title (see the note on the MediaPlayer below), so it never
   * mounts. That leaves this band plus the per-glyph shadow above as the entire reason the
   * filename, the peer count and an engine failure stay readable over arbitrary footage.
   *
   * The token is a gradient, and it is the player's own, mirrored from the control bar at the
   * other end of the picture. It was a flat fill until somebody had to watch something behind it:
   * a flat band ends on a hard edge, and an edge across a picture reads as a border on the frame,
   * so the eye goes to the line instead of to the video. The two ends of the picture now fade the
   * same way.
   */
  background: ${VIDEO_SCRIM};

  /* The one thing here that may be cut: a release filename is long and its tail is the least of it,
     where a peer count that loses a digit is simply wrong. So this yields the width and nothing else
     does. */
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

  /* Bytes downloaded is the first thing to go when there is no room: it is the only figure here that
     is also drawn on the seekbar, and the numbers beside it are not repeated anywhere. The status
     text is NOT dropped with it, because "Loading metadata…" and an engine failure are the whole
     explanation of a player that is showing nothing, and a phone is where that matters most. */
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

  /* the anchor is the Tab stop, as it holds no control, and a tap opens its chip on a phone */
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

  /*
   * The status line (or the byte counter) and the readouts, on one line while both fit. When they do
   * not, the status line goes UNDER the readouts and wraps there, so it is never cut and never pushes
   * them off the row: in the runner's DejaVu Sans "Loading metadata…" alone is 121px, a third of a
   * 360px phone's row (measured 2026-10-30).
   */
  .torrent-report {
    min-width: 0;
    display: flex;
    flex-wrap: wrap-reverse;
    justify-content: flex-end;
    align-items: center;
    column-gap: var(--ripple-gap);
  }

  /*
   * The two links out, in front of everything the torrent is reporting.
   *
   * They belong with the readouts rather than with the filename, so they sit at the head of that
   * side of the row: what you can DO, then what the download is doing. They stay their OWN group
   * rather than joining the readouts, which is what keeps them out of the competition for width.
   * Every figure to their right is as wide as whatever it currently reads, so the readouts shrink
   * against each other, and a link that lost that competition used to be pushed off the right edge
   * where it could not be reached or even seen.
   *
   * ICONS ONLY, with the sentence in the hover. A word beside each glyph bought nothing the tooltip
   * does not say better, and it spent width on the one part of this row that is not information
   * about the video.
   */
  .player-links {
    flex: none;
    /* level with the readouts when the status line under them makes the row two lines tall */
    align-self: flex-start;
    pointer-events: auto;
    display: flex;
    align-items: center;
    /* wide enough that the pills below, which overhang their glyphs by 8px a side, never touch even on a narrow player */
    gap: max(16px, calc(2.4 * var(--mp-unit, 8px)));

    .item.link {
      display: flex;
      align-items: center;
      justify-content: center;
      /* border-box under the player's reset, so 40px keeps a 40x40 hit target and hover pill around a 24px glyph */
      min-width: 40px;
      min-height: 40px;
      background: transparent;
      border: 0;
      font: inherit;
      color: inherit;
      text-decoration: none;
      cursor: pointer;

      /*
       * A translucent pill under the cursor, which is the player's own idiom for a pressable control
       * and the only feedback a glyph with no fill can give now that there is no word to underline.
       *
       * The negative margin cancels the padding, so the pill exists without the row growing 8px
       * taller than the readouts beside it.
       */
      /*
       * A 40px target around a 24px glyph, which is the smallest thing in this row anybody has to
       * hit. The negative margin cancels it, so the pill and the hit area both exist without the row
       * growing taller than the readouts beside it.
       */
      padding: 8px;
      margin: -8px;
      border-radius: 4px;
      transition: background-color 120ms ease;

      &:hover,
      &:focus-visible {
        background-color: rgba(255, 255, 255, 0.16);
      }

      /* keyboard users get a ring; the row sits on arbitrary footage, so it carries its own contrast */
      &:focus-visible {
        outline: 2px solid ${TEXT};
        outline-offset: 2px;
      }
    }

    svg {
      flex-shrink: 0;
    }
  }

  /* the slot itself takes no pointer events, so the tooltip anchors ask for them back */
  .media-information {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: var(--ripple-gap);

    /*
     * THE NUMBERS GIVE WAY FIRST.
     *
     * Every figure here is as wide as whatever it currently reads, and the range is large: a speed
     * runs from 0 B/s to three digits and a unit, and a peer count from one digit to five. Folding
     * the words was enough for the values this was measured at and not for the widest ones, and the
     * way it failed is the part that matters: the row simply overflowed and whatever was last went
     * off the right edge where it could not be reached or even seen. Nothing errored.
     *
     * So the shrinking is aimed rather than left to the default. Allowing an item to go below its
     * content width lets a long speed ellipsize. A truncated speed is still a speed.
     *
     * The two links used to end this row and were the things that got pushed off it. They are at the
     * head of the row now, outside this group and outside the competition entirely, which is a
     * better answer than pinning them was. The pin below stays because it is written against what an
     * item IS rather than against a list of ids, so anything pressable dropped in here later is
     * already covered.
     */
    min-width: 0;

    /*
     * The rules go on the ANCHOR, which is what is actually laid out here.
     *
     * Every item in this row is wrapped by TooltipDisplay in a div of its own carrying
     * data-tooltip-id, so the flex children of this row are those wrappers and not the items inside
     * them. Three passes of shrink rules written against .item changed the measured overflow by
     * exactly zero pixels, which is the tell: a rule that has no effect at all is usually on the
     * wrong element rather than the wrong property.
     *
     * The chain needs min-width at every level, because a flex item's automatic minimum is its own
     * content: leave it out anywhere and everything below is pinned to the text it is refusing to
     * shrink for.
     *
     * Never below the icons' 24px, though: the shrink is shared out by width, so a readout whose word
     * is folded got squeezed under its own icon while a speed beside it still had text to give, and
     * the icon was drawn over the next readout.
     */
    > [data-tooltip-id] {
      min-width: 24px;
    }

    /* whatever is pressable holds its size, matched on what it IS rather than on a list of ids that
       the next one added here would have to be remembered into; and so does the peer count, which is
       wrong once it loses a digit */
    > [data-tooltip-id]:has(.item.link),
    > [data-tooltip-id]:has(button.item),
    > [data-tooltip-id]:has(.item.state),
    > [data-tooltip-id]:has(.item.count) {
      flex-shrink: 0;
    }

    /* the figure needed least while watching, and the one a phone has no room for: measured at 360
       to 412px, the peer count and both speeds were cut with it there */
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

    /* an icon never shrinks: it is the whole label once the words fold */
    svg {
      flex-shrink: 0;
    }

    /* The VPN's switch, pressable as the two links are: a 40px tall target and the same pill under the
       pointer. Narrower at its sides than theirs, since the readouts beside it are a gap away. */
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
    }

    /*
     * Only the states worth acting on take a colour.
     *
     * A green tick on every healthy playback would be one more permanently lit thing over the
     * picture, and this row sits on top of somebody's video. On reads in the same text as the peer
     * count beside it, and so does Off, which somebody chose; unreachable and reconnecting are the ones
     * that explain a player showing nothing, so they are the ones allowed to stand out. The WORD
     * differs in all four cases either way.
     */
    .item.vpn[data-state='unreachable'],
    .item.vpn[data-state='healing'] {
      color: ${WARN};
    }

    /*
     * The WORDS go when the row runs out of room, never the icons.
     *
     * This row is competing with the filename, and an icon still says which one is which where a
     * truncated word does not. The tooltip carries the full sentence at every width.
     *
     * Up to 768px, not the byte counter's 560: shown from 560px, the state's and the peer count's words
     * cut both speeds of an ordinary row in German, French, Italian, Polish, Portuguese and Turkish in
     * the runner's DejaVu Sans, Polish in every state (measured 2026-11-15). A frame is often that wide.
     *
     * Three items fold, and the VPN one is here for a reason worth writing down. Its label is the
     * WIDEST thing in the row and it is only wide TRANSIENTLY: VPN On measures 72px and
     * VPN Reconnecting about 140, which is exactly the state a player is in while it starts. So the
     * row fit every time it was measured settled and overflowed by 35px when measured during
     * startup, with the two links pushed off the right edge where nobody can press them. Folding the
     * word costs nothing that is not already said twice: the icon keeps its colour, which is what
     * carries off and reconnecting, and the tooltip carries the sentence.
     *
     * The torrent state folds with them for the plainer reason that Downloading is the longest word
     * in the row, with Retrying not far behind. The peer count folds to its number, which is the
     * readout.
     *
     * The VPN's word comes back last, at 960px. Shown from 768px, VPN Reconnecting cut both speeds
     * there by 13px in English and by 90px in Portuguese and Turkish beside Retrying, in DejaVu Sans
     * (measured 2026-11-03).
     */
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
    /* shown, the word keeps the room of the widest state it can read, so a change of state moves no readout beside it */
    .item.vpn span {
      display: none;
      @media (min-width: 960px) {
        display: inline-grid;
      }
      ${wordRoom}
    }
  }
`

// the owner's wording, 2026-10-19, and the one notice that says how something works: only a file playing
// through a window in a frame shows it, since at the top level the page is already Ripple's. It is the chip
// of a few words on the row, as the sentence itself took the whole row.
const WINDOW_NOTE = defineMessage({
  id: 'Too big to download ahead here, so it streams as you watch. In Ripple (header link), with more room allowed, it can download in full, without next episode, tracking or watch together.',
  defaultMessage: 'Too big to download ahead here, so it streams as you watch. In Ripple (header link), with more room allowed, it can download in full, without next episode, tracking or watch together.',
})

const useLinkParams = () => {
  const { search, hash } = useLocation()
  return useMemo(() => linkParams({ search, hash }), [search, hash])
}

const Player = ({ linked }: { linked: LinkLanguages }) => {
  const intl = useIntl()
  const params = useLinkParams()
  const _fileIndex = params.get('fileIndex')
  /**
   * Both parameters, because this is the SECOND of two decode sites and they have to agree: the
   * other is in `Embed` below. Reading `m` here and only `magnet` there would render an empty player
   * for every packed watch link while download links kept working.
   *
   * decodeMagnetParam never throws. It is fed embedder-written text, and a bare atob lands its
   * exception during render on the default route, taking the whole page down rather than showing an
   * empty player.
   */
  const magnet = useMemo(() => decodeMagnetParam(params), [params])
  const anime = useMemo(() => linkAnime(params), [params])
  const videoLayer = useRippleCadence(anime)
  // parsed as /download parses it, so the two routes agree on what a link names. With no file
  // named, the hook plays the torrent's video file.
  const named = useMemo(() => {
    const selection = parseFileSelection(null, _fileIndex)
    return selection.kind === 'single' ? selection.index : undefined
  }, [_fileIndex])
  const { snapshot, engineError, storageFull, unreadable, removed, fileIndex, read, readQuiet, prioritizeFrom } = usePlayerTorrent(magnet, named)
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
    if (path) void navigate(path, { replace: true })
  })
  // a player of its own for each file, so nothing of the last one's state reaches the next
  const played = `${magnet}#${named ?? ''}`
  const [normalizeVolume, setNormalizeVolume] = useState(() => normalizeVolumeSaved((k) => localStorage.getItem(k)))
  const chooseNormalizeVolume = (on: boolean) => {
    setNormalizeVolume(on)
    void setSetting('normalizeVolume', on)
  }
  const [languages, setLanguages] = useState(() => startLanguages(linked, savedLanguages((k) => localStorage.getItem(k))))
  useEffect(() => {
    const offNorm = onSettingApplied('normalizeVolume', setNormalizeVolume)
    const syncLangs = () => setLanguages((current) => ({
      ...startLanguages(linked, savedLanguages((k) => localStorage.getItem(k))),
      ...(current.alwaysSubtitles !== undefined ? { alwaysSubtitles: current.alwaysSubtitles } : {}),
    }))
    const offAudio = onSettingApplied('audioLanguage', syncLangs)
    const offSub = onSettingApplied('subtitleLanguage', syncLangs)
    return () => { offNorm(); offAudio(); offSub() }
  }, [linked])
  const chooseLanguage = (picked: TrackLanguages) => {
    setLanguages((current) => ({ ...current, ...picked }))
    if (picked.audio !== undefined) void setSetting('audioLanguage', picked.audio || null)
    if (picked.subtitles !== undefined) void setSetting('subtitleLanguage', picked.subtitles === null ? OFF : picked.subtitles)
    tellPicked(picked)
  }
  // The player keeps no volume of its own: it writes it onto its <video> and reads it back from there, and in
  // local mode that element is rendered on the first commit, so it is already here. Kept rather than looked up
  // again: a Document Picture-in-Picture window takes the same node out of the box.
  const box = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement | null>(null)
  useEffect(() => {
    video.current = box.current?.querySelector('video') ?? null
    return video.current ? keepPlayerVolume(video.current) : undefined
  }, [played])
  /**
   * Whether anything is carrying peer traffic, drawn beside the peer count it explains, and the switch for it.
   *
   * A player with the tunnel down shows "Loading metadata…" and zero peers forever, which is exactly
   * what a torrent nobody is seeding looks like. One of those is worth waiting out and the other is
   * not, and until this readout existed the picture was identical.
   */
  const transport = useEngineTransport()
  const vpn = useVpnSwitch(useReachability(), transport, useQuota(vpnOffAvailable()))
  const vpnAnchor = useId()

  // Track menus, thumbnails and the playback controller all live in the player now, so none of the
  // state that used to mirror them is here any more.

  const selectedFile = snapshot?.files?.files[fileIndex]
  const fileSize = selectedFile?.size
  const { reachable, ask } = useReachable(snapshot, selectedFile ? [{ ...selectedFile, index: fileIndex }] : [])
  // libtorrent reports a path relative to the torrent root, so a multi-file release carries its
  // folder in front of every entry. The player has one line for a filename and the folder repeats
  // the release name that is usually already in the app around it, so only the last segment shows.
  const fileName = selectedFile?.path.split('/').pop() || undefined
  usePlayingTitle(fileName)

  const origin = useMemo(() => new URL(window.location.toString()).origin, [])
  const publicPath = useMemo(() => new URL(import.meta.env.DEV ? '/build/' : '/', origin).toString(), [origin])

  const libavWorkerUrl = useMemo(
    () => new URL(`${import.meta.env.DEV ? '/build' : ''}/libav-worker.js`, origin).toString(),
    [origin]
  )

  // jassub 2's worker is an ES module that the bundler has to build, so it comes out of its own build
  // pass into build/jassub rather than being copied. See vite.jassub.config.ts. The blob that used to
  // wrap it in importScripts is gone: a module worker cannot host one, and v2 asks for `type: module`
  // on both of its branches whatever the caller passes.
  const jassubBase = useMemo(
    () => new URL(`${import.meta.env.DEV ? '/build' : ''}/jassub/`, origin).toString(),
    [origin]
  )
  const jassubWorkerUrl = useMemo(() => new URL('worker.js', jassubBase).toString(), [jassubBase])
  const jassubWasmUrl = useMemo(() => new URL('jassub-worker-modern.wasm', jassubBase).toString(), [jassubBase])
  const jassubWasmWorkerUrl = useMemo(() => new URL('jassub-worker-modern.js', jassubBase).toString(), [jassubBase])
  // Now worth passing, which it was not before: jassub 2 picks the modern build on RELAXED simd
  // rather than plain simd, and from 2.5.35 only with more than 2 GB of memory, so the fallback
  // covers current browsers and phones and not only ancient ones.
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
  // the whole swarm per the trackers, never fewer than are connected (a tracker that does not carry the
  // hash answers 0 and 0), for the peer count's chip once one answers with both counts
  const swarm = st && st.swarmSeeds >= 0 && st.swarmPeers >= 0
    ? { seeders: Math.max(st.swarmSeeds, st.numSeeds), leechers: Math.max(st.swarmPeers, st.numPeers - st.numSeeds) }
    : null
  const downloads = snapshot?.swarmDownloads ?? -1

  const hasMetadata = Boolean(snapshot?.files)
  const downloaded = useMemo(() => downloadedFileBytes(snapshot, fileIndex), [snapshot, fileIndex])
  const fileHeld = Boolean(fileSize && fileSize > 0 && downloaded >= fileSize)
  const tooBig = storageFull && isFramed()
  const showUnavailable = !unreadable && !engineError && !tooBig && !storageFull && !noPeersFound(snapshot) && !fileHeld && unavailableFound(snapshot)
  // This page's own URL, opened as a tab of its own: first party, so it gets Ripple's storage rather
  // than the separate 10 GiB Firefox gives a frame inside another site's page.
  const watchHref = useMemo(() => {
    const link = new URLSearchParams(params)
    if (selectedFile) link.set('fileIndex', String(fileIndex))
    return new URL(linkPath(Route.WATCH, link), origin).toString()
  }, [params, origin, selectedFile, fileIndex])

  // Why there is nothing to watch yet, or null once there is. Kept apart from the byte counter
  // because only the counter is dropped when the row runs out of room.
  //
  // A full origin outranks the metadata line and survives past it: the file being watched cannot
  // finish, so playback stops wherever it is, and without this the player just stops with no
  // explanation anywhere. Ripple reclaims what it can on its own first, so seeing this at all means
  // the space is held by torrents the user added themselves, or, in a frame, whose storage holds
  // nothing else, that the file is too big for it.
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
    // in place of the loading line: a magnet nobody serves would otherwise read as loading for good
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
  // Byte spans, not fractions: the player maps them onto the timeline through the keyframe index,
  // because a file's download percentage is not its playback percentage.
  const downloadedRanges = useMemo(
    () => downloadedByteRanges(snapshot, fileIndex)
      .map(([startByteOffset, endByteOffset]) => ({ startByteOffset, endByteOffset })),
    [snapshot, fileIndex],
  )

  // Typed as the union rather than spread inline: a conditional spread widens to "maybe read, maybe
  // size", which is neither arm, and both halves have to travel together.
  // none while the line above says what it waits for, so the player does not spin under it, and starts over once it has it
  const source: MediaPlayerSource = fileSize && !tooBig && reachable ? { read, size: fileSize } : {}

  /*
   * What the engine is doing with the torrent, which is not the same question as what the player is
   * doing with the file.
   *
   * The row already says why there is nothing to watch YET, and how many bytes have landed. Neither
   * answers "is this still downloading", and the two look identical from the outside once playback
   * starts: a torrent that finished and is now seeding, and one still fetching ahead of the
   * playhead, both play. Read through the same `snapshotState` and `STATE_LABEL` the library rows
   * use, so a player and a row never disagree about a word.
   */
  const stateLabel = snapshot ? intl.formatMessage(STATE_LABEL[snapshotState(snapshot)]) : null

  /*
   * The two ways out of an embedded player, and the reason they exist.
   *
   * This component is usually running inside somebody else's page, where the person watching has no
   * address bar for it and no other route to the torrent: not to the rest of its files, not to the
   * download page, not to Ripple. Both open in a NEW TAB, because navigating the frame would replace
   * the embedder's player with a page they did not ask for. Ripple's tab keeps this page as its
   * opener, to take what this player downloaded (`use-handover.ts`); the download page gets no handle.
   *
   * Absolute, built from this document's own origin rather than left relative: the href is read by an
   * embedder's page in some contexts, and a bare path there resolves against THEIR origin.
   */
  // an INFO HASH, never the row id: a row id is a libtorrent handle and names a different torrent
  // in the next engine, so a link carrying one would open whatever got that number later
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

  /*
   * This page's own URL under the other PATH, rather than a link built from scratch.
   *
   * That conversion is the one `EmbedOptions` describes: /watch and /download take the same parameters,
   * so swapping the path downloads what this URL was playing. Doing it this way carries the file
   * being watched across for free, keeps whichever magnet encoding the embedder used rather than
   * re-packing it, and needs no metadata, so the link is right from the first paint instead of
   * appearing once the file list lands. `embedPath` cannot do it: in download mode it writes a
   * `files` selection and drops `fileIndex`, so it would need a file COUNT this page may not have
   * yet. Once the file being played is known it is written in, so a link that named none downloads
   * the file the button names rather than the whole release.
   */
  const downloadHref = useMemo(() => {
    if (!magnet || unreadable) return null
    const link = new URLSearchParams(params)
    if (selectedFile) link.set('fileIndex', String(fileIndex))
    return new URL(linkPath(Route.DOWNLOAD, link), origin).toString()
  }, [magnet, unreadable, params, origin, selectedFile, fileIndex])

  const openInRipple = intl.formatMessage({ id: 'Open this torrent in Ripple', defaultMessage: 'Open this torrent in Ripple' })
  const downloadLabel = fileName
    ? intl.formatMessage({ id: 'Download {name}#a file', defaultMessage: 'Download {name}', description: 'a file' }, { name: fileName })
    : intl.formatMessage({ id: 'Download this torrent', defaultMessage: 'Download this torrent' })

  const vpnName = intl.formatMessage({ id: 'VPN', defaultMessage: 'VPN' })
  const vpnWord = (state: string) => intl.formatMessage({ id: 'VPN {state}', defaultMessage: 'VPN {state}' }, { state })
  const vpnChip = vpn.status
    ? intl.formatMessage({ id: 'VPN: {state}', defaultMessage: 'VPN: {state}' }, { state: vpn.status.label })
    : vpnName
  // drawn from the stored choice at once: the shield is crossed as soon as the VPN is switched off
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
      {/* always rendered, empty or not: it is what takes the width the rest of the row leaves */}
      <div className="file-name" dir="auto">{fileName}</div>
      {/* The way back to the whole torrent, and to its files. At the head of the row, and drawn as
          glyphs alone: the tooltip carries the sentence, which is more than a one word label said. */}
      <div className="player-links">
        <div ref={setPluginOverlay} style={{ display: 'contents' }}/>
        {libraryHref && (
          <TooltipDisplay
            id="open-in-ripple"
            /* end aligned, like every readout to the right of them: these sit in the right half of
               the row now, so a chip anchored to its start would grow towards the edge it is nearest. */
            tooltipPlace="bottom-end"
            text={
              <a
                className="item link"
                href={libraryHref}
                target="_blank"
                rel="opener"
                data-testid="open-in-ripple"
                /* The glyph carries no text, and react-tooltip never wires aria-describedby, so the
                   tooltip is invisible to a screen reader. The name has to be stated. */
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
        {/* once the engine errors nothing will ever arrive, so say that instead of spinning forever */}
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
              /* The row is at the TOP of the picture, so a chip placed above it has nowhere to go and
                 floating-ui rescues it by flipping to the SIDE, which lands the two rightmost chips
                 150 to 220px away from the item they belong to. Naming the placement it would flip to
                 anyway keeps every chip under its own item. */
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
          {/* audio and subtitle pickers live in the player's own settings menu now */}
        </div>
      </div>
    </div>
  )

  const playerLanguage = linked.language ?? readPickedLanguage() ?? browserLanguage()
  return (
    <div css={playerStyle} ref={box} dir="ltr" data-anime={anime === undefined ? undefined : anime ? '1' : '0'}>
      <MediaPlayer
        key={played}
        videoLayer={videoLayer}
        {...source}
        // Served to whoever frames this page, and only them, through @banou/media-player/remote: a
        // watch-together host's followers are made to match this player through it. A tab that opens
        // the embed directly has nobody to serve.
        expose

        // No `title`: the player would draw it full width in a layer of its own, where it cannot see
        // the readout above it and runs underneath it on a narrow screen. The overlay row below
        // carries the filename instead, in the same flex line as the numbers it has to give way to.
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
        normalizeVolume={normalizeVolume}
        onNormalizeVolumeChange={chooseNormalizeVolume}
        preferredAudioLanguage={languages.audio}
        preferredSubtitleLanguage={languages.subtitles}
        alwaysShowSubtitles={languages.alwaysSubtitles}
        onPreferredAudioLanguageChange={(audio) => chooseLanguage({ audio })}
        onPreferredSubtitleLanguageChange={(subtitles) => chooseLanguage({ subtitles })}
        onAlwaysShowSubtitlesChange={(alwaysSubtitles) => chooseLanguage({ alwaysSubtitles })}
        language={playerLanguage && latinDigits(playerLanguage)}
        autoplay={true}
        overlay={overlay}
        downloadedRanges={downloadedRanges}
        // A non-prioritising, fail-fast reader: generating previews walks the whole file, and sharing
        // playback's reader would let it steal download order from the bytes playback is blocked on.
        thumbnailRead={readQuiet}
        onSeek={(fraction) => { if (fileSize) prioritizeFrom(fraction * fileSize) }}
      >
        {/* inside the player, which in fullscreen shows nothing outside itself */}
        {vpn.answer && <div dir={dir} style={{ display: 'contents' }}><VpnWarning inline onAnswer={vpn.answer}/></div>}
        <div dir={dir} ref={setPluginBox} style={{ display: 'contents' }}/>
      </MediaPlayer>
    </div>
  )
}

/**
 * The two things this component can be, chosen by the ROUTE that mounted it.
 *
 * /watch is the player and /download is the download page, and both take the same parameters, so an
 * embedder holding one URL for a release gets the other by swapping the path. Nothing in them
 * can change that: a `mode` parameter used to, and is now neither written nor read.
 *
 * The two are separate COMPONENTS, not two branches inside one, so neither mounts the other's hooks:
 * the player would otherwise register a playback viewer with its own read-window cache behind a page
 * that never plays anything.
 */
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
