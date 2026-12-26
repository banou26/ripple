import type { Torrent } from './types'

import { defineMessage, defineMessages } from 'react-intl'

import { ownsItsDirectory } from './library'
import { hexInfoHash } from './magnet'
import { chosenFiles, contentFiles } from './types'

/** "Temporary" in the interface, never "cache" or "ephemeral": it names what it costs the person. */
export const TEMPORARY_HINT = defineMessage({ id: 'May be deleted to free space. Open options to keep it.', defaultMessage: 'May be deleted to free space. Open options to keep it.' })

export const INCOMPLETE_HINT = defineMessage({
  id: 'Not all of this torrent is downloaded. Open options to download the rest.',
  defaultMessage: 'Not all of this torrent is downloaded. Open options to download the rest.',
})

/**
 * Whether Ripple may delete this torrent's files once it is temporary, by the budget pass's own rule: never one in the
 * person's folder, made from their own files, or at the shared root. Only such a one is marked as one that may go.
 */
export const reclaimable = (t: Pick<Torrent, 'infoHash' | 'stats'>): boolean =>
  ownsItsDirectory(t.stats?.savePath, t.infoHash)

/** In the Show menu's order. Every value past `temporary` is a `TorrentState`. */
export const FILTERS = ['all', 'library', 'temporary', 'downloading', 'seeding', 'completed', 'paused', 'missing', 'retrying'] as const

export type ListFilter = typeof FILTERS[number]

export const FILTER_LABEL = defineMessages<ListFilter>({
  all: { id: 'All', defaultMessage: 'All' },
  library: { id: 'Kept', defaultMessage: 'Kept' },
  temporary: { id: 'Temporary#filter', defaultMessage: 'Temporary', description: 'filter' },
  downloading: { id: 'Downloading#filter', defaultMessage: 'Downloading', description: 'filter' },
  seeding: { id: 'Seeding#filter', defaultMessage: 'Seeding', description: 'filter' },
  completed: { id: 'Completed#filter', defaultMessage: 'Completed', description: 'filter' },
  paused: { id: 'Paused#filter', defaultMessage: 'Paused', description: 'filter' },
  missing: { id: 'Not on this device#filter', defaultMessage: 'Not on this device', description: 'filter' },
  retrying: { id: 'Retrying#filter', defaultMessage: 'Retrying', description: 'filter' },
})

/** A row that joins no library entry has the flag undefined, and counts as kept. */
export const isTemporary = (t: Torrent): boolean => t.ephemeral === true

export type ListGroup = 'active' | 'paused' | 'done' | 'missing'

export const LIST_GROUPS: readonly ListGroup[] = ['active', 'paused', 'done', 'missing']

export const GROUP_LABEL = defineMessages<ListGroup>({
  active: { id: 'Downloading#heading', defaultMessage: 'Downloading', description: 'heading' },
  paused: { id: 'Paused#heading', defaultMessage: 'Paused', description: 'heading' },
  done: { id: 'Done#heading', defaultMessage: 'Done', description: 'heading' },
  // the filter's words name a group, where the bare id is the sentence a row's line says
  missing: FILTER_LABEL.missing,
})

/** Queued, waiting, checking, retrying and `starting` rows are downloads still to finish. */
export const groupOf = (t: Pick<Torrent, 'state'>): ListGroup =>
  t.state === 'missing' ? 'missing'
  : t.state === 'paused' ? 'paused'
  : t.state === 'seeding' || t.state === 'completed' ? 'done'
  : 'active'

/** A null group has no heading. */
export type CardGroup<T> = { group: ListGroup | null, rows: T[] }

export type CollapsedGroups = ReadonlySet<ListGroup>

export const NO_COLLAPSED: CollapsedGroups = new Set()

export const toggleCollapsed = <K extends string>(collapsed: ReadonlySet<K>, group: K): ReadonlySet<K> => {
  const next = new Set(collapsed)
  if (!next.delete(group)) next.add(group)
  return next
}

const shows = (filter: ListFilter, t: Torrent): boolean =>
  filter === 'all' || (filter === 'library' ? !isTemporary(t) : filter === 'temporary' ? isTemporary(t) : t.state === filter)

export const visibleTorrents = (all: readonly Torrent[], filter: ListFilter): Torrent[] => all.filter((t) => shows(filter, t))

