import { afterEach, describe, expect, it } from 'vitest'

import { startLanguage } from '../../src/i18n'
import de from '../../src/locales/de.json'
import { UNAVAILABLE_AFTER_MS, unavailableFound, unavailableLine } from '../../src/torrent/unavailable'

const NOW = 1_800_000_000_000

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
