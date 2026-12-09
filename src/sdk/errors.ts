/** Error codes surfaced by the `@banou/ripple` client library. */
export type RippleErrorCode =
  | 'unavailable'
  | 'outdated'
  | 'invalid'
  | 'not-found'
  | 'aborted'
  | 'storage-full'
  | 'storage-unavailable'
  | 'disposed'
  | 'failed'

/** Error instance tagged with a machine-readable {@link RippleErrorCode}. */
export type RippleError = Error & { code: RippleErrorCode }

/** Creates a typed {@link RippleError}. */
export const rippleError = (code: RippleErrorCode, message: string): RippleError =>
  Object.assign(new Error(message), { code })

const RIPPLE_ERROR_CODES = new Set<string>([
  'unavailable',
  'outdated',
  'invalid',
  'not-found',
  'aborted',
  'storage-full',
  'storage-unavailable',
  'disposed',
  'failed',
])

/** Returns true when `value` is an Error carrying a Ripple error code. */
export const isRippleError = (value: unknown): value is RippleError => {
  if (!(value instanceof Error)) return false
  const code = (value as { code?: unknown }).code
  return typeof code === 'string' && RIPPLE_ERROR_CODES.has(code)
}
