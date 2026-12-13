// Turning a chosen set of files back into the shortest `files=` a URL can carry.
//
// This is the exact inverse of file-selection.ts, and the two are tested against each other: what
// this writes, that must read back as the same set. Kept pure and apart from the panel so the
// grammar can be checked without a browser, a torrent or an engine.

import type { EmbedMode } from './file-selection'

import { encodeMagnetParam } from './magnet-codec'
import { getRoutePath, Route } from './path'
import { OFF, ORIGINAL } from './track-languages'

export { decodeMagnetParam, encodeMagnetParam } from './magnet-codec'

/**
 * The shortest `files=` value naming exactly `indices`, or null when the param should be OMITTED.
 *
 * null means "every file", which is what an absent `files` already means, so leaving it out is both
 * shorter and the thing a reader understands without consulting the grammar.
 *
 * An EMPTY selection returns null too, and that is a widening: it would hand somebody the whole
 * torrent when they asked for none of it. The grammar simply cannot express "no files" (junk and
 * absence both resolve to all), so a caller must never produce one. The panel disables its output
 * at zero rather than emitting a link that means the opposite of what is on screen.
 */
export const compileFileSelection = (indices: number[], fileCount: number): string | null => {
  const picked = [...new Set(indices)].filter((i) => Number.isSafeInteger(i) && i >= 0 && i < fileCount).sort((a, b) => a - b)
  if (!picked.length) return null
  if (picked.length === fileCount) return null

  const parts: string[] = []
  for (let i = 0; i < picked.length;) {
    // walk the run of consecutive indices starting here, so 3,4,5 collapses to "3-5"
    let end = i
    while (end + 1 < picked.length && picked[end + 1] === picked[end]! + 1) end++
    parts.push(i === end ? String(picked[i]) : `${picked[i]}-${picked[end]}`)
    i = end + 1
  }
  return parts.join(',')
}

/**
 * The languages a link names, which every link a page writes from its own carries on: a parameter of this kind is
 * read in `linkLanguages` and nowhere else, and `embedPath` writes every key it is given, so a parameter the link does
 * not name is left out, never undefined. `language` is the embedder's page's, a BCP 47 tag. `audio`, `subtitles` and
 * `alwaysSubtitles` are what the player starts in, ahead of the languages last picked in it (./track-languages.ts): a
 * tag or `original`, a tag or `off`, and `1` or `0`.
 */
export type LinkLanguages = { language?: string, audio?: string, subtitles?: string, alwaysSubtitles?: '0' | '1' }

/**
 * `@banou/media-player`'s languages as it matches them, by language alone (`es-MX` finds `es-419`). It exports none,
 * so tests/router/embed-link.test.ts holds this to the installed player.
 */
const PLAYER_LANGUAGES = new Set([
  'ar', 'cs', 'de', 'el', 'en', 'es', 'fr', 'he', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'ms', 'nl', 'pl', 'pt', 'ro', 'ru', 'sv',
  'th', 'tr', 'uk', 'vi', 'zh',
])

/** `tag` canonical and without extensions, or undefined for one Intl cannot read or a language the player has no text in. */
const playerLanguage = (tag: string) => {
  try {
    const { language, baseName } = new Intl.Locale(tag)
    return PLAYER_LANGUAGES.has(language) ? baseName : undefined
  } catch {
    return undefined
  }
}

/** `value` when it is `word`, else its tag canonical and without extensions, or undefined for one Intl cannot read. */
const trackLanguage = (value: string | null, word: string) => {
  if (value === word) return word
  try {
    return value ? new Intl.Locale(value).baseName : undefined
  } catch {
    return undefined
  }
}

/** Embedder-written text, so nothing of it is handed on as written. */
export const linkLanguages = (params: URLSearchParams): LinkLanguages => {
  const language = playerLanguage(params.get('language') ?? '')
  const audio = trackLanguage(params.get('audio'), ORIGINAL)
  const subtitles = trackLanguage(params.get('subtitles'), OFF)
  const alwaysSubtitles = params.get('alwaysSubtitles')
  return {
    ...language ? { language } : {},
    ...audio ? { audio } : {},
    ...subtitles ? { subtitles } : {},
    ...alwaysSubtitles === '0' || alwaysSubtitles === '1' ? { alwaysSubtitles } : {},
  }
}

/** Optional per-play title hint (`1` -> true, `0` -> false, absent or anything else -> undefined). */
export const linkAnime = (params: URLSearchParams): boolean | undefined => {
  const value = params.get('anime')
  if (value === '1') return true
  if (value === '0') return false
  return undefined
}

