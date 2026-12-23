import { useEffect, useSyncExternalStore } from 'react'
import { get } from 'idb-keyval'

import type { TorrentClient, TorrentSnapshot } from './client'
import type { Persisted } from './library'

import { GROUP_APPEARANCE_KEY, type StoredAppearance, currentGroupAppearances, groupImageKey, mergeAppearance, subscribeGroupAppearance } from './group-appearance'
import { LIST_KEY } from './library'
import { magnetInfoHash } from './magnet'
import {
  considerThumbnails,
  loadCachedThumbnails,
  restartThumbnails,
  subscribeThumbnails,
  thumbnailFor,
} from './thumbnail-store'

// in dev the build script copies both to /build and vite serves the project root
const libavPaths = () => {
  const origin = new URL(window.location.toString()).origin
  return {
    publicPath: new URL(import.meta.env.DEV ? '/build/' : '/', origin).toString(),
    workerUrl: new URL(`${import.meta.env.DEV ? '/build' : ''}/libav-worker.js`, origin).toString(),
  }
}

/**
 * Mounted once, by the page that owns the list. From the engine's state and not the UI's list, which has no bitfield to
 * tell what can be read.
 */
export const useThumbnailGeneration = (
  client: TorrentClient,
  only?: string,
  /** Which files may supply the picture; see `pickThumbnailSource`. */
  eligible?: (index: number) => boolean,
) => {
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const hashes = only
        ? [only]
        : ((await get<Persisted[]>(LIST_KEY).catch(() => undefined)) ?? []).map((e) => e.infoHash).filter(Boolean)
      const groupKeys = only
        ? []
        : mergeAppearance((await get<StoredAppearance>(GROUP_APPEARANCE_KEY).catch(() => undefined))?.items)
          .flatMap((item) => (item.icon.kind === 'image' ? [groupImageKey(item.id, item.icon.hash)] : []))
      const keys = [...hashes, ...groupKeys]
      if (!cancelled && keys.length) await loadCachedThumbnails(keys).catch(() => {})
    })()
    return () => { cancelled = true }
  }, [only])

  useEffect(() => {
    if (only) return
    const loadGroupImages = () => {
      const keys = currentGroupAppearances().flatMap((item) => (item.icon.kind === 'image' ? [groupImageKey(item.id, item.icon.hash)] : []))
      if (keys.length) void loadCachedThumbnails(keys).catch(() => {})
    }
    loadGroupImages()
    return subscribeGroupAppearance(loadGroupImages)
  }, [only])

  useEffect(() => {
    const paths = libavPaths()
    let cached = new Set<string>()
    // what a reload kept is read before anything is made, or each of those pictures would be made again
    let read = Promise.resolve()
    let snapshots: TorrentSnapshot[] = []
    const offReset = client.onEngineReset(() => { snapshots = []; restartThumbnails() })
    const offState = client.onState((all) => {
      snapshots = only ? all.filter((snapshot) => magnetInfoHash(snapshot.magnet) === only) : all
      const fresh = snapshots
        .map((snapshot) => magnetInfoHash(snapshot.magnet))
        .filter((infoHash): infoHash is string => !!infoHash && !cached.has(infoHash))
      if (fresh.length) {
        cached = new Set([...cached, ...fresh])
        read = read.then(() => loadCachedThumbnails(fresh)).catch(() => {})
      }
      void read.then(() => considerThumbnails(client, snapshots, paths, eligible))
    })
    return () => { offReset(); offState() }
  }, [client, only, eligible])
}

export const useThumbnail = (infoHash: string | undefined): string | null =>
  useSyncExternalStore(subscribeThumbnails, () => thumbnailFor(infoHash))
