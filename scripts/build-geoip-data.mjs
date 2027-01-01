#!/usr/bin/env node
// Generates src/torrent/geoip.bin from official NRO Extended Delegated Stats (CC-BY-4.0 NRO,
// attribution to nro.net) and Natural Earth 10m polygons/label centers (Public Domain).
//
// Binary layout (little-endian):
//   uint32[5]: [0x47454f31 ("GEO1"), countryCount, landDotsN, v4Len, v6Len]
//   uint8[countryCount * 2]: ASCII ISO-3166-1 alpha-2 country codes
//   int16[countryCount * 2]: [lat10, lon10] pairs (tenths of degree)
//   uint8[ceil(landDotsN / 8)]: Fibonacci sphere land bitmask
//   uint8[v4Len]: raw deflate of varint (gap, len, countryIdx) merged IPv4 /24 ranges
//   uint8[v6Len]: raw deflate of varint (gap, len, countryIdx) merged IPv6 /32 ranges
//
// Usage: node scripts/build-geoip-data.mjs [/path/to/world.json]

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { deflateRawSync } from 'node:zlib'

const NRO_URL = 'https://ftp.ripe.net/pub/stats/ripencc/nro-stats/latest/nro-delegated-stats'
const WORLD_PATH = resolve(process.argv[2] ?? '/home/banou/dev/map/public/data/world.json')
const OUT_PATH = resolve('src/torrent/geoip.bin')
const GEOIP_MAGIC = 0x47454f31
const LAND_DOTS_N = 4000
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

// Fallback [lat, lon] centers for territories, microstates, and names differing from Natural Earth
const FALLBACK_COORDS = {
  AG: [17.1, -61.8],
  AP: [18.0, 105.0],
  BA: [44.0, 17.8],
  BL: [17.9, -62.8],
  BQ: [12.2, -68.3],
  CD: [-2.9, 23.6],
  CG: [-0.8, 15.2],
  CI: [7.5, -5.5],
  EU: [50.1, 10.4],
  GF: [4.0, -53.0],
  GP: [16.2, -61.5],
  HK: [22.3, 114.2],
  KN: [17.3, -62.7],
  LC: [13.9, -61.0],
  MF: [18.1, -63.1],
  MM: [21.9, 96.0],
  MO: [22.2, 113.5],
  MQ: [14.6, -61.0],
  PM: [46.8, -56.3],
  PS: [31.9, 35.2],
  RE: [-21.1, 55.5],
  ST: [0.2, 6.6],
  TC: [21.8, -71.8],
  TK: [-9.2, -171.8],
  TR: [39.0, 35.2],
  TT: [10.5, -61.2],
  VC: [13.2, -61.2],
  VI: [18.3, -64.9],
  WF: [-13.3, -176.2],
  YT: [-12.8, 45.2],
}

const ipv4ToInt = (ip) => {
  const parts = ip.split('.').map(Number)
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0)
}

const ipv6Top32 = (addr) => {
  const halves = addr.split('::')
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = 8 - left.length - right.length
  const groups = halves.length > 1
    ? [...left, ...new Array(Math.max(0, missing)).fill('0'), ...right]
    : left
  const g0 = parseInt(groups[0] || '0', 16)
  const g1 = parseInt(groups[1] || '0', 16)
  return (((g0 << 16) | g1) >>> 0)
}

const mergeRanges = (raw) => {
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out = []
  for (const [start, end, cc] of raw) {
    const prev = out[out.length - 1]
    if (prev && prev[2] === cc && prev[1] + 1 >= start) {
      if (end > prev[1]) prev[1] = end
    } else if (prev && prev[1] >= start) {
      if (end > prev[1]) out.push([prev[1] + 1, end, cc])
    } else {
      out.push([start, end, cc])
    }
  }
  return out
}

const encodeRanges = (ranges, codeIndex) => {
  const bytes = []
  const putVarint = (value) => {
    let n = value
    while (n >= 0x80) {
      bytes.push((n & 0x7f) | 0x80)
      n = Math.floor(n / 128)
    }
    bytes.push(n)
  }
  let prevEnd = 0
  for (const [start, end, cc] of ranges) {
    const idx = codeIndex.get(cc)
    if (idx === undefined) throw new Error(`missing code index for ${cc}`)
    putVarint(start - prevEnd)
    putVarint(end - start + 1)
    bytes.push(idx)
    prevEnd = end + 1
  }
  return Uint8Array.from(bytes)
}

