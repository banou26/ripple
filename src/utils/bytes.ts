import { unitLocale } from '../i18n/languages'

// Indexed no further than its end: past it `Intl.NumberFormat` throws `Invalid unit argument`, and a .torrent can claim a
// size of 1e18 and up.
const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte']

const formats = new Map<string, Intl.NumberFormat>()

/** Kept: building one costs 11 to 12 us in Chrome and Firefox against 0.5 to reuse it, and a row writes about seven. */
export const numberFormat = (locale: string, options: Intl.NumberFormatOptions): Intl.NumberFormat => {
  const key = locale + JSON.stringify(options)
  let format = formats.get(key)
  if (!format) { format = new Intl.NumberFormat(locale, options); formats.set(key, format) }
  return format
}

// Arabic's short kilobyte is the whole word كيلوبايت beside its megabyte's م.ب, which wraps a column of speeds; its narrow
// form abbreviates each, ك.ب and م.ب
const unitDisplay = (locale: string) => (locale.split('-')[0] === 'ar' ? 'narrow' : 'short')

const sized = (bytes, compact: boolean | undefined, per = '') => {
  if (isNaN(bytes)) return 'NaN'
  const locale = unitLocale()
  const some = bytes >= 1
  const i = some ? Math.min(Math.floor(Math.log(bytes) / Math.log(1000)), UNITS.length - 1) : 0
  return numberFormat(locale, {
    unit: `${UNITS[i]}${per}`,
    notation: 'standard',
    style: 'unit',
    unitDisplay: unitDisplay(locale),
    maximumFractionDigits: i >= 3 ? 2 : 1,
  })
    .format(some ? bytes / Math.pow(1000, i) : 0)
    // CLDR's short form spells the byte out in several languages: English `999 byte`, Portuguese `999 bytes`
    .replace(/bytes?/, some || compact || locale !== 'en-US' ? 'B' : 'bytes')
}

/** `compact` shortens English's `0 bytes` to `0 B`. */
export const getHumanReadableByteString = (bytes, compact?: boolean) => sized(bytes, compact)

export const getHumanReadableSpeed = (bytesPerSecond, compact?: boolean) => sized(bytesPerSecond, compact, '-per-second')

export const writeSpeed = (count: number, unit: 'kilobyte' | 'megabyte' | 'gigabyte') =>
  numberFormat(unitLocale(), {
    unit: `${unit}-per-second`,
    style: 'unit',
    unitDisplay: unitDisplay(unitLocale()),
    useGrouping: false,
    maximumFractionDigits: 1,
  }).format(count)

export const writePercent = (share: number, digits = 0) =>
  numberFormat(unitLocale(), { style: 'percent', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(share)

/** With the capital K of `512 KB/s`, which ripple's English writes in this one place. */
export const getRoundedSpeed = (bytesPerSecond: number) => {
  const mbs = bytesPerSecond / 1_000_000
  if (mbs >= 1000) return writeSpeed(Math.round(mbs / 1000), 'gigabyte')
  if (mbs >= 1) return writeSpeed(Math.round(mbs), 'megabyte')
  return writeSpeed(Math.round(bytesPerSecond / 1000), 'kilobyte').replace('kB', 'KB')
}
