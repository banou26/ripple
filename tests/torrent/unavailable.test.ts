import { afterEach, describe, expect, it } from 'vitest'

import { startLanguage } from '../../src/i18n'
import de from '../../src/locales/de.json'
import { UNAVAILABLE_AFTER_MS, hasMissingWantedPiece, unavailableFound, unavailableLine } from '../../src/torrent/unavailable'

const NOW = 1_800_000_000_000
const PIECE_LENGTH = 1024

const bits = (numPieces: number, held: number[]) => {
  const pieces = new Uint8Array(Math.ceil(numPieces / 8))
  for (const p of held) pieces[p >> 3]! |= 0x80 >> (p & 7)
  return { pieces, numPieces, pieceLength: PIECE_LENGTH, length: numPieces * PIECE_LENGTH }
}

const layout = (numPieces: number, sizes: { size: number, pad?: boolean }[]) => {
  let offset = 0
  const files = sizes.map((entry) => {
    const file = { offset, size: entry.size, ...(entry.pad ? { pad: true } : {}) }
    offset += entry.size
    return file
  })
  return { pieceLength: PIECE_LENGTH, numPieces, files }
}

const downloading = (over: Partial<NonNullable<Parameters<typeof hasMissingWantedPiece>[0]['status']>> = {}) => ({
  state: 3,
  paused: false,
  hasMetadata: true,
  numPeers: 3,
  numSeeds: 0,
  availability: 0.5,
  ...over,
})

describe('hasMissingWantedPiece', () => {
  it('detects when connected peers lack at least one wanted piece', () => {
    expect(hasMissingWantedPiece({
      status: downloading(),
      files: layout(4, [{ size: 4096 }]),
      bitfield: bits(4, [0, 1]),
      pieceAvailability: new Uint16Array([2, 2, 1, 0]),
    })).toBe(true)
  })

  it('returns false when local storage plus seedless peers cover all pieces', () => {
    expect(hasMissingWantedPiece({
      status: downloading({ availability: 1.0 }),
      files: layout(4, [{ size: 4096 }]),
      bitfield: bits(4, [0, 1]),
      pieceAvailability: new Uint16Array([0, 0, 1, 1]),
    })).toBe(false)
  })

  it('returns false when availability is below 1 only due to unverified edge cases if all wanted pieces exist locally or on peers', () => {
    expect(hasMissingWantedPiece({
      status: downloading({ availability: 0.75 }),
      files: layout(4, [{ size: 2048 }, { size: 2048 }]),
      bitfield: bits(4, [0]),
      pieceAvailability: new Uint16Array([0, 1, 0, 0]),
      wanted: [0],
    })).toBe(false)
  })

  it('returns true when a selected wanted file has a missing piece with zero peer availability', () => {
    expect(hasMissingWantedPiece({
      status: downloading({ availability: 0.5 }),
      files: layout(4, [{ size: 2048 }, { size: 2048 }]),
      bitfield: bits(4, [0, 2]),
      pieceAvailability: new Uint16Array([0, 0, 0, 2]),
      wanted: [0],
    })).toBe(true)
  })

  it('ignores pad files when scanning wanted files', () => {
    expect(hasMissingWantedPiece({
      status: downloading({ availability: 0.6 }),
      files: layout(4, [{ size: 1024 }, { size: 1024, pad: true }, { size: 2048 }]),
      bitfield: bits(4, [0]),
      pieceAvailability: new Uint16Array([0, 0, 1, 1]),
    })).toBe(false)
  })

  it('returns false when paused, checking, seeding, pre-metadata, or lacking peers or having seeds', () => {
    const baseFiles = layout(2, [{ size: 2048 }])
    const baseBf = bits(2, [])
    const baseAvail = new Uint16Array([1, 0])

    expect(hasMissingWantedPiece({ status: null, files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ paused: true }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ state: 1 }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ state: 5 }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ hasMetadata: false }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ numPeers: 0 }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ numSeeds: 1 }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
    expect(hasMissingWantedPiece({ status: downloading({ availability: -1 }), files: baseFiles, bitfield: baseBf, pieceAvailability: baseAvail })).toBe(false)
  })

  it('falls back safely when pieceAvailability is absent', () => {
    expect(hasMissingWantedPiece({
      status: downloading({ availability: 0.5 }),
      files: layout(4, [{ size: 2048 }, { size: 2048 }]),
      bitfield: bits(4, [0]),
      pieceAvailability: null,
    })).toBe(true)

    expect(hasMissingWantedPiece({
      status: downloading({ availability: 0.5 }),
      files: layout(4, [{ size: 2048 }, { size: 2048 }]),
      bitfield: bits(4, [0]),
      pieceAvailability: null,
      wanted: [0],
    })).toBe(false)
  })
})

describe('unavailableFound and unavailableLine', () => {
  afterEach(() => startLanguage({ language: 'en', languages: ['en-US'] }))

  it('tracks the grace window cleanly', () => {
    expect(unavailableFound({ unavailableSince: NOW - UNAVAILABLE_AFTER_MS + 1 }, NOW)).toBe(false)
    expect(unavailableFound({ unavailableSince: NOW - UNAVAILABLE_AFTER_MS }, NOW)).toBe(true)
    expect(unavailableFound({ unavailableSince: 0 }, NOW)).toBe(true)
    expect(unavailableFound({}, NOW)).toBe(false)
    expect(unavailableFound(null, NOW)).toBe(false)
  })

  it('renders in English and switches with the active language', async () => {
    expect(unavailableLine()).toBe('Peers do not have all the pieces. This torrent cannot finish.')
    await startLanguage({ language: 'de', languages: ['de-DE'], catalogues: { '../locales/de.json': async () => de } })
    expect(unavailableLine()).toBe('Die Peers haben nicht alle Teile. Dieser Torrent kann nicht fertiggestellt werden.')
  })
})
