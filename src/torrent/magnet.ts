/**
 * The one id Ripple keys a torrent by, everywhere. A hybrid's magnet has a v1 (`btih`) and a v2 (`btmh`) hash: v1 wins,
 * whichever comes first, and only a v2 torrent answers 64 characters.
 *
 * Null for a magnet that names two torrents. `xt` is read as libtorrent reads it (`magnet_uri.cpp`): the name in any case
 * and with a `.<digits>` suffix, the value percent-decoded, `urn:` in lower case only. It keeps the last hash of a kind,
 * so with two the engine would download another torrent than the one listed.
 */
export const magnetInfoHash = (magnet: string): string | null => {
  const v1: string[] = []
  const v2: string[] = []
  // libtorrent's name runs to the next `=`, so a parameter with none swallows the one after it
  let swallowed = false
  for (const part of magnet.slice(magnet.indexOf('?') + 1).split('&')) {
    const eq = part.indexOf('=')
    if (swallowed || eq < 0) { swallowed = eq < 0; continue }
    if (!/^xt(\.\d*)?$/i.test(part.slice(0, eq))) continue
    let value = part.slice(eq + 1)
    try { value = decodeURIComponent(value) } catch { /* left as written */ }
    const hash = value.match(/^urn:btih:([0-9a-zA-Z]+)/)?.[1]
    if (hash) { v1.push(hash.toLowerCase()); continue }
    const multihash = value.match(/^urn:btmh:([0-9a-fA-F]+)/)?.[1]?.toLowerCase()
    // `1220` is the multihash prefix (sha2-256, 32 bytes), not part of the id: `opfs-sweep.ts` removes a save directory
    // whose name is not an infohash
    if (multihash) v2.push(multihash.startsWith('1220') && multihash.length === 68 ? multihash.slice(4) : multihash)
  }
  if (new Set(v1.map(hexInfoHash)).size > 1 || new Set(v2).size > 1) return null
  return v1[0] ?? v2[0] ?? null
}

/** Whether the engine can add this magnet. A page waiting on one that fails this waits forever. */
export const readableMagnet = (magnet: string): boolean => {
  const id = magnetInfoHash(magnet)
  return magnet.startsWith('magnet:?') && id !== null && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(hexInfoHash(id))
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** A v1 infohash as hex, from hex or from the base32 a magnet may carry. */
export const hexInfoHash = (infoHash: string): string => {
  const id = infoHash.toLowerCase()
  if (!/^[a-z2-7]{32}$/.test(id)) return id
  let bits = ''
  for (const char of id) bits += BASE32.indexOf(char).toString(2).padStart(5, '0')
  let hex = ''
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
  return hex
}

/** Each may be hex or base32. */
export const sameInfoHash = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && hexInfoHash(a) === hexInfoHash(b)

/**
 * Every torrent a pasted, typed or dropped text names, each once, as a magnet: magnets, and bare info hashes. A magnet
 * also ends where the next starts, since a single-line field can join pasted lines with nothing between them.
 */
export const readMagnets = (text: string): string[] => {
  const byTorrent = new Map<string, string>()
  const whole = text.replaceAll('&amp;', '&')
    // a name written with its spaces, up to the last parameter in the line: cut at the first one, it loses its trackers
    .replace(/magnet:\?(?:(?!magnet:\?).)*&[\w.]+=/gi, (start) => start.replace(/\s/g, '%20'))
  for (const word of whole.split(/\s+|(?=magnet:\?)/i)) {
    const magnet = /^magnet:\?/i.test(word) ? word
      : /^([0-9a-f]{40}|[a-z2-7]{32})$/i.test(word) ? `magnet:?xt=urn:btih:${word}`
      : /^[0-9a-f]{64}$/i.test(word) ? `magnet:?xt=urn:btmh:1220${word}`
      : null
    if (!magnet) continue
    const id = hexInfoHash(magnetInfoHash(magnet) ?? magnet)
    if (!byTorrent.has(id)) byTorrent.set(id, magnet)
  }
  return [...byTorrent.values()]
}

/** Every value of a repeated key, decoded and in order. `tr` and `ws` are lists. */
export const magnetParams = (magnet: string, key: string): string[] => {
  const out: string[] = []
  for (const m of magnet.matchAll(new RegExp('[?&]' + key + '=([^&]+)', 'g'))) {
    const raw = m[1]!
    try { out.push(decodeURIComponent(raw.replace(/\+/g, ' '))) } catch { out.push(raw) }
  }
  return [...new Set(out)]
}

/** The first value of a key, decoded. */
export const magnetParam = (magnet: string, key: string): string | undefined => {
  const m = magnet.match(new RegExp('[?&]' + key + '=([^&]+)'))
  if (!m) return undefined
  try { return decodeURIComponent(m[1]!.replace(/\+/g, ' ')) } catch { return m[1] }
}

/** Without the characters that turn the reading direction, which can make a program's name read as a film's. */
export const plainName = (name: string): string => name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')

export const magnetName = (magnet: string): string | undefined => plainName(magnetParam(magnet, 'dn') ?? '') || undefined
