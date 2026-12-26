import { isNotFound } from '@fkn/lib/cloud/fs/errors'

export const isLocked = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'FKN_E2E_LOCKED'

/** An older broker can report absence in the message alone. A failed read must never start an empty backup. */
export const isAbsent = (err: unknown): boolean => {
  const message = (err as { message?: string } | null)?.message ?? String(err)
  return isNotFound(err) || /not found/i.test(message) || /\(404\)/.test(message)
}

/**
 * The file can never be read again: its bytes fail their check, or their key was reset. Only a new file replaces it, so
 * callers treat it as absent.
 */
export const isUnreadable = (err: unknown): boolean => {
  const message = (err as { message?: string } | null)?.message ?? ''
  return message.startsWith('fkn:e2e-integrity') || message.startsWith('fkn:e2e-stale-epoch')
}
