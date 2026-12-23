export type EmbedMode = 'watch' | 'download'

/** Inclusive, always ascending. */
export type Span = { from: number, to: number }

/**
 * Spans, never one entry per file: `files` comes off a URL an embedding page writes, and expanding `0-2000000000` is a
 * multi-GB allocation. Only `resolveSelection` expands, clamped to the files the torrent has.
 */
export type FileSelection =
  | { kind: 'all' }
  | { kind: 'single', index: number }
  | { kind: 'range', from: number, to: number }
  | { kind: 'list', spans: Span[] }

const int = (raw: string): number | null => {
  // Number('') is 0 and Number(' 1 ') is 1
  if (!/^\d+$/.test(raw.trim())) return null
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) ? value : null
}

/**
 * The `files` grammar: `all`, `3`, `0-4`, or a comma separated mix of the last two. `fileIndex` is the fallback, so
 * swapping /watch for /download on a link downloads the file it was playing. With neither, every file.
 */
export const parseFileSelection = (
  files: string | undefined | null,
  fileIndex: string | undefined | null,
): FileSelection => {
  const raw = files?.trim()
  if (!raw) {
    const single = fileIndex == null ? null : int(fileIndex)
    return single == null ? { kind: 'all' } : { kind: 'single', index: single }
  }
  if (raw.toLowerCase() === 'all') return { kind: 'all' }

  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean)
  const spans: Span[] = []
  for (const part of parts) {
    const dash = part.indexOf('-')
    if (dash > 0) {
      const from = int(part.slice(0, dash))
      const to = int(part.slice(dash + 1))
      if (from == null || to == null) continue
      spans.push({ from: Math.min(from, to), to: Math.max(from, to) })
      continue
    }
    const one = int(part)
    if (one != null) spans.push({ from: one, to: one })
  }

  if (!spans.length) return { kind: 'all' }
  const width = spans.reduce((n, s) => n + (s.to - s.from + 1), 0)
  // `0-0` names one file, so it is a file download rather than a zip of one
  if (width === 1) return { kind: 'single', index: spans[0]!.from }
  if (spans.length === 1) return { kind: 'range', from: spans[0]!.from, to: spans[0]!.to }
  return { kind: 'list', spans }
}

/** Sorted, and without the indices the torrent does not have: the page reports an empty result rather than another file. */
export const resolveSelection = (selection: FileSelection, fileCount: number): number[] => {
  if (fileCount <= 0) return []
  if (selection.kind === 'all') return [...Array(fileCount)].map((_, i) => i)
  if (selection.kind === 'single') {
    const { index } = selection
    return Number.isInteger(index) && index >= 0 && index < fileCount ? [index] : []
  }

  const spans = selection.kind === 'range' ? [{ from: selection.from, to: selection.to }] : selection.spans
  const picked = new Set<number>()
  for (const span of spans) {
    const from = Math.max(0, span.from)
    const to = Math.min(fileCount - 1, span.to)
    for (let i = from; i <= to; i++) picked.add(i)
  }
  return [...picked].sort((a, b) => a - b)
}
