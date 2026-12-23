import type { FileHashes } from './merkle'

const encoder = new TextEncoder()

// Already bencoded bytes, spliced in as they are. The infohash covers the encoded `info`, so the bytes hashed and
// the bytes embedded have to be the same ones, and a plain Uint8Array would be written as a byte string.
const RAW = Symbol('already bencoded')
export type Raw = { [RAW]: Uint8Array }
export const raw = (encoded: Uint8Array): Raw => ({ [RAW]: encoded })

export type Bencodable =
  | number
  | string
  | Uint8Array
  | Raw
  | Bencodable[]
  | { [key: string]: Bencodable | undefined }
  // for `piece layers`, whose keys are raw 32-byte SHA-256 roots that TextEncoder would mangle
  | Map<string | Uint8Array, Bencodable | undefined>

const INT = encoder.encode('i')
const END = encoder.encode('e')
const LIST = encoder.encode('l')
const DICT = encoder.encode('d')
const COLON = encoder.encode(':')

// Dictionary keys sort as raw bytes, not by locale nor always by `<` on strings. One pair out of order in `info`
// gives another infohash, and the torrent never finds a peer.
const compareKeys = (a: Uint8Array, b: Uint8Array): number => {
  const shared = Math.min(a.length, b.length)
  for (let i = 0; i < shared; i++) {
    const d = a[i]! - b[i]!
    if (d !== 0) return d
  }
  return a.length - b.length
}

export const concat = (parts: Uint8Array[]): Uint8Array => {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

const bytes = (value: string | Uint8Array): Uint8Array =>
  typeof value === 'string' ? encoder.encode(value) : value

const string = (value: string | Uint8Array): Uint8Array => {
  const raw = bytes(value)
  // the prefix counts bytes, not characters
  return concat([encoder.encode(String(raw.length)), COLON, raw])
}

const integer = (value: number): Uint8Array => {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`bencode: ${value} is not an integer, and bencode has no float`)
  }
  // past 2^53 a number no longer holds a size exactly, and the length written would be silently wrong
  if (!Number.isSafeInteger(value)) throw new Error(`bencode: ${value} is past exact integer range`)
  return concat([INT, encoder.encode(String(value)), END])
}

export const bencode = (value: Bencodable): Uint8Array => {
  if (typeof value === 'number') return integer(value)
  if (typeof value === 'string' || value instanceof Uint8Array) return string(value)
  if (Array.isArray(value)) return concat([LIST, ...value.map(bencode), END])
  // before the dictionary branch, since a Raw is an object too
  if (RAW in value) return (value)[RAW]

  if (value instanceof Map) {
    const binary = [...value.entries()]
      .filter((entry): entry is [string | Uint8Array, Bencodable] => entry[1] !== undefined)
      .map(([key, item]) => ({ key: bytes(key), item }))
      .sort((a, b) => compareKeys(a.key, b.key))
    return concat([DICT, ...binary.flatMap((entry) => [string(entry.key), bencode(entry.item)]), END])
  }

  const pairs = Object.entries(value)
    .filter((entry): entry is [string, Bencodable] => entry[1] !== undefined)
    .map(([key, item]) => ({ key: encoder.encode(key), item }))
    .sort((a, b) => compareKeys(a.key, b.key))

  return concat([DICT, ...pairs.flatMap((pair) => [string(pair.key), bencode(pair.item)]), END])
}

export type SourceFile = {
  /** Segments below the picked directory. */
  path: string[]
  size: number
  /**
   * Zeroes that push the next file onto a piece boundary. In the same list as the real files, since a pad takes a range
   * of the v1 byte stream and a file index in libtorrent.
   */
  pad?: true
}

/**
 * `v1` is BEP 3: SHA-1 over pieces that straddle files. `v2` is BEP 52: a SHA-256 merkle tree per file. `hybrid` holds
 * both over the same bytes, and pads each file to a piece boundary, up to a piece per file.
 */
export type TorrentFormat = 'v1' | 'hybrid' | 'v2'

export const hasV2 = (format: TorrentFormat): boolean => format !== 'v1'
export const hasV1 = (format: TorrentFormat): boolean => format !== 'v2'

