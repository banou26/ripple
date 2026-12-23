export const SEEDING_POLICY_KEY = 'ripple:seeding-policy'

export type SeedingPolicy = {
  ratio: number | null
  minutes: number | null
}

export const DEFAULT_SEEDING_POLICY: SeedingPolicy = { ratio: null, minutes: null }

export const DEFAULT_SEED_RATIO = 1
export const MIN_SEED_RATIO = 0.01
export const MAX_SEED_RATIO = 1000

export const DEFAULT_SEED_MINUTES = 60
export const MIN_SEED_MINUTES = 1
export const MAX_SEED_MINUTES = 525_600

export const isSeedRatio = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= MIN_SEED_RATIO && value <= MAX_SEED_RATIO

export const isSeedMinutes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_SEED_MINUTES && value <= MAX_SEED_MINUTES

export const hasSeedingLimit = (policy: SeedingPolicy): boolean =>
  policy.ratio !== null || policy.minutes !== null

const cleanRatio = (value: unknown): number | null => {
  if (!isSeedRatio(value)) return null
  const rounded = Math.round(value * 10_000) / 10_000
  return isSeedRatio(rounded) ? rounded : null
}

export const normalizeSeedingPolicy = (raw: unknown): SeedingPolicy => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_SEEDING_POLICY
  const source = raw as Partial<Record<string, unknown>>
  const ratio = cleanRatio(source.ratio)
  const minutes = isSeedMinutes(source.minutes) ? source.minutes : null
  if (ratio === null && minutes === null) return DEFAULT_SEEDING_POLICY
  return { ratio, minutes }
}

export const sameSeedingPolicy = (a: SeedingPolicy, b: SeedingPolicy): boolean =>
  a.ratio === b.ratio && a.minutes === b.minutes

export const parseSeedRatio = (text: string): number | null => {
  const trimmed = text.trim().replace(',', '.')
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return null
  const rounded = Math.round(value * 10_000) / 10_000
  return isSeedRatio(rounded) ? rounded : null
}

export const parseSeedMinutes = (text: string): number | null => {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return isSeedMinutes(value) ? value : null
}

const defaultGetItem = (key: string): string | null => localStorage.getItem(key)
const defaultSetItem = (key: string, value: string): void => { localStorage.setItem(key, value) }

const listeners = new Set<(policy: SeedingPolicy) => void>()

export const hasStoredSeedingPolicy = (getItem: (key: string) => string | null = defaultGetItem): boolean => {
  try {
    return getItem(SEEDING_POLICY_KEY) !== null
  } catch {
    return false
  }
}

export const readSeedingPolicy = (getItem: (key: string) => string | null = defaultGetItem): SeedingPolicy => {
  try {
    const raw = getItem(SEEDING_POLICY_KEY)
    if (!raw) return DEFAULT_SEEDING_POLICY
    return normalizeSeedingPolicy(JSON.parse(raw))
  } catch {
    return DEFAULT_SEEDING_POLICY
  }
}

export const writeSeedingPolicy = (
  policy: SeedingPolicy,
  setItem: (key: string, value: string) => void = defaultSetItem,
): SeedingPolicy => {
  const normalized = normalizeSeedingPolicy(policy)
  try {
    setItem(SEEDING_POLICY_KEY, JSON.stringify(normalized))
  } catch {}
  if (setItem === defaultSetItem) {
    for (const listener of listeners) listener(normalized)
  }
  return normalized
}

/** Another tab's changes only. */
export const onSeedingPolicyStored = (changed: (policy: SeedingPolicy) => void): (() => void) => {
  const listener = (event: StorageEvent) => {
    if (event.key !== SEEDING_POLICY_KEY && event.key !== null) return
    changed(readSeedingPolicy())
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
}

/** This page's changes and another tab's. */
export const onSeedingPolicyChange = (changed: (policy: SeedingPolicy) => void): (() => void) => {
  listeners.add(changed)
  const offStored = onSeedingPolicyStored(changed)
  return () => {
    listeners.delete(changed)
    offStored()
  }
}

export const shouldStopSeeding = (
  policy: SeedingPolicy,
  stats: { uploaded: number, downloaded: number, held: number, seedingSeconds: number },
): boolean => {
  if (policy.ratio !== null) {
    // qBittorrent's rule: a torrent made or found here downloaded next to nothing, and counts the bytes it holds instead
    const base = stats.downloaded < stats.held * 0.01 ? stats.held : stats.downloaded
    if (base > 0 && stats.uploaded / base >= policy.ratio) return true
  }
  if (policy.minutes !== null && stats.seedingSeconds >= policy.minutes * 60) return true
  return false
}