export const filterCounts = (all: readonly Torrent[]): Record<ListFilter, number> =>
  Object.fromEntries(FILTERS.map((f) => [f, all.filter((t) => shows(f, t)).length])) as Record<ListFilter, number>

/**
 * `chosen` is offered even once it shows no row, so the menu names what emptied the list. Kept goes only with Temporary,
 * since without it Kept shows what All does.
 */
export const offeredFilters = (counts: Record<ListFilter, number>, chosen: ListFilter): ListFilter[] =>
  FILTERS.filter((f) => f === 'all' || f === chosen || (counts[f] > 0 && (f !== 'library' || counts.temporary > 0)))

export type SortKey = 'added' | 'custom' | 'name' | 'size' | 'progress' | 'down' | 'up' | 'peers' | 'eta'
export type SortDir = 'asc' | 'desc'

export const SORT_LABEL = defineMessages<SortKey>({
  added: { id: 'Date added', defaultMessage: 'Date added' },
  custom: { id: 'Custom', defaultMessage: 'Custom' },
  name: { id: 'Name', defaultMessage: 'Name' },
  size: { id: 'Size', defaultMessage: 'Size' },
  progress: { id: 'Progress', defaultMessage: 'Progress' },
  down: { id: 'Download speed', defaultMessage: 'Download speed' },
  up: { id: 'Upload speed', defaultMessage: 'Upload speed' },
  peers: { id: 'Peers', defaultMessage: 'Peers' },
  eta: { id: 'Time left', defaultMessage: 'Time left' },
})

/** The direction each key starts in. */
export const NATURAL_DIR: Record<SortKey, SortDir> = {
  added: 'desc',
  custom: 'asc',
  name: 'asc',
  size: 'desc',
  progress: 'desc',
  down: 'desc',
  up: 'desc',
  peers: 'desc',
  eta: 'asc',
}

type SortFields = Pick<Torrent, 'state' | 'addedAt' | 'etaSeconds' | 'down' | 'up' | 'peers' | 'progress' | 'size' | 'files' | 'wantedFiles'>

/** The chosen files' size when only some are chosen. */
export const torrentSize = (t: Pick<Torrent, 'size' | 'files' | 'wantedFiles'>): number => {
  if (!t.wantedFiles) return t.size
  const chosen = chosenFiles(t)
  return chosen.length < contentFiles(t.files).length ? chosen.reduce((sum, f) => sum + f.size, 0) : t.size
}

const rank = ({ state }: SortFields) => state === 'missing' ? 2 : state === 'starting' ? 1 : 0

/** Groups and individual torrents sort by the same fields. Rows without a value come last in either direction. */
export const compareRows = <T>(key: SortKey, dir: SortDir, row: {
  fields: (item: T) => SortFields
  name: (item: T) => string
  id: (item: T) => string
  position: (item: T) => number | undefined
}) => {
  const value = (item: T, fields: SortFields) => {
    switch (key) {
      case 'custom': return row.position(item)
      case 'name': return row.name(item)
      case 'added': return fields.addedAt
      case 'eta': return fields.etaSeconds
      case 'size': {
        const size = torrentSize(fields)
        return size > 0 ? size : undefined
      }
      default: return rank(fields) ? undefined : fields[key]
    }
  }
  return (a: T, b: T) => {
    const left = row.fields(a)
    const right = row.fields(b)
    const difference = rank(left) - rank(right)
    if (difference) return difference
    const x = value(a, left)
    const y = value(b, right)
    if (x === undefined && y !== undefined) return 1
    if (y === undefined && x !== undefined) return -1
    const order = typeof x === 'string' && typeof y === 'string'
      ? x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' })
      : typeof x === 'number' && typeof y === 'number' ? x - y : 0
    if (order) return dir === 'asc' ? order : -order
    return (right.addedAt ?? 0) - (left.addedAt ?? 0) || row.id(a).localeCompare(row.id(b))
  }
}

export const compareTorrents = (key: SortKey, dir: SortDir, customRank?: ReadonlyMap<string, number>) =>
  compareRows<Torrent>(key, dir, {
    fields: (t) => t,
    name: (t) => t.name,
    id: (t) => t.id,
    position: (t) => (t.infoHash ? customRank?.get(`t:${t.infoHash}`) : undefined) ?? customRank?.get(`t:${t.id}`),
  })

/** Keys whose value changes by itself, twice a second. */
export const VOLATILE_KEYS: readonly SortKey[] = ['down', 'up', 'peers', 'progress', 'eta']

