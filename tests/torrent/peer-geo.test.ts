import type { PeerInfo } from 'libtorrent-wasm'

import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { clusterPeersByCountry, lookupCountry, parseGeoipBinary, parsePeerIp } from '../../src/torrent/peer-geo'

const loadTestGeo = () => {
  const bytes = readFileSync(new URL('../../src/torrent/geoip.bin', import.meta.url))
  return parseGeoipBinary(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
}

const peer = (endpoint: string, over: Partial<PeerInfo> = {}): PeerInfo => ({
  endpoint,
  transport: 'tcp',
  client: 'qBittorrent 4.6.5',
  flags: 0,
  source: 0,
  connectionType: 0,
  downloadRate: 0,
  uploadRate: 0,
  payloadDownloadRate: 0,
  payloadUploadRate: 0,
  totalDownload: 0,
  totalUpload: 0,
  progress: 0.5,
  rtt: 20,
  numPieces: 10,
  requestsInFlight: 0,
  failCount: 0,
  ...over,
})

describe('parsePeerIp', () => {
  it('rejects WebRTC labels, private, CGNAT, loopback, link-local, documentation, multicast, and malformed strings', () => {
    const rejected = [
      '',
      'webrtc:3',
      '10.0.0.1:6881',
      '172.16.0.1:51413',
      '172.31.255.255:51413',
      '192.168.1.1:51413',
      '100.64.0.1:51413',
      '100.127.255.255:51413',
      '127.0.0.1:6881',
      '169.254.1.1:6881',
      '0.0.0.1:6881',
      '192.0.0.1:6881',
      '192.0.2.1:6881',
      '198.18.0.1:6881',
      '198.51.100.1:6881',
      '203.0.113.7:51413',
      '224.0.0.1:6881',
      '240.0.0.1:6881',
      '[::1]:51413',
      '[fe80::1]:51413',
      '[fc00::1]:51413',
      '[2001:db8::1]:51413',
      '999.1.1.1:6881',
      '8.8.8.8:notaport',
      '8.8.8.8:70000',
      '[8.8.8.8]:51413',
      'not-an-ip',
    ]
    for (const value of rejected) {
      expect(parsePeerIp(value), value).toBeNull()
    }
  })

  it('parses public IPv4, IPv6, and unwraps IPv4-mapped IPv6 addresses', () => {
    expect(parsePeerIp('8.8.8.8:51413')).toEqual({ family: 4, block: 0x080808 })
    expect(parsePeerIp('8.8.8.8')).toEqual({ family: 4, block: 0x080808 })
    expect(parsePeerIp('[::ffff:8.8.8.8]:51413')).toEqual({ family: 4, block: 0x080808 })
    expect(parsePeerIp('[2001:4860:4860::8888]:51413')).toEqual({ family: 6, block: 0x20014860 })
    expect(parsePeerIp('2001:4860:4860::8888')).toEqual({ family: 6, block: 0x20014860 })
  })
})

describe('offline peer GeoIP dataset and lookup', () => {
  it('ships valid finite coordinates for every country code and a sane land dot grid', () => {
    const index = loadTestGeo()
    expect(index.countries.length).toBeGreaterThan(200)
    expect(index.coords.length).toBe(index.countries.length * 2)
    for (let i = 0; i < index.countries.length; i++) {
      const lat = index.coords[i * 2]!
      const lon = index.coords[i * 2 + 1]!
      expect(Number.isFinite(lat), index.countries[i]).toBe(true)
      expect(Number.isFinite(lon), index.countries[i]).toBe(true)
      expect(lat, index.countries[i]).toBeGreaterThanOrEqual(-90)
      expect(lat, index.countries[i]).toBeLessThanOrEqual(90)
      expect(lon, index.countries[i]).toBeGreaterThanOrEqual(-180)
      expect(lon, index.countries[i]).toBeLessThanOrEqual(180)
    }
    const dotCount = index.landDots.length / 3
    expect(dotCount).toBeGreaterThanOrEqual(1000)
    expect(dotCount).toBeLessThanOrEqual(1500)
  })

  it('resolves known public IPv4 and IPv6 addresses offline and skips WebRTC and documentation IPs', () => {
    const index = loadTestGeo()
    expect(lookupCountry(index, '8.8.8.8:51413')?.code).toBe('US')
    expect(lookupCountry(index, '1.1.1.1:51413')?.code).toBe('AU')
    expect(lookupCountry(index, '193.0.14.129:51413')?.code).toBe('NL')
    expect(lookupCountry(index, '202.12.27.33:51413')?.code).toBe('JP')
    expect(lookupCountry(index, '200.160.0.1:51413')?.code).toBe('BR')
    expect(lookupCountry(index, '41.0.0.1:51413')?.code).toBe('ZA')
    expect(lookupCountry(index, '[2001:4860:4860::8888]:51413')?.code).toBe('US')
    expect(lookupCountry(index, '8.8.8.8:51413', 'webrtc')).toBeNull()
    expect(lookupCountry(index, '203.0.113.7:51413')).toBeNull()
    expect(lookupCountry(index, '100.64.0.1:51413')).toBeNull()
    expect(lookupCountry(index, '192.168.1.10:51413')).toBeNull()
  })

  it('clusters peers by country, counts seeds and rates, and sorts busiest first', () => {
    const index = loadTestGeo()
    const peers: PeerInfo[] = [
      peer('8.8.8.8:51413', { downloadRate: 100_000, flags: 1 << 10 }),
      peer('8.8.4.4:51413', { uploadRate: 50_000 }),
      peer('202.12.27.33:51413', { downloadRate: 400_000, flags: 1 << 10 }),
      peer('webrtc:3', { transport: 'webrtc', downloadRate: 900_000 }),
      peer('192.168.1.2:6881', { downloadRate: 50_000 }),
      peer('203.0.113.7:51413'),
    ]
    const result = clusterPeersByCountry(peers, index)
    expect(result.mappedPeers).toBe(3)
    expect(result.unmappedPeers).toBe(3)
    expect(result.clusters.map((c) => ({
      code: c.code,
      count: c.count,
      seeds: c.seeds,
      down: c.downloadRate,
      up: c.uploadRate,
    }))).toEqual([
      { code: 'JP', count: 1, seeds: 1, down: 400_000, up: 0 },
      { code: 'US', count: 2, seeds: 1, down: 100_000, up: 50_000 },
    ])
  })
})