export const MIN_PIECE_LENGTH = 16 * 1024
// What qBittorrent's creator offers, well under libtorrent's own limit of about 512 MiB. The engine allocates a whole
// piece per hash job in a 2 GiB wasm heap: a hybrid of 128 MiB pieces verified in 2.1 s with the process under 1 GiB.
export const MAX_PIECE_LENGTH = 128 * 1024 * 1024

// Larger pieces make a smaller `.torrent` and cheaper hashing. Smaller ones make a stream start sooner, since the first
// frame waits for a whole piece, and waste less when a hash fails.
const TARGET_PIECES = 1500

const nextPowerOfTwo = (value: number): number => {
  let size = MIN_PIECE_LENGTH
  while (size < value && size < MAX_PIECE_LENGTH) size *= 2
  return size
}

// a power of two, which BEP 3 does not require but many clients and trackers assume
export const pieceLengthFor = (totalBytes: number): number => {
  if (totalBytes <= 0) return MIN_PIECE_LENGTH
  return Math.min(MAX_PIECE_LENGTH, Math.max(MIN_PIECE_LENGTH, nextPowerOfTwo(Math.ceil(totalBytes / TARGET_PIECES))))
}

export const isValidPieceLength = (value: number): boolean =>
  Number.isInteger(value)
  && value >= MIN_PIECE_LENGTH
  && value <= MAX_PIECE_LENGTH
  && (value & (value - 1)) === 0

// Segment by segment, since on the joined string `/` would sort against filename characters. This order fixes every
// file's offset, so it is part of the torrent's content.
export const compareSourceFiles = (a: SourceFile, b: SourceFile): number => {
  const shared = Math.min(a.path.length, b.path.length)
  for (let i = 0; i < shared; i++) {
    const d = compareKeys(encoder.encode(a.path[i]), encoder.encode(b.path[i]))
    if (d !== 0) return d
  }
  return a.path.length - b.path.length
}

export type TorrentPlan = {
  name: string
  format: TorrentFormat
  /** In offset order, pads included, which is the order libtorrent indexes by. `contentFiles` leaves the pads out. */
  files: SourceFile[]
  /** Without the pads. */
  totalBytes: number
  /** What the pieces cover, pads included. */
  paddedBytes: number
  pieceLength: number
  pieceCount: number
  /** A file was picked, not a folder. A folder holding one file is false. */
  single: boolean
}

export const contentFiles = (plan: TorrentPlan): SourceFile[] => plan.files.filter((file) => !file.pad)

/**
 * Whether the picked folder's name is lost. libtorrent drops a torrent's `name` when a v2 `file tree` holds one file at
 * its top level and there is no v1 `files` list. No encoding avoids it: nesting the folder into the tree gives
 * `Pack/Pack/only.mkv`.
 */
export const dropsFolderName = (plan: TorrentPlan): boolean => {
  if (plan.format !== 'v2' || plan.single) return false
  const content = contentFiles(plan)
  return content.length === 1 && content[0]!.path.length === 1
}

export type PlanRequest = {
  name: string
  files: SourceFile[]
  single?: boolean
  pieceLength?: number
  format?: TorrentFormat
}

// A pad one byte out shifts every file after it, and libtorrent refuses the torrent with `torrent_inconsistent_files`.
export const padLengthFor = (offsetAfterFile: number, pieceLength: number): number =>
  (pieceLength - (offsetAfterFile % pieceLength)) % pieceLength

// A pad follows every non-empty file that does not end on a piece boundary, the last one included, except in a hybrid
// of ONE file, which gets none. Both follow libtorrent: its creator writes no pad into such a hybrid's `files` list, but
// its parser builds a v2 torrent's list from the tree and pads always. Reads are served by index into that list, so a
// missing pad stops the torrent with `has 1 handles for 2 files`.
const withPads = (files: SourceFile[], pieceLength: number, format: TorrentFormat): SourceFile[] => {
  if (files.length <= 1 && format !== 'v2') return files
  const out: SourceFile[] = []
  let offset = 0
  for (const file of files) {
    out.push(file)
    offset += file.size
    const pad = file.size > 0 ? padLengthFor(offset, pieceLength) : 0
    if (pad > 0) {
      // two pads of one size share this path, which is legal: nothing opens them by name
      out.push({ path: ['.pad', String(pad)], size: pad, pad: true })
      offset += pad
    }
  }
  return out
}

/**
 * What the torrent will contain, decided before a byte is read. A folder holding one file still gets the multi-file
 * shape, so that unpacking it recreates the folder.
 */
