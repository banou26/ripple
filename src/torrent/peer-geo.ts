import type { PeerInfo } from 'libtorrent-wasm'

import { inflateSync } from 'fflate'

import geoipUrl from './geoip.bin?no-inline&url'

const DEG = Math.PI / 180
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
const GEOIP_MAGIC = 0x47454f31

export type ParsedPeerIp = {
  family: 4 | 6
  /** Unsigned /24 block for IPv4, or unsigned /32 prefix for IPv6. */
  block: number
}

export type PeerLocation = {
  code: string
  lat: number
  lon: number
}

export type PeerCountryCluster = {
  code: string
  lat: number
  lon: number
  x: number
  y: number
  z: number
  count: number
  seeds: number
  downloadRate: number
  uploadRate: number
}

type RangeTable = {
  starts: Uint32Array
  ends: Uint32Array
  cc: Uint8Array
}

export type PeerGeoIndex = {
  countries: string[]
  coords: Float32Array
  v4: RangeTable
  v6: RangeTable
  /** Packed unit vectors [x, y, z, ...] of land samples on the unit sphere. */
  landDots: Float32Array
}

const isPublicIpv4 = (o0: number, o1: number, o2: number): boolean => {
  if (o0 === 0 || o0 === 10 || o0 === 127 || o0 >= 224) return false
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return false
  if (o0 === 169 && o1 === 254) return false
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return false
  if (o0 === 192 && o1 === 0 && (o2 === 0 || o2 === 2)) return false
  if (o0 === 192 && o1 === 168) return false
  if (o0 === 198 && (o1 === 18 || o1 === 19)) return false
  if (o0 === 198 && o1 === 51 && o2 === 100) return false
  if (o0 === 203 && o1 === 0 && o2 === 113) return false
  return true
}

const parseIpv4Block = (host: string): ParsedPeerIp | null => {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  const o0 = octets[0] ?? -1
  const o1 = octets[1] ?? -1
  const o2 = octets[2] ?? -1
  if (!isPublicIpv4(o0, o1, o2)) return null
  return { family: 4, block: (((o0 << 16) | (o1 << 8) | o2) >>> 0) }
}

const parseIpv6Host = (rawHost: string): ParsedPeerIp | null => {
  const host = rawHost.toLowerCase()
  if (!host.includes(':')) return null
  // Unwrap IPv4-mapped IPv6 addresses like ::ffff:8.8.8.8
  if (host.includes('.')) {
    const lastColon = host.lastIndexOf(':')
    const tail = host.slice(lastColon + 1)
    const head = host.slice(0, lastColon)
    if (head === '::ffff' || head === '0:0:0:0:0:ffff') {
      return parseIpv4Block(tail)
    }
    return null
  }
  const halves = host.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (left.length + right.length > 8) return null
  if (halves.length === 1 && left.length !== 8) return null
  const missing = 8 - left.length - right.length
  const groups = halves.length === 2
    ? [...left, ...new Array<string>(missing).fill('0'), ...right]
    : left
  if (groups.length !== 8) return null
  const nums: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    nums.push(parseInt(group, 16))
  }
  const g0 = nums[0] ?? 0
  const g1 = nums[1] ?? 0
  const top32 = (((g0 << 16) | g1) >>> 0)
  // Global unicast 2000::/3 excluding 2001:db8::/32 documentation space
  if (top32 < 0x20000000 || top32 > 0x3fffffff || top32 === 0x20010db8) return null
  return { family: 6, block: top32 }
}

const isValidPort = (text: string): boolean => {
  if (!/^\d{1,5}$/.test(text)) return false
  const port = Number(text)
  return port >= 0 && port <= 65535
}

/**
 * Parses a peer endpoint into a public IPv4 /24 block or global-unicast IPv6 /32 block.
 * Rejects WebRTC labels, private, CGNAT, loopback, link-local, documentation, and multicast addresses.
 */
export const parsePeerIp = (endpoint: string): ParsedPeerIp | null => {
  const trimmed = endpoint.trim()
  if (!trimmed || trimmed.startsWith('webrtc:')) return null
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']')
    if (close < 0) return null
    const rest = trimmed.slice(close + 1)
    if (rest && (!rest.startsWith(':') || !isValidPort(rest.slice(1)))) return null
    return parseIpv6Host(trimmed.slice(1, close))
  }
  const colon = trimmed.indexOf(':')
  if (colon >= 0) {
    // Multiple colons means a bare IPv6 address without brackets
    if (trimmed.indexOf(':', colon + 1) >= 0) return parseIpv6Host(trimmed)
    const port = trimmed.slice(colon + 1)
    if (!isValidPort(port)) return null
    return parseIpv4Block(trimmed.slice(0, colon))
  }
  return parseIpv4Block(trimmed)
}

const decodeRanges = (compressed: Uint8Array): RangeTable => {
  const bytes = inflateSync(compressed)
  let pos = 0
  const readVarint = (): number => {
    let value = 0
    let mult = 1
    while (pos < bytes.length) {
      const b = bytes[pos++] ?? 0
      value += (b & 0x7f) * mult
      if ((b & 0x80) === 0) return value
      mult *= 128
    }
    return value
  }
  const starts: number[] = []
  const ends: number[] = []
  const cc: number[] = []
  let prevEnd = 0
  while (pos < bytes.length) {
    const gap = readVarint()
    const len = readVarint()
    const idx = bytes[pos++] ?? 0
    const start = prevEnd + gap
    const end = start + len - 1
    starts.push(start)
    ends.push(end)
    cc.push(idx)
    prevEnd = end + 1
  }
  return {
    starts: Uint32Array.from(starts),
    ends: Uint32Array.from(ends),
    cc: Uint8Array.from(cc),
  }
}

