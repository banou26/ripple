import type { TorrentSnapshot } from '../../src/torrent/worker'

import { describe, expect, it } from 'vitest'

import { downloadedFileBytes, heldShare } from '../../src/torrent/downloaded-ranges'
import { NO_TOTALS, NO_UPTIME } from '../../src/torrent/uptime'

// pieces of 4 bytes, MSB first: `held(1)` holds the second piece alone
const bitfield = (length: number, ...indices: number[]) => {
  const numPieces = Math.ceil(length / 4)
  const pieces = new Uint8Array(Math.ceil(numPieces / 8))
  for (const p of indices) pieces[p >> 3] = (pieces[p >> 3] ?? 0) | (0x80 >> (p & 7))
  return { pieces, numPieces, pieceLength: 4, length }
}

describe('how much of a file is held', () => {
  // two files of 6 bytes: the second piece is bytes 4 to 8, two of each file's
  it('counts a piece split between two files to each of them, for its own bytes', () => {
    const [first, second] = [{ offset: 0, size: 6 }, { offset: 6, size: 6 }]
    expect([heldShare(bitfield(12, 1), first), heldShare(bitfield(12, 1), second)]).toEqual([2 / 6, 2 / 6])
    expect([heldShare(bitfield(12, 0), first), heldShare(bitfield(12, 0), second)]).toEqual([4 / 6, 0])
    expect([heldShare(bitfield(12, 0, 1, 2), first), heldShare(bitfield(12, 0, 1, 2), second)]).toEqual([1, 1])
  })

  // 10 bytes in pieces of 4, so the last piece is 2 bytes, all of them the second file's
  it('counts a short last piece for the bytes it has, not for a whole piece', () => {
    const second = { offset: 6, size: 4 }
    expect(heldShare(bitfield(10, 2), second)).toBe(0.5)
    expect(heldShare(bitfield(10, 1, 2), second)).toBe(1)
  })

  it('takes an empty file as whole', () => {
    expect(heldShare(bitfield(8), { offset: 4, size: 0 })).toBe(1)
  })
})

describe('downloadedFileBytes', () => {
  const snap = (over: Partial<TorrentSnapshot> = {}): TorrentSnapshot => ({
    handle: 1,
    magnet: 'magnet:?xt=urn:btih:abc',
    files: null,
    status: { totalDone: 0 } as TorrentSnapshot['status'],
    bitfield: null,
    recovery: null,
    userPaused: false,
    windowed: false,
    ephemeral: true,
    swarmDownloads: -1,
    uptime: NO_UPTIME,
    sessionUptime: NO_UPTIME,
    totals: NO_TOTALS,
    ...over,
  })

  it('counts only held bytes for each episode in a multi-file batch while status.totalDone sums across episodes', () => {
    const files = [
      { path: 'Show/E01.mkv', size: 6, offset: 0, pad: false },
      { path: 'Show/E02.mkv', size: 6, offset: 6, pad: false },
      { path: 'Show/E03.mkv', size: 6, offset: 12, pad: false },
    ]
    // Piece 0 (0..4) belongs to E01; piece 1 (4..8) splits 2 bytes into E01 and 2 into E02; piece 4 (16..18) preloads E03.
    const bf = bitfield(18, 0, 1, 4)
    const s = snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 5, totalSize: 18, contentSize: 18, files },
      status: { totalDone: 10 } as TorrentSnapshot['status'],
      bitfield: bf,
    })

    // E01 holds 4 + 2 = 6 bytes, unaffected by E02/E03 pieces.
    expect(downloadedFileBytes(s, 0)).toBe(6)
    // E02 holds 2 bytes from shared boundary piece 1; E01 (4 bytes) and prepared E03 (2 bytes) do not inflate E02.
    expect(downloadedFileBytes(s, 1)).toBe(2)
    // E03 holds 2 bytes from piece 4.
    expect(downloadedFileBytes(s, 2)).toBe(2)
    // Out-of-range index returns 0.
    expect(downloadedFileBytes(s, 9)).toBe(0)
  })

  it('ignores bytes of a prepared next episode when E01 plays', () => {
    const files = [
      { path: 'Show/E01.mkv', size: 8, offset: 0, pad: false },
      { path: 'Show/E02.mkv', size: 8, offset: 8, pad: false },
    ]
    // Only piece 2 (bytes 8..12 in E02) is held by prepare().
    const s = snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 4, totalSize: 16, contentSize: 16, files },
      status: { totalDone: 4 } as TorrentSnapshot['status'],
      bitfield: bitfield(16, 2),
    })

    expect(downloadedFileBytes(s, 0)).toBe(0)
    expect(downloadedFileBytes(s, 1)).toBe(4)
  })

  it('handles single-file, missing-bitfield, empty-file, and null snapshots', () => {
    expect(downloadedFileBytes(null, 0)).toBe(0)
    expect(downloadedFileBytes(snap({ status: { totalDone: 512 } as TorrentSnapshot['status'] }), 0)).toBe(512)

    const single = [{ path: 'Film.mkv', size: 12, offset: 0, pad: false }]
    expect(downloadedFileBytes(snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 3, totalSize: 12, contentSize: 12, files: single },
      status: { totalDone: 8 } as TorrentSnapshot['status'],
      bitfield: bitfield(12, 0),
    }), 0)).toBe(4)

    expect(downloadedFileBytes(snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 3, totalSize: 12, contentSize: 12, files: single },
      status: { totalDone: 8 } as TorrentSnapshot['status'],
      bitfield: null,
    }), 0)).toBe(8)

    const multi = [
      { path: 'Show/E01.mkv', size: 8, offset: 0, pad: false },
      { path: 'Show/E02.mkv', size: 8, offset: 8, pad: false },
    ]
    expect(downloadedFileBytes(snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 4, totalSize: 16, contentSize: 16, files: multi },
      status: { totalDone: 8 } as TorrentSnapshot['status'],
      bitfield: null,
    }), 0)).toBe(0)

    const empty = [{ path: 'Empty.bin', size: 0, offset: 0, pad: false }]
    expect(downloadedFileBytes(snap({
      files: { storageIndex: 0, pieceLength: 4, numPieces: 1, totalSize: 0, contentSize: 0, files: empty },
      status: { totalDone: 4 } as TorrentSnapshot['status'],
      bitfield: bitfield(4, 0),
    }), 0)).toBe(0)
  })
})