const decodeArcs = (world) => {
  const { scale, translate } = world.transform
  return world.arcs.map((arc) => {
    let x = 0
    let y = 0
    return arc.map(([dx, dy]) => {
      x += dx
      y += dy
      return [x * scale[0] + translate[0], y * scale[1] + translate[1]]
    })
  })
}

const stitchRing = (arcRefs, decodedArcs) => {
  const ring = []
  for (const ref of arcRefs) {
    const pts = ref >= 0 ? decodedArcs[ref] : [...decodedArcs[~ref]].reverse()
    for (let i = 0; i < pts.length; i++) {
      if (i === 0 && ring.length > 0) continue
      ring.push(pts[i])
    }
  }
  return ring
}

const ringBbox = (ring) => {
  let minLon = Infinity
  let maxLon = -Infinity
  let minLat = Infinity
  let maxLat = -Infinity
  for (const [lon, lat] of ring) {
    if (lon < minLon) minLon = lon
    if (lon > maxLon) maxLon = lon
    if (lat < minLat) minLat = lat
    if (lat > maxLat) maxLat = lat
  }
  return { minLon, maxLon, minLat, maxLat, crossesDateLine: maxLon - minLon > 180 }
}

const pointInRing = (lon, lat, ring, bbox) => {
  if (lat < bbox.minLat || lat > bbox.maxLat) return false
  if (!bbox.crossesDateLine && (lon < bbox.minLon || lon > bbox.maxLon)) return false
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    let xi = ring[i][0]
    const yi = ring[i][1]
    let xj = ring[j][0]
    const yj = ring[j][1]
    if (bbox.crossesDateLine && Math.abs(xi - xj) > 180) {
      if (xi < xj) xi += 360
      else xj += 360
    }
    const testLon = bbox.crossesDateLine && Math.abs(lon - xi) > 180
      ? (lon < xi ? lon + 360 : lon - 360)
      : lon
    const intersect = (yi > lat) !== (yj > lat)
      && testLon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

const buildLandPolygons = (world) => {
  const decodedArcs = decodeArcs(world)
  const polys = []
  for (const geom of world.objects.countries.geometries) {
    // Exclude Antarctica below -85? Keep real continents including Antarctica.
    const shapes = geom.type === 'Polygon' ? [geom.arcs] : geom.type === 'MultiPolygon' ? geom.arcs : []
    for (const rings of shapes) {
      if (!rings.length) continue
      const stitched = rings.map((refs) => {
        const ring = stitchRing(refs, decodedArcs)
        return { ring, bbox: ringBbox(ring) }
      })
      polys.push(stitched)
    }
  }
  return polys
}

const isLand = (lon, lat, polys) => {
  for (const rings of polys) {
    if (!pointInRing(lon, lat, rings[0].ring, rings[0].bbox)) continue
    let inHole = false
    for (let h = 1; h < rings.length; h++) {
      if (pointInRing(lon, lat, rings[h].ring, rings[h].bbox)) {
        inHole = true
        break
      }
    }
    if (!inHole) return true
  }
  return false
}

const buildLandMask = (world) => {
  const polys = buildLandPolygons(world)
  const mask = new Uint8Array(Math.ceil(LAND_DOTS_N / 8))
  let count = 0
  for (let i = 0; i < LAND_DOTS_N; i++) {
    const y = 1 - (i / (LAND_DOTS_N - 1)) * 2
    const lat = Math.asin(y) * (180 / Math.PI)
    const rawLon = ((GOLDEN_ANGLE * i + Math.PI) % (2 * Math.PI)) - Math.PI
    const lon = rawLon * (180 / Math.PI)
    if (isLand(lon, lat, polys)) {
      mask[i >> 3] |= 1 << (i & 7)
      count++
    }
  }
  const checks = [
    ['Paris', 2.35, 48.86, true],
    ['Tokyo', 139.69, 35.69, true],
    ['Chicago', -87.63, 41.88, true],
    ['Sydney', 151.21, -33.87, true],
    ['Brazil', -51.9, -14.2, true],
    ['South Africa', 25.0, -29.0, true],
    ['Mid-Pacific', -140.0, 0.0, false],
    ['Mid-Atlantic', -35.0, 25.0, false],
  ]
  for (const [name, lon, lat, expected] of checks) {
    const got = isLand(lon, lat, polys)
    if (got !== expected) throw new Error(`land check failed for ${name}: got ${got}, expected ${expected}`)
  }
  if (count < 1000 || count > 1500) {
    throw new Error(`unexpected land dot count ${count} out of ${LAND_DOTS_N}`)
  }
  console.log(`land dots: ${count}/${LAND_DOTS_N} (${((count / LAND_DOTS_N) * 100).toFixed(1)}%)`)
  return mask
}

const main = async () => {
  const res = await fetch(NRO_URL)
  if (!res.ok) throw new Error(`NRO fetch failed: HTTP ${res.status}`)
  const text = await res.text()

  const raw4 = []
  const raw6 = []
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const parts = line.split('|')
    if (parts.length < 7) continue
    const [, cc, kind, start, value, , status] = parts
    if (cc.length !== 2 || cc === 'ZZ' || (status !== 'allocated' && status !== 'assigned')) continue
    if (kind === 'ipv4') {
      const startIp = ipv4ToInt(start)
      const count = Number(value)
      if (!Number.isFinite(count) || count <= 0) continue
      const endIp = (startIp + count - 1) >>> 0
      raw4.push([startIp >>> 8, endIp >>> 8, cc])
    } else if (kind === 'ipv6') {
      const prefix = Number(value)
      if (!Number.isFinite(prefix) || prefix < 0 || prefix > 128) continue
      const top = ipv6Top32(start)
      // Restrict to global unicast 2000::/3 excluding 2001:db8::/32 documentation
      if (top < 0x20000000 || top > 0x3fffffff || top === 0x20010db8) continue
      const blockCount = prefix <= 32 ? 2 ** (32 - prefix) : 1
      const s = prefix <= 32 ? (Math.floor(top / blockCount) * blockCount) >>> 0 : top
      const e = (s + blockCount - 1) >>> 0
      raw6.push([s, e, cc])
    }
  }

  const m4 = mergeRanges(raw4)
  const m6 = mergeRanges(raw6)
  const codes = [...new Set([...m4.map((r) => r[2]), ...m6.map((r) => r[2])])].sort()
  if (codes.length > 256) throw new Error(`too many country codes for uint8 index: ${codes.length}`)
  const codeIndex = new Map(codes.map((c, i) => [c, i]))

  const world = JSON.parse(readFileSync(WORLD_PATH, 'utf8'))
  const byName = new Map()
  for (const g of world.objects.countries.geometries) {
    const p = g.properties
    for (const n of [p.name, p.label, ...(p.alt ? p.alt.split('|') : [])]) {
      if (n) byName.set(n.toLowerCase(), [p.ly, p.lx])
    }
  }
  const dn = new Intl.DisplayNames(['en'], { type: 'region' })
  const coords = []
  const missing = []
  for (const cc of codes) {
    let pair = FALLBACK_COORDS[cc]
    if (!pair) {
      let name = cc
      try { name = dn.of(cc) ?? cc } catch {}
      pair = byName.get(name.toLowerCase())
    }
    if (!pair) {
      missing.push(cc)
      continue
    }
    coords.push(Math.round(pair[0] * 10), Math.round(pair[1] * 10))
  }
  if (missing.length) throw new Error(`missing coordinates for: ${missing.join(', ')}`)

  const buf4 = encodeRanges(m4, codeIndex)
  const buf6 = encodeRanges(m6, codeIndex)
  const z4 = deflateRawSync(buf4, { level: 9 })
  const z6 = deflateRawSync(buf6, { level: 9 })
  const landMask = buildLandMask(world)

  const headerBytes = 20
  const codesBytes = codes.length * 2
  const coordsBytes = codes.length * 4
  const totalBytes = headerBytes + codesBytes + coordsBytes + landMask.length + z4.length + z6.length
  const out = Buffer.allocUnsafe(totalBytes)
  let offset = 0
  out.writeUInt32LE(GEOIP_MAGIC, offset); offset += 4
  out.writeUInt32LE(codes.length, offset); offset += 4
  out.writeUInt32LE(LAND_DOTS_N, offset); offset += 4
  out.writeUInt32LE(z4.length, offset); offset += 4
  out.writeUInt32LE(z6.length, offset); offset += 4
  out.write(codes.join(''), offset, 'ascii'); offset += codesBytes
  for (const val of coords) {
    out.writeInt16LE(val, offset)
    offset += 2
  }
  out.set(landMask, offset); offset += landMask.length
  out.set(z4, offset); offset += z4.length
  out.set(z6, offset); offset += z6.length
  if (offset !== totalBytes) throw new Error(`buffer length mismatch: ${offset} !== ${totalBytes}`)

  writeFileSync(OUT_PATH, out)
  console.log(`wrote ${OUT_PATH}: ${codes.length} countries, v4=${m4.length} (${z4.length} B gz), v6=${m6.length} (${z6.length} B gz), file=${out.length} B`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
