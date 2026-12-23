// Where a file's audio and video lie apart, libav walks two or three cursors a few kB at a time and drops a 2.5 MB buffer
// at each step. Holding the last reads took a 139 MB file from 952.5 MB of reads to 57.6 MB, over local HTTP.
//
// A window is one read, never more: a torrent's read waits for its pieces, and only one READ_SIZE of them is deadlined
// (stream-plan.ts). A hit may be shorter than asked, which ffmpeg takes.

/** One for each cursor of a two-region walk, and one spare. */
export const WINDOW_COUNT = 3

type Held = { start: number, bytes: ArrayBuffer }

export type ReadWindowStore = {
  /** the requested range if any window covers its start, clipped to that window's end, else null */
  get: (offset: number, size: number) => ArrayBuffer | null
  put: (offset: number, bytes: ArrayBuffer) => void
  clear: () => void
  readonly stats: { hits: number, partial: number, misses: number }
}

export const makeReadWindowStore = (
  { windowCount = WINDOW_COUNT }: { windowCount?: number } = {},
): ReadWindowStore => {
  // most-recently-used last, so the shift below evicts the coldest window
  let held: Held[] = []
  const stats = { hits: 0, partial: 0, misses: 0 }

  return {
    stats,
    get: (offset, size) => {
      if (size <= 0) return null
      const found = held.find(w => offset >= w.start && offset < w.start + w.bytes.byteLength)
      if (!found) {
        stats.misses++
        return null
      }
      held.splice(held.indexOf(found), 1)
      held.push(found)
      const from = offset - found.start
      const take = Math.min(size, found.bytes.byteLength - from)
      if (take < size) stats.partial++
      else stats.hits++
      return found.bytes.slice(from, from + take)
    },
    put: (offset, bytes) => {
      if (bytes.byteLength === 0) return
      held.push({ start: offset, bytes })
      while (held.length > windowCount) held.shift()
    },
    clear: () => {
      held = []
      stats.hits = 0
      stats.partial = 0
      stats.misses = 0
    },
  }
}
