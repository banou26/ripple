import { deflateSync, inflateSync } from 'fflate'

/**
 * Names the DICTIONARY's version, not just the format. Raw deflate does not check its dictionary, so decoding against a
 * changed one gives a valid, wrong magnet with no error. A change takes a new name here, and the old dictionary stays to
 * read old links.
 */
const PARAM = 'm'
/** The README's published `magnet=<base64 of the magnet URI>`. Read forever, since links already shared cannot be rewritten. */
const LEGACY_PARAM = 'magnet'

/**
 * FROZEN: adding, removing or reordering an entry changes what existing links decode to, so a dead tracker stays.
 *
 * Least common FIRST, since deflate spends fewer bits on nearer back-references.
 */
const TRACKERS = [
  'udp://tracker.bittor.pw:1337/announce',
  'udp://p4p.arenabg.com:1337/announce',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.openwebtorrent.com',
  'udp://opentracker.io:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'http://nyaa.tracker.wf:7777/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.opentrackr.org:1337/announce',
]

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Both the percent-encoded form a magnet carries and the plain one of a hand-written link. Group links use it too. */
export const DICTIONARY = encoder.encode(
  'xt=urn:btih:xt=urn:btmh:1220dn=&tr=&ws=announce'
  + TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join('')
  + TRACKERS.map((t) => `&tr=${t}`).join(''),
)

const HEX_V1 = /^urn:btih:([0-9a-f]{40})$/i
const BASE32_V1 = /^urn:btih:([A-Z2-7]{32})$/i
const MULTIHASH_V2 = /^urn:btmh:1220([0-9a-f]{64})$/i
const KIND_HEX = 0, KIND_BASE32 = 1, KIND_MULTIHASH = 2

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const base32Decode = (text: string): Uint8Array => {
  const out: number[] = []
  let bits = 0, value = 0
  for (const char of text.toUpperCase()) {
    const index = BASE32_ALPHABET.indexOf(char)
    if (index < 0) continue
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8 }
  }
  return Uint8Array.from(out)
}

