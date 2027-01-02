import { describe, expect, it } from 'vitest'

import { bencode } from '../../src/torrent/make-torrent'
import { countInbound, normalizePeerConnectionType, normalizePeers } from '../../src/torrent/inbound'
import type { PeerInfo } from '../../src/torrent/plugin-peers'
import { normalizeWebSeeds, readTorrentWebSeeds } from '../../src/torrent/torrent-file'

const peer = (connectionType: number, overrides: Partial<PeerInfo> = {}): PeerInfo => ({
  endpoint: '198.51.100.1:6881',
  transport: 'tcp',
  client: 'test',
  flags: 0,
  source: 0,
  connectionType,
  downloadRate: 0,
  uploadRate: 0,
  payloadDownloadRate: 0,
  payloadUploadRate: 0,
  totalDownload: 0,
  totalUpload: 0,
  progress: 0,
  rtt: 0,
  numPieces: 0,
  requestsInFlight: 0,
  failCount: 0,
  ...overrides,
})

describe('readTorrentWebSeeds', () => {
  it('reads single string and list url-list entries, normalizes scheme, and drops invalid URLs', () => {
    const single = bencode({
      info: { name: 'a', length: 1 },
      'url-list': 'HTTPS://cdn.example.test/a.bin',
    })
    expect(readTorrentWebSeeds(single)).toEqual(['https://cdn.example.test/a.bin'])

    const multi = bencode({
      info: { name: 'a', length: 1 },
      'url-list': [
        'http://one.example.test/dir/',
        'https://two.example.test/dir/',
        'HTTP://one.example.test/dir/',
        'ftp://ignored.example.test/dir/',
        'http://bad.example.test/a b',
        'http://bad.example.test/a\nb',
      ],
      httpseeds: ['https://ignored-bep17.example.test/get'],
    })
    expect(readTorrentWebSeeds(multi)).toEqual([
      'http://one.example.test/dir/',
      'https://two.example.test/dir/',
    ])
  })

  it('normalizes trailing slashes without corrupting query strings', () => {
    expect(normalizeWebSeeds(['HTTP://cdn.example.test/dir'], false)).toEqual(['http://cdn.example.test/dir/'])
    expect(normalizeWebSeeds(['https://cdn.example.test/dir?token=abc'], false)).toEqual(['https://cdn.example.test/dir?token=abc'])
    expect(normalizeWebSeeds(['https://cdn.example.test/file.bin/'], true)).toEqual(['https://cdn.example.test/file.bin'])
  })

  it('returns an empty list for malformed bytes or missing seeds', () => {
    expect(readTorrentWebSeeds(new Uint8Array([1, 2, 3]))).toEqual([])
    expect(readTorrentWebSeeds(bencode({ info: { name: 'a', length: 1 } }))).toEqual([])
  })
})

describe('normalizePeerConnectionType', () => {
  it('maps raw libtorrent-wasm 0.3.38 bitfield values to the documented 0/1/2 enum', () => {
    expect(normalizePeerConnectionType(1, false)).toBe(0)
    expect(normalizePeerConnectionType(2, false)).toBe(1)
    expect(normalizePeerConnectionType(4, false)).toBe(2)
    expect(normalizePeerConnectionType(0, false)).toBe(0)

    const oldSession = {}
    const normalized = normalizePeers(oldSession, [peer(1), peer(2), peer(4), peer(0)])
    expect(normalized.map((p) => p.connectionType)).toEqual([0, 1, 2, 0])
    expect(countInbound([normalized])).toEqual({ total: 2, byTransport: { tcp: 2 } })
  })

  it('passes libtorrent-wasm 0.3.39+ enum values through unchanged', () => {
    expect(normalizePeerConnectionType(0, true)).toBe(0)
    expect(normalizePeerConnectionType(1, true)).toBe(1)
    expect(normalizePeerConnectionType(2, true)).toBe(2)

    const newSession = { urlSeeds: () => [] }
    const input = [peer(0), peer(1), peer(2)]
    const normalized = normalizePeers(newSession, input)
    expect(normalized).toBe(input)
    expect(normalized.map((p) => p.connectionType)).toEqual([0, 1, 2])
  })
})
