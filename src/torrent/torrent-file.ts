import { padLengthFor } from './make-torrent'
import { magnetInfoHash, magnetName } from './magnet'

export type ShareSubject = {
  magnet: string
  name: string
  size: number
  /** Null for a magnet. `index` is the engine's, which counts the pads left out here, as a link's `files=` does. */
  files: { name: string, size: number, index: number }[] | null
  /** Pads included: `compileFileSelection` drops every index at or above the count it is given. */
  fileCount: number
  /** Gets no share link, since its tracker address carries the member's own key. A magnet cannot say: false. */
  private: boolean
}

const DICT = 0x64
const LIST = 0x6c
const INT = 0x69
const END = 0x65
const COLON = 0x3a
const ZERO = 0x30
const NINE = 0x39

export type Bencode = number | Uint8Array | Bencode[] | Map<string, Bencode>

/** The value at `i` and the offset just past it. Throws on malformed input. */
export const decode = (b: Uint8Array, i: number): [Bencode, number] => {
  if (i >= b.length) throw new Error('truncated')
  const kind = b[i]

  if (kind === INT) {
    const end = b.indexOf(END, i + 1)
    if (end < 0) throw new Error('unterminated integer')
    return [Number(new TextDecoder().decode(b.subarray(i + 1, end))), end + 1]
  }

  if (kind === LIST) {
    const out: Bencode[] = []
    let at = i + 1
    while (at < b.length && b[at] !== END) {
      const [value, next] = decode(b, at)
      out.push(value)
      at = next
    }
    if (at >= b.length) throw new Error('unterminated list')
    return [out, at + 1]
  }

  if (kind === DICT) {
    const out = new Map<string, Bencode>()
    let at = i + 1
    while (at < b.length && b[at] !== END) {
      const [key, afterKey] = decode(b, at)
      if (!(key instanceof Uint8Array)) throw new Error('dict key is not a string')
      const [value, next] = decode(b, afterKey)
      out.set(new TextDecoder().decode(key), value)
      at = next
    }
    if (at >= b.length) throw new Error('unterminated dict')
    return [out, at + 1]
  }

  let at = i
  let length = 0
  let digits = 0
  while (at < b.length && b[at]! >= ZERO && b[at]! <= NINE) {
    length = length * 10 + (b[at]! - ZERO)
    at += 1
    digits += 1
    if (digits > 12) throw new Error('absurd string length')
  }
  if (digits === 0 || b[at] !== COLON) throw new Error('not a bencode value')
  const start = at + 1
  const end = start + length
  if (end > b.length) throw new Error('string runs past the end')
  return [b.subarray(start, end), end]
}

const text = (value: Bencode | undefined): string | undefined =>
  value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined

const cleaned = (part: string): string => {
  const kept = part.replace(/[/\\\u200e\u200f\u202a-\u202e]/g, '').replace(/[\0-\x1f]/g, '_')
  return /^\.{1,2}$/.test(kept) ? '' : kept
}

/**
 * One part of a path, as the engine keeps it (`sanitize_append_path_element` in its torrent_info.cpp): without a slash and
 * seven of the letters that turn the reading direction, with `_` for a control letter and for a part that leaves nothing.
 * Files are also written at these paths, where the engine then looks for them, so nothing else may change.
 */
export const enginePart = (part: string): string => cleaned(part) || '_'

// the .utf-8 keys first, as the engine does: an older program wrote its own encoding under the plain ones
const nameOf = (info: Map<string, Bencode>): string => cleaned(text(info.get('name.utf-8')) ?? text(info.get('name')) ?? '')
const pathOf = (entry: Map<string, Bencode>): string[] | null => {
  const path = entry.get('path.utf-8') ?? entry.get('path')
  return Array.isArray(path) ? path.map((part) => enginePart(text(part) ?? '')) : null
}

/** `attr` is a string of flag letters (BEP 47). */
const flags = (entry: Map<string, Bencode>): string => text(entry.get('attr')) ?? ''
/** A link has no bytes to the engine, whatever its entry says. */
const sizeOf = (entry: Map<string, Bencode>) => (flags(entry).includes('l') ? 0 : entry.get('length'))

/**
 * Paths that differ only in the case of A to Z, or a file named as a folder is, are one path to the engine: it writes a
 * number into the later file's name (`resolve_duplicate_filenames`).
 */
