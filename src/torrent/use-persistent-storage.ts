import type { PersistPermission, PersistState } from './storage-permission'

import { useCallback, useEffect, useState } from 'react'

import { permissions, storage } from '@banou/ponyfill'

// The quota is measured on both sides of `persist()`, since what that does differs by engine: see storage-permission.ts.
// Nothing here rejects: the caller is a click handler.

/** A parameter, so a test can hand in its own. The ponyfill already answers 'prompt' where the query cannot be asked. */
type PersistenceApi = {
  storage: {
    persist: () => Promise<boolean>
    persisted: () => Promise<boolean>
    estimate: () => Promise<{ quota?: number }>
  }
  permissions: { query: (descriptor: PermissionDescriptor) => Promise<{ state: PermissionState }> }
}

const PLATFORM: PersistenceApi = { storage, permissions }

// older DOM typings do not list the name
const PERSISTENT_STORAGE = { name: 'persistent-storage' } as PermissionDescriptor

const readQuota = async (api: PersistenceApi): Promise<number | null> =>
  api.storage.estimate().then(({ quota }) => quota ?? null).catch(() => null)

export const readPersistPermission = async (
  api: PersistenceApi = PLATFORM,
): Promise<PersistPermission> => {
  try {
    return (await api.permissions.query(PERSISTENT_STORAGE)).state
  } catch {
    return 'prompt'
  }
}

/**
 * Calls `persist()` unasked only where the permission is already 'granted'. At 'prompt' it could raise Firefox's prompt,
 * which a person gets once, so that call waits for the button.
 */
export const settlePersistence = async (
  api: PersistenceApi = PLATFORM,
): Promise<{ persisted: boolean, permission: PersistPermission, silentlyPersisted: boolean }> => {
  try {
    const permission = await readPersistPermission(api)
    const persisted = await api.storage.persisted()
    if (persisted || permission !== 'granted') return { persisted, permission, silentlyPersisted: false }
    // the ponyfill's `persist()` resolves the state it leaves behind, as `persisted()` would
    const after = await api.storage.persist()
    return { persisted: after, permission, silentlyPersisted: after }
  } catch {
    return { persisted: false, permission: 'prompt', silentlyPersisted: false }
  }
}

export type PersistMeasurement = {
  attempted: boolean
  granted: boolean | null
  quotaBefore: number | null
  quotaAfter: number | null
}

/** `attempted` is true even where the call failed: a button that cannot do anything must not come back. */
export const requestPersistence = async (
  api: PersistenceApi = PLATFORM,
): Promise<PersistMeasurement> => {
  try {
    const quotaBefore = await readQuota(api)
    const granted = await api.storage.persist()
    // both through the ponyfill, as the screen reads it: Chromium's own figure floats upward, which is no grant
    const quotaAfter = await readQuota(api)
    return { attempted: true, granted, quotaBefore, quotaAfter }
  } catch {
    return { attempted: true, granted: false, quotaBefore: null, quotaAfter: null }
  }
}

export type PersistentStorage = PersistState & {
  quotaBefore: number | null
  quotaAfter: number | null
  /** Belongs in the `useStorageUsage` key, or the new quota shows only at its next poll, up to 30 s later. */
  refreshKey: number
  /** Never rejects. */
  request: () => Promise<void>
}

const INITIAL: Omit<PersistentStorage, 'request'> = {
  persisted: false,
  permission: 'prompt',
  attempted: false,
  granted: null,
  quotaBefore: null,
  quotaAfter: null,
  refreshKey: 0,
}

// outlives the page that asked, so a refusal is not offered again on the way back from Settings
let lastAsk: PersistMeasurement | null = null

export const usePersistentStorage = (): PersistentStorage => {
  const [state, setState] = useState(() => ({ ...INITIAL, ...lastAsk }))

  useEffect(() => {
    let cancelled = false
    void settlePersistence().then(({ persisted, permission, silentlyPersisted }) => {
      if (cancelled) return
      setState((prev) => ({
        ...prev,
        persisted,
        permission,
        // a grant can move the quota, so the figures on screen are stale
        refreshKey: silentlyPersisted ? prev.refreshKey + 1 : prev.refreshKey,
      }))
    })
    return () => { cancelled = true }
  }, [])

  const request = useCallback(async () => {
    const measurement = await requestPersistence()
    lastAsk = measurement
    setState((prev) => {
      // a moved quota is worth a new read even without a grant; otherwise it would walk the file system for nothing
      const moved = measurement.quotaAfter !== null && measurement.quotaAfter !== measurement.quotaBefore
      const landed = measurement.granted === true
      return {
        ...prev,
        ...measurement,
        persisted: prev.persisted || landed,
        refreshKey: landed || moved ? prev.refreshKey + 1 : prev.refreshKey,
      }
    })
  }, [])

  return { ...state, request }
}
