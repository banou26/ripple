import { useSyncExternalStore } from 'react'
import { get, update } from 'idb-keyval'

import { SYNC_ACCOUNT_KEY } from './constants'

/** The account tag is null for a copy made before sign-in. */
export type AccountRecord<T> = { account: string | null } & T

/** The tag identifies the account without storing its name again. */
export const accountTag = async (name: string | null): Promise<string | null> => {
  if (!name) return null
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(name)))
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const syncedTag = () => {
  let name: string | null = null
  try { name = localStorage.getItem(SYNC_ACCOUNT_KEY) } catch {}
  return accountTag(name)
}

// While either account is unknown, as before sign-in, the copy belongs to this browser.
const heldFor = <T>(stored: AccountRecord<T> | undefined, tag: string | null) =>
  stored?.account && tag && stored.account !== tag ? undefined : stored

type WriteOptions = {
  tag?: string | null
  fresh?: boolean
  beforeNotify?: () => void
}

/** One record per key, shared across tabs. Only cleanup sees the old account's data on a switch. */
export const syncedStore = <T extends object, View>(
  key: string,
  initial: View,
  show: (held: T | undefined) => View,
  cleanup?: (stored: T | undefined, next: T) => Promise<void>,
) => {
  let shown = initial
  let channel: BroadcastChannel | undefined
  const listeners = new Set<() => void>()

  const reread = async (beforeNotify?: () => void) => {
    const tag = await syncedTag()
    const stored = await get<AccountRecord<T>>(key).catch(() => undefined)
    shown = show(heldFor(stored, tag))
    beforeNotify?.()
    listeners.forEach((listener) => listener())
  }

  const channelOf = () => {
    if (!channel) {
      channel = new BroadcastChannel(key)
      channel.onmessage = () => { void reread() }
    }
    return channel
  }

  const subscribe = (listener: () => void) => {
    channelOf()
    listeners.add(listener)
    if (listeners.size === 1) void reread()
    return () => { listeners.delete(listener) }
  }

  // The merge runs inside one readwrite transaction, so two tabs editing together keep both changes.
  const write = async (
    change: (held: T | undefined, exists: boolean) => T | undefined,
    { tag, fresh, beforeNotify }: WriteOptions = {},
  ) => {
    const account = tag === undefined ? await syncedTag() : tag
    let previous: T | undefined
    let next: T | undefined
    await update<AccountRecord<T> | undefined>(key, (stored) => {
      const data = change(fresh ? undefined : heldFor(stored, account), !!stored)
      if (!data) return stored
      const record = { account: account ?? stored?.account ?? null, ...data }
      // A local edit returns undefined for a no-op. An account merge may yield exactly the stored record.
      if (tag !== undefined && JSON.stringify(record) === JSON.stringify(stored)) return stored
      previous = stored
      next = data
      return record
    })
    if (!next) return
    await cleanup?.(previous, next)
    // The channel never delivers to the sender. Read back the latest edit here too.
    channelOf().postMessage(null)
    await reread(beforeNotify)
  }

  const current = () => shown
  const useValue = () => useSyncExternalStore(subscribe, current)
  return { write, current, subscribe, useValue }
}
