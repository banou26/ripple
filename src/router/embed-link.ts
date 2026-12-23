import type { EmbedMode } from './file-selection'

import { encodeMagnetParam } from './magnet-codec'
import { getRoutePath, Route } from './path'
import { OFF, ORIGINAL } from './track-languages'

export { decodeMagnetParam, encodeMagnetParam } from './magnet-codec'

/**
 * The shortest `files=` value that `parseFileSelection` reads back as exactly `indices`, or null to leave it out, which
 * means every file. An EMPTY selection gives null too, since the grammar cannot say "no files": a caller must never
 * make a link from one.
 */
export const compileFileSelection = (indices: number[], fileCount: number): string | null => {
  const picked = [...new Set(indices)].filter((i) => Number.isSafeInteger(i) && i >= 0 && i < fileCount).sort((a, b) => a - b)
  if (!picked.length) return null
  if (picked.length === fileCount) return null

  const parts: string[] = []
  for (let i = 0; i < picked.length;) {
    let end = i
    while (end + 1 < picked.length && picked[end + 1] === picked[end]! + 1) end++
    parts.push(i === end ? String(picked[i]) : `${picked[i]}-${picked[end]}`)
    i = end + 1
  }
  return parts.join(',')
}

/**
 * The languages a link names. One it does not name is left out, never undefined, since `embedPath` writes every key it
 * is given. `language` is the embedding page's, a BCP 47 tag. The others are what the player starts in, ahead of the
 * languages last picked in it: a tag or `original`, a tag or `off`, and `1` or `0`.
 */
export type LinkLanguages = { language?: string, audio?: string, subtitles?: string, alwaysSubtitles?: '0' | '1' }

// `@banou/media-player`'s languages as it matches them, by language alone (`es-MX` finds `es-419`). It exports none, so
// tests/router/embed-link.test.ts holds this to the installed player.
const PLAYER_LANGUAGES = new Set([
  'ar', 'cs', 'de', 'el', 'en', 'es', 'fr', 'he', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'ms', 'nl', 'pl', 'pt', 'ro', 'ru', 'sv',
  'th', 'tr', 'uk', 'vi', 'zh',
])

const playerLanguage = (tag: string) => {
  try {
    const { language, baseName } = new Intl.Locale(tag)
    return PLAYER_LANGUAGES.has(language) ? baseName : undefined
  } catch {
    return undefined
  }
}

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

export const linkAnime = (params: URLSearchParams): boolean | undefined => {
  const value = params.get('anime')
  if (value === '1') return true
  if (value === '0') return false
  return undefined
}

// With no language the player has text in, it is given none, rather than one it would write only its numbers in (a Finnish
// browser's `0,5x` among English labels).
export const browserLanguage = () => navigator.languages.map(playerLanguage).find(Boolean)

export type EmbedLink = LinkLanguages & {
  magnet: string
  mode: EmbedMode
  /** Download links only: the player never looks at `files`, so a set on a watch link would be silently ignored. */
  indices?: number[]
  fileCount?: number
  /** Watch links only, and written whenever given, 0 included: a link without one plays the torrent's video file. */
  fileIndex?: number
  anime?: boolean
}

/**
 * The path for a link, relative to the app root. Through getRoutePath, so the codec's legacy base64 is escaped: a `+`
 * written literally reads back as a space, and the magnet fails to decode.
 */
export const embedPath = ({ magnet, mode, indices, fileCount, fileIndex, anime, ...linked }: EmbedLink): string | null => {
  const encoded = encodeMagnetParam(magnet)
  if (encoded === null) return null
  // spread rather than a computed key, which TypeScript would widen to `string`
  const source = encoded.key === 'm' ? { m: encoded.value } : { magnet: encoded.value }
  const options: { files?: string, fileIndex?: string, anime?: '0' | '1' } = {}
  if (mode === 'download') {
    const files = compileFileSelection(indices ?? [], fileCount ?? 0)
    if (files) options.files = files
  } else {
    if (fileIndex != null) options.fileIndex = String(fileIndex)
    if (anime !== undefined) options.anime = anime ? '1' : '0'
  }

  // the parameters keep this order: the readable ones first, since a link is read from the left and truncated on the right
  return getRoutePath(mode === 'download' ? Route.DOWNLOAD : Route.WATCH, { ...options, ...linked, ...source })
}

export const embedUrl = (link: EmbedLink, origin = window.location.origin): string | null => {
  const path = embedPath(link)
  return path === null ? null : origin + path
}

/**
 * A download link needs `allow-downloads`: a frame cannot restore what the page above withheld, and Chrome refuses the
 * download with no event and nothing thrown. `allow-same-origin` is what lets the engine reach its own storage.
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
