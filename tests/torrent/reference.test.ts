import { describe, expect, it } from 'vitest'

import type { TorrentFormat } from '../../src/torrent/make-torrent'

import { REFERENCE_CASES } from './reference-torrents'
import { encodeTorrent, plan } from '../../src/torrent/make-torrent'
import { hashPieces } from '../../src/torrent/hash-pieces'
import { V2_BLOCK_BYTES } from '../../src/torrent/merkle'
import { readTorrentFile } from '../../src/torrent/torrent-file'
import { referenceBytes } from './reference-content'

/**
 * BYTE FOR BYTE against torrents native libtorrent 2.0.13 built from the same files.
 *
 * The strongest check available, and the reason it is worth the fixture: it covers the pad
 * arithmetic, the file ordering, the file tree, the piece layers, `meta version`, the SHA-1 pieces
 * over the padded stream and the key ordering of every dictionary, all at once, against an
 * implementation that had no sight of this one. Anything wrong anywhere shows up as a diff.
 *
 * V1 IS NOT COMPARED HERE, and the reason is worth stating rather than leaving as a gap. libtorrent
 * emits a v1-only torrent in filesystem walk order and offers no way to sort without also inserting
 * pads, so there is no v1 reference in Ripple's own canonical order to compare with. The v1 encoder
 * is covered by `make-torrent.test.ts`, which round-trips everything it produces through the share
 * dialog's independent decoder.
 */

const fromBase64 = (value: string): Uint8Array =>
  Uint8Array.from(atob(value), (character) => character.charCodeAt(0))

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')

const buildFromReference = async (reference: (typeof REFERENCE_CASES)[number], format: TorrentFormat) => {
  const contents = new Map(reference.files.map(({ path, seed, size }) => [path.join('/'), referenceBytes(seed, size)]))
  const built = plan({
    name: reference.torrentName,
    files: reference.files.map(({ path, size }) => ({ path, size })),
    single: reference.single,
    pieceLength: reference.pieceLength,
    format,
  })
  const hashed = await hashPieces(built, async (file, offset, length) => {
    const content = contents.get(file.path.join('/'))
    if (!content) throw new Error(`the test has no bytes for ${file.path.join('/')}`)
    return content.subarray(offset, offset + length)
  })
  return encodeTorrent({ plan: built, pieces: hashed.pieces, fileHashes: hashed.fileHashes })
}

describe('byte for byte against libtorrent', () => {
  for (const reference of REFERENCE_CASES) {
    describe(`${reference.name}: ${reference.why}`, () => {
      for (const format of ['hybrid', 'v2'] as const) {
        it(`makes the same ${format} torrent`, async () => {
          const bytes = await buildFromReference(reference, format)
          // hex rather than the arrays, so a failure prints something a person can read
          expect(hex(bytes)).toBe(hex(fromBase64(reference.torrents[format])))
        })
      }
    })
  }

  /**
   * A control, because the comparison above is only worth what its ability to fail is worth.
   *
   * Each mutation is one somebody could plausibly ship. If any of them still matched the reference,
   * that rule would be untested and every green above would mean less than it appears to.
   */
  describe('and it can tell when something is wrong', () => {
    const reference = REFERENCE_CASES.find((c) => c.name === 'pow2-pieces')!

    it('notices a torrent built in the wrong format', async () => {
      const bytes = await buildFromReference(reference, 'v2')
      expect(hex(bytes)).not.toBe(hex(fromBase64(reference.torrents.hybrid)))
    })

    it('notices a piece length that is not the one the reference used', async () => {
      const bytes = await buildFromReference({ ...reference, pieceLength: 1 << 20 }, 'hybrid')
      expect(hex(bytes)).not.toBe(hex(fromBase64(reference.torrents.hybrid)))
    })
  })

  it('has a case for every rule, which is what the greens are worth', () => {
    expect(REFERENCE_CASES.length).toBe(12)
    const files = REFERENCE_CASES.flatMap(({ files, pieceLength }) => files.map(({ size }) => ({ size, pieces: Math.ceil(size / pieceLength) })))
    // a piece layer exists only above one piece, and it is where the hash of a missing piece is used
    expect(files.filter(({ pieces }) => pieces > 1).length).toBe(10)
    // an odd count of pieces leaves a level to be filled
    expect(files.some(({ pieces }) => pieces > 1 && pieces % 2)).toBe(true)
    expect(files.some(({ size }) => size === 0)).toBe(true)
    expect(REFERENCE_CASES.some(({ pieceLength }) => pieceLength === V2_BLOCK_BYTES)).toBe(true)
    expect(REFERENCE_CASES.some(({ pieceLength }) => pieceLength >= 1024 * 1024)).toBe(true)
    expect(REFERENCE_CASES.some(({ single }) => single)).toBe(true)
  })
})

/**
 * The decoder, against the same native bytes the encoder is checked against.
 *
 * `readTorrentFile` prefixed the torrent name onto every v2 path unconditionally until 2026-09-03,
 * and libtorrent does not: `extract_files2` discards it when the file tree's top level is a single
 * leaf. That was invisible while the only consumer listed names in a dialog, and became a data bug
 * the moment `copy-source.ts` started WRITING to these paths, because bytes at `movie.mkv/movie.mkv`
 * are bytes the engine's check never looks at.
 *
 * These are libtorrent 2.0.13's own torrents, so the expectation is derived from ITS rule and not
 * from the implementation under test: one top-level entry which is a file means the name goes.
 */
describe('what libtorrent will call each file in a v2 torrent', () => {
  /** libtorrent's `single_file = leaf_node && !has_files && tree.dict_size() == 1`, from the fixture. */
  const dropsName = (reference: (typeof REFERENCE_CASES)[number]): boolean => {
    // a `single` plan writes the torrent's own name as the tree's one key
    if (reference.single) return true
    const topLevel = new Set(reference.files.map((file) => file.path[0]))
    return topLevel.size === 1 && reference.files.length === 1 && reference.files[0]!.path.length === 1
  }

  for (const reference of REFERENCE_CASES) {
    it(`names ${reference.name} the way libtorrent does`, async () => {
      const subject = await readTorrentFile(fromBase64(reference.torrents.v2))
      expect(subject, 'the v2 reference bytes have to decode at all').not.toBeNull()
      const expected = dropsName(reference)
        ? (reference.single ? [reference.torrentName] : reference.files.map((f) => f.path.join('/')))
        : reference.files.map((f) => [reference.torrentName, ...f.path].join('/'))
      // SORTED, both sides: the file tree is walked in its own order and the fixture lists the source
      // order. Which order the torrent fixes is already pinned byte for byte above; this is about the
      // NAMES, and comparing them in two different orders would fail for a reason it is not testing.
      expect(subject!.files!.map((f) => f.name).sort()).toEqual([...expected].sort())
    })
  }

  /** The premise: this set really does contain both shapes, or the loop above proves one thing. */
  it('covers torrents on both sides of that rule', () => {
    const dropped = REFERENCE_CASES.filter(dropsName)
    expect(dropped.length, 'no case drops the name, so the fix is untested here').toBeGreaterThan(0)
    expect(REFERENCE_CASES.length - dropped.length, 'and none keeps it').toBeGreaterThan(0)
    console.log('[reference] name dropped for:', dropped.map((c) => c.name).join(', '))
  })
})
