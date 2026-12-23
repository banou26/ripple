// A sweep stays under a save root: `@fkn/lib` has an OPFS filesystem rooted at the origin, so what is unknown above it
// may be another subsystem's. Only the engine's own probe files are removed there, by their name.

/**
 * Every torrent id `savePathFor` writes: hex v1 or v2, or a base32 v1. The save directory of one this misses is deleted
 * about a minute after the page loads, so `magnet.ts` may make no other shape. Base32 is accepted and not normalised to
 * hex, which would orphan the bytes stored under it.
 */
export const TORRENT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|[a-z2-7]{32})$/i
const HEX_ID = TORRENT_ID_PATTERN

/** Left by `opfsAvailable` when a tab dies between opening the probe and removing it. */
export const PROBE_PREFIX = '.ripple-probe-'

export type DirEntry = { name: string, kind: 'file' | 'directory' }

export type SweepInput = {
  entries: DirEntry[]
  /** Lowercased, of the library and of the session. */
  listedHashes: Set<string>
  claimedNames: Set<string>
  /**
   * False when a torrent at the shared save path cannot be accounted for. Its entries have its own file names, so
   * everything but the hash directories is then left alone.
   */
  attributable: boolean
}

export const planSweep = ({ entries, listedHashes, claimedNames, attributable }: SweepInput): string[] =>
  entries
    .filter(({ name, kind }) => {
      // a claim always wins, including over the hash rule: a release folder may be NAMED like a hash
      if (claimedNames.has(name)) return false
      if (kind === 'directory' && HEX_ID.test(name)) return !listedHashes.has(name.toLowerCase())
      return attributable
    })
    .map(({ name }) => name)

const childrenOf = async (dir: FileSystemDirectoryHandle): Promise<DirEntry[]> => {
  const out: DirEntry[] = []
  for await (const handle of (dir as unknown as { values: () => AsyncIterable<FileSystemHandle> }).values()) {
    out.push({ name: handle.name, kind: handle.kind })
  }
  return out
}

const descend = async (root: FileSystemDirectoryHandle, path: string): Promise<FileSystemDirectoryHandle | null> => {
  let dir: FileSystemDirectoryHandle | null = root
  for (const segment of path.split('/').filter(Boolean)) {
    dir = dir ? await dir.getDirectoryHandle(segment).catch(() => null) : null
  }
  return dir
}

/** A removal that fails, usually on a handle the engine still holds, is left to the next pass. */
export const sweepSaveRoot = async (
  root: FileSystemDirectoryHandle,
  saveRoot: string,
  input: Omit<SweepInput, 'entries'>,
): Promise<string[]> => {
  const dir = await descend(root, saveRoot)
  if (!dir) return []
  const removed: string[] = []
  for (const name of planSweep({ ...input, entries: await childrenOf(dir) })) {
    try {
      await dir.removeEntry(name, { recursive: true })
      removed.push(name)
    } catch { /* still held open, or already gone */ }
  }
  return removed
}

export const sweepProbes = async (root: FileSystemDirectoryHandle): Promise<number> => {
  let removed = 0
  for (const { name, kind } of await childrenOf(root)) {
    if (kind !== 'file' || !name.startsWith(PROBE_PREFIX)) continue
    if (await root.removeEntry(name).then(() => true, () => false)) removed++
  }
  return removed
}