export const latLonToVec = (latDeg: number, lonDeg: number): [number, number, number] => {
  const lat = latDeg * DEG
  const lon = lonDeg * DEG
  const cosLat = Math.cos(lat)
  return [cosLat * Math.sin(lon), Math.sin(lat), cosLat * Math.cos(lon)]
}

const decodeLandDots = (mask: Uint8Array, total: number): Float32Array => {
  const vecs: number[] = []
  for (let i = 0; i < total; i++) {
    const byte = mask[i >> 3] ?? 0
    if ((byte & (1 << (i & 7))) === 0) continue
    const y = 1 - (i / (total - 1)) * 2
    const r = Math.sqrt(Math.max(0, 1 - y * y))
    const lon = ((GOLDEN_ANGLE * i + Math.PI) % (2 * Math.PI)) - Math.PI
    vecs.push(r * Math.sin(lon), y, r * Math.cos(lon))
  }
  return Float32Array.from(vecs)
}

/**
 * Decodes src/torrent/geoip.bin (NRO Extended Delegated Stats CC-BY-4.0, attribution: nro.net;
 * Natural Earth 10m Public Domain).
 */
export const parseGeoipBinary = (raw: Uint8Array): PeerGeoIndex => {
  if (raw.byteLength < 20) throw new Error('geoip data truncated')
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  if (view.getUint32(0, true) !== GEOIP_MAGIC) throw new Error('invalid geoip header')
  const countryCount = view.getUint32(4, true)
  const landDotsN = view.getUint32(8, true)
  const v4Len = view.getUint32(12, true)
  const v6Len = view.getUint32(16, true)
  const maskBytes = Math.ceil(landDotsN / 8)
  const expected = 20 + countryCount * 2 + countryCount * 4 + maskBytes + v4Len + v6Len
  if (raw.byteLength !== expected) throw new Error(`geoip size mismatch: ${raw.byteLength} !== ${expected}`)

  let offset = 20
  const countries: string[] = []
  for (let i = 0; i < countryCount; i++) {
    const c0 = raw[offset] ?? 0
    const c1 = raw[offset + 1] ?? 0
    countries.push(String.fromCharCode(c0, c1))
    offset += 2
  }
  const coords = new Float32Array(countryCount * 2)
  for (let i = 0; i < countryCount * 2; i++) {
    coords[i] = view.getInt16(offset, true) / 10
    offset += 2
  }
  const landMask = raw.subarray(offset, offset + maskBytes)
  offset += maskBytes
  const v4 = decodeRanges(raw.subarray(offset, offset + v4Len))
  offset += v4Len
  const v6 = decodeRanges(raw.subarray(offset, offset + v6Len))
  return {
    countries,
    coords,
    v4,
    v6,
    landDots: decodeLandDots(landMask, landDotsN),
  }
}

let cachedIndex: Promise<PeerGeoIndex> | null = null

export const loadPeerGeo = (): Promise<PeerGeoIndex> => {
  cachedIndex ??= fetch(geoipUrl).then(async (res) => {
    if (!res.ok) throw new Error(`geoip fetch failed: HTTP ${res.status}`)
    return parseGeoipBinary(new Uint8Array(await res.arrayBuffer()))
  }).catch((error: unknown) => {
    cachedIndex = null
    throw error
  })
  return cachedIndex
}

const findCountryIndex = (table: RangeTable, block: number): number => {
  let lo = 0
  let hi = table.starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const start = table.starts[mid] ?? 0
    if (start <= block) {
      const end = table.ends[mid] ?? 0
      if (block <= end) return table.cc[mid] ?? -1
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return -1
}

export const lookupCountry = (
  index: PeerGeoIndex,
  endpoint: string,
  transport?: PeerInfo['transport'],
): PeerLocation | null => {
  if (transport === 'webrtc') return null
  const parsed = parsePeerIp(endpoint)
  if (!parsed) return null
  const table = parsed.family === 4 ? index.v4 : index.v6
  const ccIdx = findCountryIndex(table, parsed.block)
  if (ccIdx < 0) return null
  const code = index.countries[ccIdx]
  if (!code) return null
  const lat = index.coords[ccIdx * 2]
  const lon = index.coords[ccIdx * 2 + 1]
  if (lat === undefined || lon === undefined) return null
  return { code, lat, lon }
}

const SEED_FLAG = 1 << 10

export const clusterPeersByCountry = (
  peers: readonly PeerInfo[],
  index: PeerGeoIndex,
): { clusters: PeerCountryCluster[], mappedPeers: number, unmappedPeers: number } => {
  const byCode = new Map<string, PeerCountryCluster>()
  let mappedPeers = 0
  let unmappedPeers = 0
  for (const peer of peers) {
    const loc = lookupCountry(index, peer.endpoint, peer.transport)
    if (!loc) {
      unmappedPeers++
      continue
    }
    mappedPeers++
    let cluster = byCode.get(loc.code)
    if (!cluster) {
      const [x, y, z] = latLonToVec(loc.lat, loc.lon)
      cluster = {
        code: loc.code,
        lat: loc.lat,
        lon: loc.lon,
        x,
        y,
        z,
        count: 0,
        seeds: 0,
        downloadRate: 0,
        uploadRate: 0,
      }
      byCode.set(loc.code, cluster)
    }
    cluster.count++
    if (peer.flags & SEED_FLAG) cluster.seeds++
    cluster.downloadRate += peer.downloadRate
    cluster.uploadRate += peer.uploadRate
  }
  const clusters = [...byCode.values()].sort((a, b) =>
    (b.downloadRate + b.uploadRate) - (a.downloadRate + a.uploadRate)
    || b.count - a.count
    || a.code.localeCompare(b.code))
  return { clusters, mappedPeers, unmappedPeers }
}

export const countryName = (code: string, locale: string): string => {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}
