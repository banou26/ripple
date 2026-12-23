import { useEffect, useState } from 'react'

import { storage } from '@banou/ponyfill'

import { keptReserve } from './storage-budget'

export type StorageUsage = {
  /** Counts in the room kept for temporary films ({@link keptReserve}). Past the limit only when the measurement is. */
  usedBytes: number
  /**
   * A budget the browser picks, not a share of free disk: 10 GiB on Chrome 151 with 2.8 TiB free, 2 and 12 GiB elsewhere.
   * On Firefox a granted `storage.persist()` raises it (12 GB to 3.97 TB, 2026-09-01), on Chromium nothing did. See
   * storage-permission.ts.
   */
  limitBytes: number
}

// absolute, not a percentage: what fails is a single piece write
export const LOW_STORAGE_BYTES = 2_000_000_000

const POLL_MS = 30_000

export const useStorageUsage = (refreshKey: unknown): StorageUsage | null => {
  const [usage, setUsage] = useState<StorageUsage | null>(null)

  useEffect(() => {
    // no guard: without a Storage API the ponyfill answers an empty estimate, which the check for a quota below catches
    let cancelled = false

    const read = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        // the ponyfill measures it, since Chrome 151 reported 752 bytes for 1.78 GB of torrent data
        const estimate = await storage.estimate()
        if (cancelled || !estimate.quota || estimate.usage === undefined) return
        const reserved = estimate.usage + keptReserve(estimate.quota)
        setUsage({ usedBytes: Math.max(estimate.usage, Math.min(estimate.quota, reserved)), limitBytes: estimate.quota })
        // never asks for `storage.persist()`: Firefox shows its prompt once, which is kept for the storage warning
      } catch { }
    }

    void read()
    const timer = window.setInterval(() => { void read() }, POLL_MS)
    const onVisible = () => { void read() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshKey])

  return usage
}
