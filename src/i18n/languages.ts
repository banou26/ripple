// Imports nothing but the offered list, so that a worker can read it.

import OFFERED_LANGUAGES from './offered.json'

export const LANGUAGE_KEY = 'ripple:language'

export const OFFERED: readonly string[] = OFFERED_LANGUAGES

// a fixed list rather than Intl.Locale's text info, which Firefox lacks
const RIGHT_TO_LEFT = new Set(['ar', 'ckb', 'dv', 'fa', 'he', 'ps', 'sd', 'ug', 'ur', 'yi'])

const browserLanguages = (): readonly string[] => globalThis.navigator?.languages ?? []

const localeOf = (tag: string) => {
  try { return new Intl.Locale(tag) } catch { return undefined }
}

export const isRightToLeft = (tag: string) => RIGHT_TO_LEFT.has(localeOf(tag)?.language ?? '')

/**
 * The offered tag serving the first of `wanted` that any serves: matched exactly, else by language and script once
 * maximized (`zh-TW` finds `zh-Hant`, `pt-PT` finds `pt-BR`, `es-MX` finds `es-419`), else by language alone.
 */
export const bestLanguage = (wanted: readonly string[], offered: readonly string[]): string | undefined => {
  const candidates = offered.flatMap(tag => {
    const locale = localeOf(tag)
    if (!locale) return []
    const { language, script } = locale.maximize()
    return [{ tag, exact: locale.baseName, language, script }]
  })
  for (const tag of wanted) {
    const locale = localeOf(tag)
    if (!locale) continue
    const { language, script } = locale.maximize()
    const hit = candidates.find(candidate => candidate.exact === locale.baseName)
      ?? candidates.find(candidate => candidate.language === language && candidate.script === script)
      ?? candidates.find(candidate => candidate.language === language)
    if (hit) return hit.tag
  }
  return undefined
}

// a pick this browser's storage refused, kept for this tab instead: null for Automatic
let unkept: string | null | undefined

export const readPickedLanguage = (): string | undefined => {
  let kept = unkept
  if (kept === undefined) try { kept = globalThis.localStorage?.getItem(LANGUAGE_KEY) } catch {}
  return kept && OFFERED.includes(kept) ? kept : undefined
}

export const keepPickedLanguage = (language: string | undefined) => {
  try {
    if (language) localStorage.setItem(LANGUAGE_KEY, language)
    else localStorage.removeItem(LANGUAGE_KEY)
    unkept = undefined
  } catch {
    unkept = language ?? null
  }
}

let unitTag = 'en-US'

/**
 * The locale sizes, speeds and durations are written in, any English as US English. Here rather than beside `intl`,
 * since the worker reads it through rate-limits.ts and uptime.ts and must not load react-intl.
 */
export const unitLocale = () => unitTag

export const setUnitLocale = (locale: string) => {
  unitTag = localeOf(locale)?.language === 'en' ? 'en-US' : locale
}

export const automaticLanguage = (languages = browserLanguages(), offered = OFFERED) => bestLanguage(languages, offered) ?? 'en'

// the `language=` of a /watch or /download link: after the `#` first, then in the query, as `linkParams` in
// router/path.ts reads one
const linkedLanguage = () => {
  const { pathname, search, hash } = globalThis.location ?? { pathname: '', search: '', hash: '' }
  return /^\/(?:watch|download)\/?$/.test(pathname)
    ? new URLSearchParams(hash.slice(1)).get('language') ?? new URLSearchParams(search).get('language')
    : null
}

export const uiLanguage = (languages = browserLanguages(), offered = OFFERED, linked = linkedLanguage()) =>
  (linked ? bestLanguage([linked], offered) : undefined) ?? readPickedLanguage() ?? automaticLanguage(languages, offered)

export const latinDigits = (tag: string) => new Intl.Locale(tag, { numberingSystem: 'latn' }).toString()

/**
 * The browser's first language in `shown`'s language and script, so an en-GB browser keeps 26/10/2026 and es-MX keeps
 * 1,234.5, else `shown` itself. Always with latinDigits(): an Egyptian browser writes 1.5 where Egypt's own are ١٫٥.
 */
export const formatLocale = (shown = uiLanguage(), languages = browserLanguages()) => {
  const { language, script } = localeOf(shown)?.maximize() ?? {}
  return latinDigits(languages.find(tag => {
    const locale = localeOf(tag)?.maximize()
    return !!locale && locale.language === language && locale.script === script
  }) ?? shown)
}