export const plan = ({ name, files, single = false, pieceLength, format = 'v1' }: PlanRequest): TorrentPlan => {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('a torrent needs a name')
  // a `/` or `..` would let the torrent write outside its own directory
  if (trimmed.includes('/') || trimmed === '.' || trimmed === '..') {
    throw new Error(`${trimmed} is not usable as a torrent name`)
  }
  if (!files.length) throw new Error('a torrent needs at least one file')
  for (const file of files) {
    if (!file.path.length) throw new Error('a file with no path')
    if (file.path.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('/'))) {
      throw new Error(`${file.path.join('/')} is not a usable path inside a torrent`)
    }
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`${file.path.join('/')} has no usable size`)
  }
  if (single && files.length !== 1) throw new Error('a single-file torrent holds exactly one file')

  const sorted = single ? files : [...files].sort(compareSourceFiles)
  const totalBytes = sorted.reduce((sum, file) => sum + file.size, 0)
  const chosen = pieceLength ?? pieceLengthFor(totalBytes)
  if (!isValidPieceLength(chosen)) {
    throw new Error(`${chosen} is not a usable piece length: wants a power of two from ${MIN_PIECE_LENGTH} to ${MAX_PIECE_LENGTH}`)
  }

  // before any hashing: the pads move every later offset, and so change every piece hash
  const laid = hasV2(format) ? withPads(sorted, chosen, format) : sorted
  const paddedBytes = laid.reduce((sum, file) => sum + file.size, 0)

  return {
    name: trimmed,
    format,
    files: laid,
    totalBytes,
    paddedBytes,
    pieceLength: chosen,
    // 0 for a folder of empty files, which is valid
    pieceCount: pieceCountFor(paddedBytes, chosen),
    single,
  }
}

export type MetainfoRequest = {
  plan: TorrentPlan
  /** The raw 20-byte SHA-1 digests, joined in piece order. Absent for `v2`. */
  pieces?: Uint8Array
  /** One tree per content file, in plan order, for `hybrid` and `v2`. None for a pad, which libtorrent would refuse. */
  fileHashes?: FileHashes[]
  trackers?: string[]
  private?: boolean
  /** A private tracker's tag. Inside the info dict, so the same files with another source are another torrent. */
  source?: string
  /** BEP 19 `url-list`, outside the info dict. */
  webSeeds?: string[]
  /** Unix seconds. */
  createdAt?: number
  createdBy?: string
  comment?: string
}

export const pieceCountFor = (totalBytes: number, pieceLength: number): number =>
  pieceLength > 0 ? Math.ceil(Math.max(0, totalBytes) / pieceLength) : 0

export const PIECE_HASH_BYTES = 20

// A file's own entry sits under the empty string key, and a zero-length file has no `pieces root`. Null-prototype
// objects, since a file named `__proto__` would set the prototype of a `{}` and vanish from the torrent.
const fileTree = (plan: TorrentPlan, hashes: FileHashes[]): Bencodable => {
  const root = Object.create(null) as Record<string, Bencodable>
  contentFiles(plan).forEach((file, index) => {
    // A single file is keyed by the torrent's name, which the person may have edited: the v1 half names the file by
    // `name`, and libtorrent refuses halves that differ with `torrent_inconsistent_files`.
    const path = plan.single ? [plan.name] : file.path
    let node = root
    for (const segment of path.slice(0, -1)) {
      if (!(segment in node)) node[segment] = Object.create(null) as Record<string, Bencodable>
      node = node[segment] as Record<string, Bencodable>
    }
    const tree = hashes[index]
    if (!tree) throw new Error(`no merkle tree for ${path.join('/')}`)
    node[path[path.length - 1]!] = {
      '': { length: file.size, 'pieces root': tree.root ?? undefined },
    }
  })
  return root
}

// One entry per file of more than one piece, keyed by its root. An entry no root matches fails the parse. A MISSING one
// parses cleanly and gives a torrent that can never verify a byte. Written even when empty, as libtorrent does.
const pieceLayers = (hashes: FileHashes[]): Map<string | Uint8Array, Bencodable> => {
  const out = new Map<string, { key: Uint8Array, value: Uint8Array }>()
  for (const tree of hashes) {
    if (!tree.root || !tree.layer.length) continue
    // identical files share a root, and so one entry
    out.set(hexOf(tree.root), { key: tree.root, value: concat(tree.layer) })
  }
  return new Map([...out.values()].map((entry) => [entry.key, entry.value]))
}

