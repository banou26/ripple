import type { TorrentFile } from './types'

/** What a browser decodes from a Blob. */
const IMAGE_RE = /\.(jpe?g|png|gif|webp|avif|bmp|ico)$/i

export const isImage = (name: string): boolean => IMAGE_RE.test(name)

// Synced pictures have always had a .webp suffix, including the original covers and other formats returned by a canvas.
export const thumbnailType = (bytes: Uint8Array): string => {
  const header = String.fromCharCode(...bytes.subarray(0, 12))
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (header.startsWith('RIFF') && header.startsWith('WEBP', 8)) return 'image/webp'
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif'
  if (header.startsWith('BM')) return 'image/bmp'
  if (header.startsWith('\x00\x00\x01\x00')) return 'image/x-icon'
  if (header.startsWith('ftypavif', 4) || header.startsWith('ftypavis', 4)) return 'image/avif'
  return 'application/octet-stream'
}

/** Wider than what plays: libav's thumbnailer also decodes mpeg2, mpeg4 part 2, theora and vc1, unlike the remuxer. */
const VIDEO_RE = /\.(mp4|mkv|webm|avi|mov|m4v|ts|m2ts|mts|flv|wmv|mpg|mpeg|m2v|ogv|3gp|rmvb|vob|divx|asf)$/i

export type ThumbnailSource = {
  /** The engine's file index, never a position in a filtered list. */
  index: number
  kind: 'image' | 'video'
  size: number
  name: string
}

/** Cover art is well under this, and a larger scan is not worth reading for 64px. */
const MAX_IMAGE_BYTES = 16 * 1024 * 1024

/**
 * An image wins over a video, being the release's cover. Pass the torrent's whole file list and narrow it with
 * `eligible`: the index returned is a position in that list, so filtering it first would name another file.
 */
export const pickThumbnailSource = (
  files?: TorrentFile[],
  eligible?: (index: number) => boolean,
): ThumbnailSource | null => {
  if (!files?.length) return null

  let image: ThumbnailSource | null = null
  let video: ThumbnailSource | null = null
  files.forEach((file, index) => {
    if (eligible && !eligible(index)) return
    if (isImage(file.name)) {
      if (file.size > MAX_IMAGE_BYTES) return
      // the largest, since cover art outweighs an icon
      if (!image || file.size > image.size) image = { index, kind: 'image', size: file.size, name: file.name }
      return
    }
    if (VIDEO_RE.test(file.name)) {
      if (!video || file.size > video.size) video = { index, kind: 'video', size: file.size, name: file.name }
    }
  })

  return image ?? video
}

/** What stands in for a torrent's picture. */
export type Glyph = { kind: 'video' | 'file' | 'folder', ext: string | null }

const FOLDER: Glyph = { kind: 'folder', ext: null }

const extensionOf = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase() ?? null

/** Before the files are known only a video extension is trusted: a folder's name often ends in `.WEB` or `.x264`. */
export const glyphFor = (name: string, files?: readonly { name: string, pad?: boolean }[]): Glyph => {
  if (!files) return VIDEO_RE.test(name) ? { kind: 'video', ext: extensionOf(name) } : FOLDER
  const content = files.filter((file) => !file.pad)
  const only = content.length === 1 ? content[0]?.name : undefined
  if (only === undefined) return FOLDER
  return { kind: VIDEO_RE.test(only) ? 'video' : 'file', ext: extensionOf(only) }
}

/** Of [from, to), in bytes. */
export const rangeIsDownloaded = (ranges: [number, number][], from: number, to: number): boolean => {
  if (to <= from) return true
  return ranges.some(([start, end]) => start <= from && end >= to)
}

export const downloadedFraction = (ranges: [number, number][], size: number): number => {
  if (size <= 0) return 0
  return Math.min(1, ranges.reduce((n, [from, to]) => n + Math.max(0, to - from), 0) / size)
}

export type Keyframe = { timestamp: number, pos: number }

/** How far past the first readable keyframe still counts as the opening. */
const OPENING_SECONDS = 300
const ATTEMPTS = 4

/**
 * Best first: the latest one readable in the opening, since a film's first frame is mostly black or a card. Checked over
 * a window of bytes, since a keyframe cut off by the end of a downloaded run fails in libav.
 */
export const readableKeyframes = (
  keyframes: Keyframe[],
  ranges: [number, number][],
  fileSize: number,
  windowBytes = 4 * 1024 * 1024,
): number[] => {
  const readable = keyframes
    .filter((frame) => frame.pos >= 0 && frame.pos < fileSize)
    .filter((frame) => rangeIsDownloaded(ranges, frame.pos, Math.min(frame.pos + windowBytes, fileSize)))
    .sort((a, b) => a.timestamp - b.timestamp)
  const first = readable[0]
  if (!first) return []
  const end = first.timestamp + OPENING_SECONDS
  const best = readable.filter((frame) => frame.timestamp <= end).at(-1) ?? first

  // others follow, since a listed keyframe can still fail to decode
  return [best.timestamp, ...readable.filter((frame) => frame !== best).map((frame) => frame.timestamp)]
    .slice(0, ATTEMPTS)
}
