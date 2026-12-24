import { describe, expect, it } from 'vitest'

import { V2_BLOCK_BYTES, blocksPerPiece, merkleTree, padHashFor, paddedLeafCount, sha256 } from '../../src/torrent/merkle'

// whole trees are compared with those of torrents libtorrent built, in reference.test.ts

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')

describe('how many leaves a file gets', () => {
  it('pads a file no bigger than one piece to the next power of two of its own blocks', () => {
    expect(paddedLeafCount(1, 65536)).toBe(1)
    expect(paddedLeafCount(V2_BLOCK_BYTES, 65536)).toBe(1)
    expect(paddedLeafCount(V2_BLOCK_BYTES + 1, 65536)).toBe(2)
    expect(paddedLeafCount(V2_BLOCK_BYTES * 3, 65536)).toBe(4)
    expect(paddedLeafCount(65536, 65536)).toBe(4)
  })

  /** The other rule, and the whole reason this function is not one line. */
  it('pads a larger file to a whole number of PIECES instead', () => {
    expect(paddedLeafCount(65537, 65536)).toBe(8)
    expect(paddedLeafCount(65536 * 3 + 1, 65536)).toBe(16)
  })

  it('gives a zero length file no tree at all', () => {
    expect(paddedLeafCount(0, 65536)).toBe(0)
  })

  it('counts blocks per piece from the piece length, never below one', () => {
    expect(blocksPerPiece(V2_BLOCK_BYTES)).toBe(1)
    expect(blocksPerPiece(65536)).toBe(4)
    expect(blocksPerPiece(16 * 1024 * 1024)).toBe(1024)
  })
})

describe('the two padding values, which are not the same value', () => {
  it('leaves the pad hash as 32 zero bytes when a piece is one block', async () => {
    expect(hex(await padHashFor(0))).toBe('0'.repeat(64))
  })

  /**
   * The mistake this catches: using 32 zero bytes where a whole missing PIECE belongs. It produces a
   * root that looks right and matches nothing, and at a 16 KiB piece length the two coincide, so a
   * fixture at the default piece size cannot tell them apart.
   */
  it('grows it by one SHA-256 of itself doubled per level, so it is not the leaf fill', async () => {
    const zero = new Uint8Array(32)
    const once = await padHashFor(1)
    expect(hex(once)).toBe(hex(await sha256(new Uint8Array([...zero, ...zero]))))
    expect(hex(once)).not.toBe(hex(zero))
    expect(hex(await padHashFor(2))).toBe(hex(await sha256(new Uint8Array([...once, ...once]))))
  })
})

describe('what merkleTree refuses', () => {
  it('will not build a tree from more leaves than the file can have', async () => {
    const leaf = await sha256(new Uint8Array(1))
    await expect(merkleTree([leaf, leaf, leaf], 100, 65536)).rejects.toThrow(/leaves/)
  })

  it('answers a zero length file with no root and no layer', async () => {
    expect(await merkleTree([], 0, 65536)).toEqual({ root: null, layer: [] })
  })
})