export const isVolatile = (key: SortKey): boolean => VOLATILE_KEYS.includes(key)

export const REORDER_QUIET_MS = 2_000
export const REORDER_CEILING_MS = 10_000

/**
 * Whether to sort again now. The order is held still for a moment, and under a pointer, so a button does not move away
 * from it, but never past the ceiling, or the list would contradict its own numbers.
 */
export const shouldReorder = (
  { viewChanged, idsChanged, volatile, interacting, sinceMs }: {
    viewChanged: boolean
    idsChanged: boolean
    volatile: boolean
    interacting: boolean
    sinceMs: number
  },
): boolean =>
  viewChanged
  || idsChanged
  || !volatile
  || sinceMs > REORDER_CEILING_MS
  || (sinceMs > REORDER_QUIET_MS && !interacting)

export const LIST_FILTER_KEY = 'ripple:list-filter'
export const LIST_SORT_KEY = 'ripple:list-sort'
export const LIST_VIEW_KEY = 'ripple:list-view'
export const LIST_EXPANDED_GROUPS_KEY = 'ripple:list-expanded-groups'
export const LIST_COLLAPSED_KEY = 'ripple:list-collapsed'

export type ViewMode = 'cards' | 'table'

const isFilter = (v: unknown): v is ListFilter => (FILTERS as readonly unknown[]).includes(v)
const isView = (v: unknown): v is ViewMode => v === 'cards' || v === 'table'
const isKey = (v: unknown): v is SortKey => typeof v === 'string' && v in SORT_LABEL
const isDir = (v: unknown): v is SortDir => v === 'asc' || v === 'desc'
const isListGroup = (v: unknown): v is ListGroup => (LIST_GROUPS as readonly unknown[]).includes(v)

export const readCollapsed = (read: (key: string) => string | null): CollapsedGroups => {
  try {
    const picked = (read(LIST_COLLAPSED_KEY) ?? '').split(',').filter(isListGroup)
    return picked.length ? new Set(picked) : NO_COLLAPSED
  } catch { return NO_COLLAPSED }
}

export const writeCollapsed = (collapsed: CollapsedGroups): string =>
  LIST_GROUPS.filter((g) => collapsed.has(g)).join(',')

export const readFilter = (read: (key: string) => string | null): ListFilter => {
  try { const v = read(LIST_FILTER_KEY); return isFilter(v) ? v : 'all' } catch { return 'all' }
}

export type ExpandedGroups = ReadonlySet<string>

export const NO_EXPANDED: ExpandedGroups = new Set()

export const toggleExpandedGroup = (expanded: ExpandedGroups, groupId: string): ExpandedGroups => {
  const next = new Set(expanded)
  if (!next.delete(groupId)) next.add(groupId)
  return next
}

export const readExpandedGroups = (read: (key: string) => string | null): ExpandedGroups => {
  try {
    const raw = read(LIST_EXPANDED_GROUPS_KEY)
    if (!raw) return NO_EXPANDED
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return NO_EXPANDED
    const ids = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
    return ids.length ? new Set(ids) : NO_EXPANDED
  } catch { return NO_EXPANDED }
}

export const writeExpandedGroups = (expanded: ExpandedGroups): string =>
  JSON.stringify([...expanded].sort())

export const readView = (read: (key: string) => string | null): ViewMode => {
  try { const v = read(LIST_VIEW_KEY); return isView(v) ? v : 'cards' } catch { return 'cards' }
}

export const DEFAULT_SORT: { key: SortKey, dir: SortDir } = { key: 'added', dir: 'desc' }

export const readSort = (read: (key: string) => string | null): { key: SortKey, dir: SortDir } => {
  try {
    const [key, dir] = (read(LIST_SORT_KEY) ?? '').split(':')
    return isKey(key) && isDir(dir) ? { key, dir } : DEFAULT_SORT
  } catch { return DEFAULT_SORT }
}

export const writeSort = (key: SortKey, dir: SortDir): string => `${key}:${dir}`

export const matchesSearch = (t: Torrent, text: string): boolean => {
  const typed = text.trim().toLowerCase()
  return t.name.toLowerCase().includes(typed)
    || (!!t.infoHash && [t.infoHash.toLowerCase(), hexInfoHash(t.infoHash)].some((hash) => hash.startsWith(typed)))
}