const apart = <F extends { name: string }>(files: F[]): F[] => {
  const key = (path: string) => path.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())
  const taken = new Set(files.flatMap(({ name }) => [...name.matchAll(/\//g)].map(({ index }) => key(name.slice(0, index)))))
  return files.map((file) => {
    let name = file.name
    for (let n = 1; taken.has(key(name)); n++) name = file.name.replace(/(\.[^./]*)?$/, `.${n}$&`)
    taken.add(key(name))
    return { ...file, name }
  })
}

const hex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * A v2-only `file tree` as the engine numbers it: libtorrent makes a file list from the tree with a pad after every file
 * that ends off a piece boundary, and an index counts those. A node with an empty string key is a file.
 */
const fromFileTree = (
  tree: Bencode,
  name: string,
  pieceLength: number,
): { files: { name: string, size: number, index: number }[], fileCount: number } => {
  const out: { name: string, size: number, index: number }[] = []
  // libtorrent leaves the name out of the path when the top level is one single file (`extract_files2`), and
  // copy-source.ts writes to these paths, where the engine then looks
  const entries = tree instanceof Map ? [...tree.values()] : []
  const only = entries.length === 1 ? entries[0] : null
  const singleFile = only instanceof Map && only.get('') instanceof Map
  const root = singleFile ? [] : [name]
  let index = 0
  let offset = 0
  const walk = (node: Bencode, prefix: string[]) => {
    if (!(node instanceof Map)) return
    const own = node.get('')
    if (own instanceof Map) {
      const length = sizeOf(own)
      if (typeof length !== 'number') return
      out.push({ name: [...root, ...prefix].join('/'), size: length, index })
      index++
      if (pieceLength > 0) {
        offset += length
        const pad = length > 0 ? padLengthFor(offset, pieceLength) : 0
        if (pad > 0) { index++; offset += pad }
      }
      return
    }
    for (const [key, child] of node) walk(child, [...prefix, enginePart(key)])
  }
  walk(tree, [])
  return { files: out, fileCount: index }
}

/** What BitComet names the filler between its files. The engine takes any file with this in its path for a pad. */
export const BITCOMET_PAD = '_____padding_file_'

/** A BEP 47 pad file, or BitComet's filler, known by its name alone. */
export const isPad = (entry: Map<string, Bencode>): boolean =>
  flags(entry).includes('p') || !!pathOf(entry)?.some((part) => part.includes(BITCOMET_PAD))

export const saysPrivate = (info: Map<string, Bencode>): boolean => {
  const flag = info.get('private')
  return typeof flag === 'number' && flag !== 0
}

/** BEP 27's `private`: it writes 1, but the engine takes any integer but 0. False for anything that is not a torrent. */
export const isPrivateTorrent = (bytes: Uint8Array): boolean => {
  try {
    const [root] = decode(bytes, 0)
    const info = root instanceof Map ? root.get('info') : undefined
    return info instanceof Map && saysPrivate(info)
  } catch {
    return false
  }
}

/** The byte range of the `info` value: the infohash is over those bytes as they are, and re-encoding could change it. */
export const infoRange = (b: Uint8Array): [number, number] | null => {
  if (b[0] !== DICT) return null
  let at = 1
  while (at < b.length && b[at] !== END) {
    const [key, afterKey] = decode(b, at)
    const [, afterValue] = decode(b, afterKey)
    if (key instanceof Uint8Array && new TextDecoder().decode(key) === 'info') return [afterKey, afterValue]
    at = afterValue
  }
  return null
}

const trackers = (root: Map<string, Bencode>): string[] => {
  const out: string[] = []
  const single = text(root.get('announce'))
  if (single) out.push(single)
  const list = root.get('announce-list')
  if (Array.isArray(list)) {
    for (const tier of list) {
      if (!Array.isArray(tier)) continue
      for (const url of tier) { const u = text(url); if (u) out.push(u) }
    }
  }
  return [...new Set(out)]
}

const isHttpUrl = (url: string | undefined): url is string =>
  !!url && /^https?:\/\/[^\s/]+/i.test(url) && !/[\x00-\x20\x7f]/.test(url)

const normalizeScheme = (url: string): string =>
  url.replace(/^(https?):\/\//i, (scheme) => scheme.toLowerCase())

/** BEP 19 `url-list` URLs from a .torrent or resume blob, matching `url_seeds()`. Never throws. */
export const readTorrentWebSeeds = (bytes: Uint8Array): string[] => {
  try {
    const [root] = decode(bytes, 0)
    if (!(root instanceof Map)) return []
    const out: string[] = []
    const value = root.get('url-list')
    if (value instanceof Uint8Array) {
      const url = text(value)?.trim()
      if (isHttpUrl(url)) out.push(normalizeScheme(url))
    } else if (Array.isArray(value)) {
      for (const item of value) {
        const url = text(item)?.trim()
        if (isHttpUrl(url)) out.push(normalizeScheme(url))
      }
    }
    return [...new Set(out)]
  } catch {
    return []
  }
}

/**
 * BEP 19: a multi-file torrent's url names a directory and needs its trailing slash, a single file's names the file and
 * must not have one. With the wrong one the web seed silently gives nothing.
 */
export const normalizeWebSeeds = (urls: string[], single: boolean): string[] =>
  urls
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url) => normalizeScheme(url))
    .map((url) => (single
      ? url.replace(/\/+$/, '')
      : url.includes('?') || url.includes('#') || url.endsWith('/') ? url : url + '/'))

/** Null for anything that is not a torrent; the caller shows its own message. */
export const readTorrentFile = async (bytes: Uint8Array): Promise<ShareSubject | null> => {
  try {
    const found = infoRange(bytes)
    if (!found) return null
    const [start, end] = found
    // copied: `bytes` may sit on a SharedArrayBuffer (ripple is cross-origin isolated), which subtle.digest refuses
    const range = new Uint8Array(bytes.slice(start, end))
    const infoHash = hex(await crypto.subtle.digest('SHA-1', range.buffer))

    const [root] = decode(bytes, 0)
    if (!(root instanceof Map)) return null
    const info = root.get('info')
    if (!(info instanceof Map)) return null

    // a hybrid's link carries both hashes, v1 first: a reader may take the first `xt` it recognises
    const hasV1 = info.has('pieces')
    const hasV2 = info.get('meta version') === 2 && info.has('file tree')
    const infoHashV2 = hasV2 ? hex(await crypto.subtle.digest('SHA-256', range.buffer)) : null

    const name = nameOf(info) || (hasV1 ? infoHash : infoHashV2 ?? infoHash)
    const fileList = info.get('files')
    const pieceLength = typeof info.get('piece length') === 'number' ? info.get('piece length') as number : 0

    let files: { name: string, size: number, index: number }[]
    let fileCount = 0
    if (Array.isArray(fileList)) {
      fileCount = fileList.length
      // `index` counts the pads too, as the engine does
      files = fileList.flatMap((entry, index) => {
        if (!(entry instanceof Map)) return []
        if (isPad(entry)) return []
        const path = pathOf(entry)
        const length = sizeOf(entry)
        if (!path || typeof length !== 'number') return []
        return [{ name: [name, ...path].join('/'), size: length, index }]
      })
    } else if (typeof info.get('length') === 'number') {
      files = [{ name, size: info.get('length') as number, index: 0 }]
      fileCount = 1
    } else if (hasV2) {
      const tree = fromFileTree(info.get('file tree')!, name, pieceLength)
      files = tree.files
      fileCount = tree.fileCount
    } else {
      files = []
    }

    files = apart(files)
    const size = files.reduce((total, file) => total + file.size, 0)
    const params = new URLSearchParams()
    params.set('dn', name)
    for (const tracker of trackers(root)) params.append('tr', tracker)
    const urns = [
      ...(hasV1 ? [`xt=urn:btih:${infoHash}`] : []),
      // `1220` is the multihash prefix, sha2-256 of 32 bytes. Part of the urn, not part of the id.
      ...(infoHashV2 ? [`xt=urn:btmh:1220${infoHashV2}`] : []),
    ]
    const magnet = `magnet:?${(urns.length ? urns : [`xt=urn:btih:${infoHash}`]).join('&')}&${params.toString()}`

    return { magnet, name, size, files: files.length ? files : null, fileCount, private: saysPrivate(info) }
  } catch {
    return null
  }
}

export const readMagnet = (raw: string): ShareSubject | null => {
  const trimmed = raw.trim()
  const infoHash = magnetInfoHash(trimmed)
  if (!infoHash) return null
  // a pasted `dn` may hold raw characters above U+00FF, which the link's base64 throws on
  let magnet = trimmed
  try { magnet = new URL(trimmed).href } catch { /* not a URL, so leave it as typed */ }
  return { magnet, name: magnetName(magnet) ?? infoHash, size: 0, files: null, fileCount: 0, private: false }
}
