import { describe, expect, it } from 'vitest'

import { bencode } from '../../src/torrent/make-torrent'
import { normalizeWebSeeds, readTorrentWebSeeds } from '../../src/torrent/torrent-file'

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
