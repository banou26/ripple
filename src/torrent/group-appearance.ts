import { useRef, useSyncExternalStore } from 'react'

import { syncedStore, type AccountRecord } from './synced-store'
import { forgetThumbnail, saveCustomThumbnail, shrinkThumbnail, subscribeThumbnails, thumbnailFor } from './thumbnail-store'

export const PRESET_ICONS = [
  'folder', 'film', 'tv', 'music', 'gamepad', 'book', 'image', 'archive', 'code', 'star', 'heart', 'globe',
] as const

export type PresetIconId = typeof PRESET_ICONS[number]

export type GroupIcon =
  | { kind: 'default' }
  | { kind: 'preset', icon: PresetIconId }
  | { kind: 'image', hash: string }

export type GroupAppearance = {
  id: string
  icon: GroupIcon
  updatedAt: number
}

type Appearance = { items: GroupAppearance[] }
export type StoredAppearance = AccountRecord<Appearance>

export const GROUP_APPEARANCE_KEY = 'ripple:group-appearance'
export const GROUP_APPEARANCE_PATH = 'ripple/group-appearance.json'

export const groupImageKey = (id: string, hash: string) => `group:${id}:${hash}`

const PRESET_SET = new Set<string>(PRESET_ICONS)
const HASH_RE = /^[0-9a-f]{16}$/
const isTime = (value: unknown): value is number => Number.isSafeInteger(value)
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const validIcon = (raw: unknown): GroupIcon | null => {
  const icon = raw as Partial<GroupIcon> | null
  if (icon?.kind === 'default') return { kind: 'default' }
  if (icon?.kind === 'preset' && typeof icon.icon === 'string' && PRESET_SET.has(icon.icon)) {
    return { kind: 'preset', icon: icon.icon }
  }
  if (icon?.kind === 'image' && typeof icon.hash === 'string' && HASH_RE.test(icon.hash)) {
    return { kind: 'image', hash: icon.hash }
  }
  return null
}

const checked = (raw: unknown): GroupAppearance | null => {
  const entry = raw as Partial<GroupAppearance> | null
  if (typeof entry?.id !== 'string' || !entry.id || !isTime(entry.updatedAt)) return null
  const icon = validIcon(entry.icon)
  if (!icon) return null
  return { id: entry.id, icon, updatedAt: entry.updatedAt }
}

const later = (a: GroupAppearance, b: GroupAppearance): GroupAppearance => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b
  return JSON.stringify(a.icon) > JSON.stringify(b.icon) ? a : b
}

export const mergeAppearance = (...sources: unknown[]): GroupAppearance[] => {
  const byId = new Map<string, GroupAppearance>()
  for (const source of sources) {
    if (!Array.isArray(source)) continue
    for (const raw of source) {
      const entry = checked(raw)
      if (!entry) continue
      const was = byId.get(entry.id)
      byId.set(entry.id, was ? later(was, entry) : entry)
    }
  }
  return [...byId.values()].sort((a, b) => order(a.id, b.id))
}

export const DEFAULT_ICON: GroupIcon = { kind: 'default' }

export const activeGroupImageKeys = (items: readonly GroupAppearance[]): string[] =>
  items.flatMap((item) => item.icon.kind === 'image' ? [groupImageKey(item.id, item.icon.hash)] : [])

const display = (held?: Appearance) => {
  const items = mergeAppearance(held?.items)
  const icons = new Map(items.filter((item) => item.icon.kind !== 'default').map((item) => [item.id, item.icon]))
  return { items, icons }
}

const store = syncedStore(GROUP_APPEARANCE_KEY, display(), display, async (stored, next) => {
  const kept = new Set(activeGroupImageKeys(next.items))
  for (const key of activeGroupImageKeys(mergeAppearance(stored?.items))) {
    if (!kept.has(key)) await forgetThumbnail(key).catch(() => {})
  }
})

export const subscribeGroupAppearance = store.subscribe
export const currentGroupAppearance = (): ReadonlyMap<string, GroupIcon> => store.current().icons
export const currentGroupAppearances = (): readonly GroupAppearance[] => store.current().items
export const useGroupAppearance = (): ReadonlyMap<string, GroupIcon> => store.useValue().icons

export const takeGroupAppearance = async (tag: string | null, incoming: unknown, fresh = false): Promise<GroupAppearance[]> => {
  let items: GroupAppearance[] = []
  await store.write((held, exists) => {
    items = mergeAppearance(held?.items, incoming)
    return exists || items.length ? { items } : undefined
  }, { tag, fresh })
  return items
}

/**
 * Resolves to the previous picture key for account cleanup. An untouched default must leave room for an icon
 * another device chose before this one received it.
 */
export const setGroupIcon = async (id: string, icon: GroupIcon): Promise<string | null> => {
  let previousKey: string | null = null
  await store.write((held) => {
    const items = mergeAppearance(held?.items)
    const prev = items.find((item) => item.id === id)
    if (JSON.stringify(prev?.icon ?? DEFAULT_ICON) === JSON.stringify(icon)) return undefined
    if (prev?.icon.kind === 'image') previousKey = groupImageKey(id, prev.icon.hash)
    const at = Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1)
    return { items: mergeAppearance(items, [{ id, icon, updatedAt: at }]) }
  })
  return previousKey
}

const imageHash = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return [...digest].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('')
}

export const saveGroupImage = async (id: string, file: Blob): Promise<{ hash: string, previousKey: string | null }> => {
  const shrunk = await shrinkThumbnail(file)
  const hash = await imageHash(shrunk)
  await saveCustomThumbnail(groupImageKey(id, hash), shrunk)
  const previousKey = await setGroupIcon(id, { kind: 'image', hash })
  return { hash, previousKey }
}

export const clearGroupAppearance = (id: string): Promise<string | null> =>
  setGroupIcon(id, DEFAULT_ICON)

/** Up to 4, the same array while they do not change, as `useSyncExternalStore` needs. */
export const useGroupPreviewThumbnails = (infoHashes: readonly string[]): string[] => {
  const cached = useRef<{ sig: string, urls: string[] }>({ sig: '', urls: [] })
  return useSyncExternalStore(subscribeThumbnails, () => {
    const urls: string[] = []
    for (const infoHash of infoHashes) {
      const url = thumbnailFor(infoHash)
      if (!url) continue
      urls.push(url)
      if (urls.length === 4) break
    }
    const sig = urls.join('\0')
    if (sig === cached.current.sig) return cached.current.urls
    cached.current = { sig, urls }
    return urls
  })
}
