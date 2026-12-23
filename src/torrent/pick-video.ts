export const VIDEO_RE = /\.(mp4|mkv|webm|avi|mov|m4v|ts|flv|wmv|mpg|mpeg|ogv)$/i

/**
 * Also true while the files of a magnet are not known. `hasPlayableFile` in `watch.ts` is false then: a row must not
 * offer files it does not have.
 */
export const canOfferWatch = (files?: readonly { name: string }[]): boolean =>
  !files || files.some((file) => VIDEO_RE.test(file.name))

/**
 * A place in the list given, which is the engine's file index only while the list has its pads. They are skipped and not
 * filtered out: a pad can be the largest file, and filtering would renumber the rest.
 */
export const pickVideoFile = (files?: readonly { name: string, size: number, pad?: boolean }[]): number => {
  if (!files?.length) return 0
  let best = -1, bestSize = -1
  files.forEach((f, i) => { if (!f.pad && VIDEO_RE.test(f.name) && f.size > bestSize) { best = i; bestSize = f.size } })
  if (best >= 0) return best
  files.forEach((f, i) => { if (!f.pad && f.size > bestSize) { best = i; bestSize = f.size } })
  return best < 0 ? 0 : best
}
