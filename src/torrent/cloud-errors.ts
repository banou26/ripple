/**
 * Whether a file of the account can never be read again: its bytes fail their check, or they are sealed under a key the
 * account has since reset. Only a new file replaces it, so callers treat it as absent.
 */
export const isUnreadable = (err: unknown): boolean => {
  const message = (err as { message?: string } | null)?.message ?? ''
  return message.startsWith('fkn:e2e-integrity') || message.startsWith('fkn:e2e-stale-epoch')
}