const base32Encode = (bytes: Uint8Array): string => {
  let bits = 0, value = 0, out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export const hexDecode = (text: string): Uint8Array => {
  const out = new Uint8Array(text.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return out
}

export const hexEncode = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')

export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const fromBase64Url = (text: string): Uint8Array => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** The rest keeps its original bytes, since a decoded magnet goes straight to the engine with no validation. */
const splitHashes = (magnet: string): { hashes: [number, Uint8Array][], rest: string } => {
  const query = magnet.slice(magnet.indexOf('?') + 1)
  const hashes: [number, Uint8Array][] = []
  const rest: string[] = []
  for (const segment of query.split('&')) {
    const eq = segment.indexOf('=')
    if (eq > 0 && segment.slice(0, eq) === 'xt') {
      let value: string
      try { value = decodeURIComponent(segment.slice(eq + 1)) } catch { rest.push(segment); continue }
      const hex = value.match(HEX_V1)
      if (hex) { hashes.push([KIND_HEX, hexDecode(hex[1]!)]); continue }
      const base32 = value.match(BASE32_V1)
      if (base32) { hashes.push([KIND_BASE32, base32Decode(base32[1]!)]); continue }
      const multi = value.match(MULTIHASH_V2)
      if (multi) { hashes.push([KIND_MULTIHASH, hexDecode(multi[1]!)]); continue }
    }
    // an xt shape this does not know survives as literal text
    rest.push(segment)
  }
  return { hashes, rest: rest.join('&') }
}

/** Null when it carries no hash this format can hold. Never throws: every caller is inside a render. */
export const packMagnet = (magnet: string): Uint8Array | null => {
  const { hashes, rest } = splitHashes(magnet)
  if (!hashes.length || hashes.length > 255) return null
  let size = 1
  for (const [, bytes] of hashes) size += 1 + bytes.length
  const head = new Uint8Array(size)
  head[0] = hashes.length
  let offset = 1
  for (const [kind, bytes] of hashes) {
    head[offset++] = kind
    head.set(bytes, offset)
    offset += bytes.length
  }
  const body = deflateSync(encoder.encode(rest), { level: 9, dictionary: DICTIONARY })
  const out = new Uint8Array(head.length + body.length)
  out.set(head, 0)
  out.set(body, head.length)
  return out
}

/**
 * Deflate reaches 1010:1 on repeated characters, so an embedder's 64 KB URL could inflate to about 45 MB, a stall of about
 * 130ms during a render. The hashes are not deflated, and a hundred trackers do not reach 16 KiB.
 */
const MAX_INFLATED = 16 * 1024

export const unpackMagnet = (bytes: Uint8Array): string | null => {
  try {
    const count = bytes[0]
    if (count === undefined || count === 0) return null
    let offset = 1
    const parts: string[] = []
    for (let i = 0; i < count; i++) {
      const kind = bytes[offset++]
      const length = kind === KIND_MULTIHASH ? 32 : 20
      if (offset + length > bytes.length) return null
      const hash = bytes.subarray(offset, offset + length)
      offset += length
      parts.push(
        kind === KIND_HEX ? `xt=urn:btih:${hexEncode(hash)}`
          : kind === KIND_BASE32 ? `xt=urn:btih:${base32Encode(hash)}`
            : kind === KIND_MULTIHASH ? `xt=urn:btmh:1220${hexEncode(hash)}`
              : '',
      )
      if (!parts[parts.length - 1]) return null
    }
    // One byte past the cap: fflate fills `out` and hands it back without throwing, so only a result of MAX_INFLATED + 1
    // says there was more
    const inflated = inflateSync(bytes.subarray(offset), { dictionary: DICTIONARY, out: new Uint8Array(MAX_INFLATED + 1) })
    if (inflated.length > MAX_INFLATED) return null
    const rest = decoder.decode(inflated)
    if (rest) parts.push(rest)
    return `magnet:?${parts.join('&')}`
  } catch {
    // a truncated, hand-edited or wrong-generation value lands here
    return null
  }
}

export type EncodedMagnet = { key: string, value: string }

/**
 * `watchHref` encodes one per library row on every progress tick, at about 27us each. FIFO rather than LRU, since every
 * row is read on each pass.
 */
const CACHE_LIMIT = 512
const cache = new Map<string, EncodedMagnet | null>()

/**
 * The shorter of the two forms, or null if nothing can encode it: deflate EXPANDS an input below about 84 characters.
 * Synchronous, as a render calls it, which rules out CompressionStream (it takes no dictionary either).
 */
export const encodeMagnetParam = (magnet: string): EncodedMagnet | null => {
  const hit = cache.get(magnet)
  // `undefined` is a miss, `null` a remembered "nothing can encode this"
  if (hit !== undefined) return hit
  const encoded = encodeUncached(magnet)
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  cache.set(magnet, encoded)
  return encoded
}

const encodeUncached = (magnet: string): EncodedMagnet | null => {
  let normalised: string | null = null
  // makes a raw unicode display name ASCII, which btoa needs
  try { normalised = new URL(magnet).href } catch { /* not a URL at all */ }

  let legacy: string | null = null
  for (const candidate of [normalised, magnet]) {
    if (candidate === null) continue
    try { legacy = btoa(candidate); break } catch { /* still not Latin-1 */ }
  }

  const packed = normalised === null ? null : packMagnet(normalised)
  if (packed) {
    // only offer the packed form if it reads back
    const value = toBase64Url(packed)
    if (unpackMagnet(packed) !== null && (legacy === null || value.length < legacy.length)) {
      return { key: PARAM, value }
    }
  }
  return legacy === null ? null : { key: LEGACY_PARAM, value: legacy }
}

/** Undefined rather than a throw: it runs during render on embedder-written text, where a throw is a blank page. */
export const decodeMagnetParam = (params: URLSearchParams): string | undefined => {
  const packed = params.get(PARAM)
  if (packed) {
    try {
      const magnet = unpackMagnet(fromBase64Url(packed))
      if (magnet !== null) return magnet
    } catch { /* not base64url, or not this generation */ }
  }
  const legacy = params.get(LEGACY_PARAM)
  if (legacy) {
    try { return atob(legacy) } catch { /* not base64 */ }
  }
  return undefined
}
