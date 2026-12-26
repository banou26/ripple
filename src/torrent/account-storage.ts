import { account } from '@fkn/lib'
import * as cloudFs from '@fkn/lib/cloud/fs'

/** A timeout returns the fallback. Errors from the operation still reach the caller. */
export const bounded = <T>(work: Promise<T>, fallback: T, ms = 10_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

export const accountInfo = () => bounded(account.info(), null, 4_000).catch(() => null)

export const storageAvailable = async () => {
  try { return await bounded<boolean | null>(cloudFs.available().then(Boolean), null) } catch { return null }
}

export const readAccountText = (path: string) =>
  bounded<string | null>(cloudFs.promises.readFile(path, 'utf8').then(String), null)