export const encodeInfo = (
  { plan: p, pieces, fileHashes, private: isPrivate, source }:
  Pick<MetainfoRequest, 'plan' | 'pieces' | 'fileHashes' | 'private' | 'source'>,
): Uint8Array => {
  const shared: Record<string, Bencodable | undefined> = {
    name: p.name,
    'piece length': p.pieceLength,
    // absent rather than 0 when public: `private: 0` is legal and changes the infohash
    private: isPrivate ? 1 : undefined,
    source: source?.trim() || undefined,
  }

  if (hasV1(p.format)) {
    if (!pieces || pieces.length !== p.pieceCount * PIECE_HASH_BYTES) {
      throw new Error(`expected ${p.pieceCount} piece hashes, got ${(pieces?.length ?? 0) / PIECE_HASH_BYTES}`)
    }
    shared['pieces'] = pieces
    if (p.single) shared['length'] = p.files[0]!.size
    // the pads go only here: the v2 file tree rejects them
    else shared['files'] = p.files.map((file) => (file.pad
      ? { attr: 'p', length: file.size, path: file.path }
      : { length: file.size, path: file.path }))
  }

  if (hasV2(p.format)) {
    const content = contentFiles(p)
    if (!fileHashes || fileHashes.length !== content.length) {
      throw new Error(`expected ${content.length} merkle trees, got ${fileHashes?.length ?? 0}`)
    }
    shared['meta version'] = 2
    shared['file tree'] = fileTree(p, fileHashes)
  }

  return bencode(shared)
}

/**
 * `announce` repeats the first tracker for clients that read only BEP 3. One tier per tracker, as other clients write
 * it: under BEP 12 a tier is reached only when the one before it fails.
 */
export const encodeTorrent = (request: MetainfoRequest): Uint8Array => encodeTorrentWithInfo(request, encodeInfo(request))

/** `info` is the very bytes the caller hashed, so the published infohash always matches the file. */
export const encodeTorrentWithInfo = (request: MetainfoRequest, info: Uint8Array): Uint8Array => {
  const { plan: p, fileHashes = [], trackers = [], webSeeds = [], createdAt, createdBy, comment } = request
  const clean = [...new Set(trackers.map((url) => url.trim()).filter(Boolean))]
  const seeds = [...new Set(webSeeds.map((url) => url.trim()).filter(Boolean))]
  return bencode({
    announce: clean[0],
    'announce-list': clean.length ? clean.map((url) => [url]) : undefined,
    comment: comment?.trim() || undefined,
    'created by': createdBy?.trim() || undefined,
    'creation date': createdAt,
    info: raw(info),
    // outside the info dict: the roots inside it already verify these
    'piece layers': hasV2(p.format) ? pieceLayers(fileHashes) : undefined,
    // a list even for one, since not every client takes a bare string
    'url-list': seeds.length ? seeds : undefined,
  })
}

const hexOf = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** The v1 infohash, 40 hex characters. */
export const infoHashOf = async (info: Uint8Array): Promise<string> =>
  hexOf(new Uint8Array(await crypto.subtle.digest('SHA-1', new Uint8Array(info).buffer)))

/** The v2 infohash, 64 hex characters. A hybrid has both, and Ripple keys it by the v1 one. */
export const infoHashV2Of = async (info: Uint8Array): Promise<string> =>
  hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(info).buffer)))

export const magnetFor = (
  { infoHash, infoHashV2, name, trackers = [] }:
  { infoHash?: string, infoHashV2?: string, name: string, trackers?: string[] },
): string => {
  // `btih` first, so that a reader that takes the first `xt` gets the v1 hash, which Ripple keys a hybrid by
  const parts: string[] = []
  if (infoHash) parts.push(`xt=urn:btih:${infoHash}`)
  // `1220` is the multihash prefix (sha2-256, 32 bytes), not part of the hash
  if (infoHashV2) parts.push(`xt=urn:btmh:1220${infoHashV2}`)
  parts.push(`dn=${encodeURIComponent(name)}`)
  for (const url of trackers) parts.push(`tr=${encodeURIComponent(url)}`)
  return `magnet:?${parts.join('&')}`
}