/**
 * The first of the browser's languages the player has text in. With none, the player is given no language rather than
 * one it would write only its numbers in (a Finnish browser's `0,5x` among English labels).
 */
export const browserLanguage = () => navigator.languages.map(playerLanguage).find(Boolean)

export type EmbedLink = LinkLanguages & {
  magnet: string
  mode: EmbedMode
  /**
   * Which files the link names. Read in DOWNLOAD mode only.
   *
   * The player never looks at `files` (it reads `fileIndex`), so putting a set on a watch link
   * would be silently ignored and the embed would open whatever the player picked for itself.
   */
  indices?: number[]
  fileCount?: number
  /**
   * The single file a watch link opens, written whenever given, 0 included: a link without one
   * plays the torrent's video file. Ignored in download mode, which uses `indices`.
   */
  fileIndex?: number
  /**
   * Optional per-play title hint (`true` -> `anime=1`, `false` -> `anime=0`, omitted if unknown).
   * Watch links only.
   */
  anime?: boolean
}

/**
 * The `/watch#...` or `/download#...` path for a link, relative to the app root.
 *
 * THE MODE IS THE PATH. A watch link is `/watch`, a download link is `/download`, and the `mode`
 * parameter that used to say which is gone from both halves, written and read.
 *
 * Built through getRoutePath rather than by hand so whichever form the codec picked goes through
 * URLSearchParams. That matters for the legacy fallback, whose base64 can carry `+`, `/` and `=`:
 * written literally into the link a `+` reads back as a space and the magnet fails to decode.
 * The packed form is base64url and needs no escaping, which is part of why it is shorter.
 */
export const embedPath = ({ magnet, mode, indices, fileCount, fileIndex, anime, ...linked }: EmbedLink): string | null => {
  const encoded = encodeMagnetParam(magnet)
  if (encoded === null) return null
  // spread rather than a computed key, so the two parameter names stay distinguishable to the type
  // checker rather than collapsing into one `string`
  const source = encoded.key === 'm' ? { m: encoded.value } : { magnet: encoded.value }
  /**
   * The parameters are ordered by how READABLE each part is, shortest and plainest first.
   *
   * `options` leads, then the packed torrent, then `f` last. The torrent used to lead, back when it
   * was the only thing in the link; now that everything around it is either base64url or an index,
   * putting it first buried the one part of the URL a person can actually parse behind forty
   * characters of noise. A link is read left to right, and truncated from the right.
   */
  const options: { files?: string, fileIndex?: string, anime?: '0' | '1' } = {}
  if (mode === 'download') {
    /*
     * The selection and NOTHING about the files themselves.
     *
     * A link used to carry a compressed copy of the file list so the download page had something to
     * draw before metadata arrived. It is gone: it was advisory, so the page needed a second list
     * that could be drawn but never acted on, and on the common case, a single-file release, it cost
     * 38 per cent of the link to add a file extension. A link now asks for files and says nothing
     * about what they are.
     *
     * `compileFileSelection` already emits nothing for the two cases that need no parameter: every
     * file picked, and a torrent with one file, where those are the same thing.
     */
    const files = compileFileSelection(indices ?? [], fileCount ?? 0)
    if (files) options.files = files
  } else {
    if (fileIndex != null) options.fileIndex = String(fileIndex)
    if (anime !== undefined) options.anime = anime ? '1' : '0'
  }

  // spread order IS the parameters' order: object keys keep insertion order and URLSearchParams preserves it
  return getRoutePath(mode === 'download' ? Route.DOWNLOAD : Route.WATCH, { ...options, ...linked, ...source })
}

/** The absolute link to hand somebody, against the origin this app is served from. */
export const embedUrl = (link: EmbedLink, origin = window.location.origin): string | null => {
  const path = embedPath(link)
  return path === null ? null : origin + path
}

/**
 * The frame to paste into a page.
 *
 * `allow-downloads` is not optional on a download link and is the single most common way for one to
 * fail: nested sandbox flags are the UNION of the embedder's and the frame's, so a frame cannot
 * restore what the page above withheld, and Chrome refuses the download with no event and nothing
 * thrown. `allow-same-origin` is what lets the engine reach its own storage.
 */
export const embedIframe = (link: EmbedLink, origin?: string): string | null => {
  const url = embedUrl(link, origin)
  if (url === null) return null
  const sandbox = ['allow-scripts', 'allow-same-origin', 'allow-popups']
  if (link.mode === 'download') sandbox.push('allow-downloads')
  return [
    `<iframe src="${url}"`,
    `        width="100%" height="480" frameborder="0"`,
    `        allowfullscreen`,
    `        sandbox="${sandbox.join(' ')}"></iframe>`,
  ].join('\n')
}
